import { getAuthenticatedUser, authError } from "../../../lib/security";
import { prisma } from "../../../lib/prisma";
import { listen } from "../../../lib/notificationEvents";
import { inbox, affected, notificationDestination } from "../../../lib/notifications";
import { pushKey, saveSubscription, unsubscribe } from "../../../lib/notificationPush";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request) {
  const authenticate = () => getAuthenticatedUser(request, { touch: false });
  const user = await authenticate();
  const url = new URL(request.url);
  const open = url.searchParams.get("open");
  if (open !== null) {
    if (!/^[1-9]\d{0,17}$/.test(open)) return authError("invalid_request", 400);
    const destination = user ? await notificationDestination(user, open) : null;
    const fallback = user ? "/dashboard" : "/dashboard?ipsNotification=" + open;
    return new Response(null, { status: 303, headers: {
      Location: destination || fallback, "Cache-Control": "private, no-store",
    } });
  }
  if (!user) return authError();
  if (url.searchParams.get("user") !== String(user.id)) return authError("account_changed", 403);
  const sameAccess = viewer => viewer?.id === user.id && viewer.role === user.role &&
    JSON.stringify(viewer.access) === JSON.stringify(user.access);
  const publicKey = pushKey();
  const encoder = new TextEncoder();
  let stop;
  const body = new ReadableStream({
    start(controller) {
      let closed = false, detach, timer, items = [], running = false;
      const pending = new Set();
      const send = text => { if (!closed) controller.enqueue(encoder.encode(text)); };
      stop = () => {
        if (closed) return;
        closed = true;
        clearInterval(timer);
        detach?.();
        request.signal.removeEventListener("abort", stop);
        try { controller.close(); } catch { /* client disconnected */ }
      };
      async function refresh(change) {
        if (!change) return stop();
        if (closed || (change.userId && change.userId !== user.id)) return;
        pending.add(change.source || "all");
        if (running) return;
        running = true;
        try {
          while (!closed && pending.size) {
            const source = pending.size === 1 && !pending.has("all") ? [...pending][0] : null;
            pending.clear();
            const viewer = await authenticate();
            if (!sameAccess(viewer)) return stop();
            if (source === "read") {
              const ids = items.map(i => i.notificationId);
              const read = await prisma.$queryRaw`SELECT id::text FROM ips_notifications
                WHERE user_id=${user.id} AND id=ANY(${ids}::bigint[]) AND read_at IS NOT NULL`;
              const removed = new Set(read.map(row => row.id));
              items = items.filter(item => !removed.has(item.notificationId));
            } else {
              const updated = await inbox(viewer, source);
              items = [...items.filter(i => !affected(source, i.group)), ...updated];
            }
            if (!pending.size) send("data: " + JSON.stringify({ items, publicKey }) + "\n\n");
          }
        } catch (err) {
          console.warn("notification_stream_failed", err.code || err.name);
          stop();
        } finally { running = false; }
      }
      if (request.signal.aborted) return stop();
      request.signal.addEventListener("abort", stop, { once: true });
      send("retry: 5000\n\n");
      listen(refresh).then(remove => {
        if (closed) return remove();
        detach = remove;
        timer = setInterval(async () => {
          const viewer = await authenticate().catch(() => null);
          if (!sameAccess(viewer)) return stop();
          send(": keep-alive\n\n");
        }, 25000);
        refresh({});
      }).catch(stop);
    },
    cancel() { stop(); },
  });
  return new Response(body, { headers: {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "private, no-store, no-transform",
    "X-Accel-Buffering": "no",
  } });
}

export async function POST(request) {
  if (["cross-site", "same-site"].includes(request.headers.get("sec-fetch-site")) ||
      request.headers.get("content-type")?.split(";")[0].trim() !== "application/json") return authError("forbidden", 403);
  const user = await getAuthenticatedUser(request, { touch: false });
  if (!user) return authError();
  const body = await request.json().catch(() => null);
  if (body?.action === "renew" && typeof body.endpoint === "string") {
    const [existing] = await prisma.$queryRaw`SELECT endpoint FROM ips_push_subscriptions
      WHERE user_id=${user.id} AND endpoint=${body.endpoint}`;
    if (!existing || !await saveSubscription(user, body.subscription)) return authError("invalid_subscription", 400);
    if (body.endpoint !== body.subscription.endpoint) await unsubscribe(user.id, body.endpoint);
    return Response.json({ ok: true });
  }
  if (body?.userId !== user.id) return authError("account_changed", 403);
  if (body.action === "subscribe") {
    if (!await saveSubscription(user, body.subscription)) return authError("invalid_subscription", 400);
  } else if (body.action === "unsubscribe" && typeof body.endpoint === "string") {
    await unsubscribe(user.id, body.endpoint);
  } else if (body.action === "read" && Array.isArray(body.ids) && body.ids.length &&
      body.ids.every(id => typeof id === "string" && /^[1-9]\d{0,17}$/.test(id))) {
    // The client submits only the immutable event IDs it actually displayed.
    await prisma.$transaction(async tx => {
      await tx.$executeRaw`UPDATE ips_notifications SET read_at=now()
        WHERE user_id=${user.id} AND id=ANY(${body.ids}::bigint[]) AND read_at IS NULL`;
      await tx.$queryRaw`SELECT pg_notify('ips_inbox', ${JSON.stringify({ userId: user.id, source: "read" })})::text`;
    });
  } else return authError("invalid_request", 400);
  return Response.json({ ok: true });
}

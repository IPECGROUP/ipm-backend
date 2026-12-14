import { after } from "next/server";
import pg from "pg";
import { connectionString, prisma } from "./prisma";

// Only constructed in-process for an authorized recipient. HTTP route
// parameters, cookies and headers cannot instantiate this context.
export class InboxContext {
  constructor(user) { this.user = user; }
}

export function publish(change) {
  return prisma.$queryRaw`SELECT pg_notify('ips_inbox', ${JSON.stringify(change)})::text`;
}

export function notifyAfter(source, handler) {
  return async (request, ctx) => {
    const response = await handler(request, ctx);
    if (response.ok) after(async () => {
      // Each transport must work even when the other is unavailable.
      await Promise.all([
        publish({ source }).catch(error => console.warn("inbox_publish_failed", error.code || error.name)),
        import("./notificationPush").then(({ pushChanges }) => pushChanges(source))
          .catch(error => console.warn("notification_push_failed", error.code || error.name)),
      ]);
    });
    return response;
  };
}

// A single LISTEN connection per process. A lost listener closes the streams
// so EventSource reconnects and receives a fresh authorized snapshot.
export async function listen(callback) {
  if (!globalThis.ipsListener) {
    const client = new pg.Client({ connectionString, keepAlive: true });
    const listeners = new Set();
    function disconnect() {
      if (globalThis.ipsListener?.client !== client) return;
      globalThis.ipsListener = null;
      for (const listener of listeners) listener(null);
      listeners.clear();
      client.end().catch(() => {});
    }
    client.on("error", disconnect);
    client.on("end", disconnect);
    client.on("notification", ({ payload }) => {
      let change;
      try { change = JSON.parse(payload); } catch { return; }
      for (const listener of listeners) listener(change);
    });
    const ready = client.connect().then(() => client.query("LISTEN ips_inbox"));
    globalThis.ipsListener = { client, listeners, ready };
    ready.catch(disconnect);
  }
  const state = globalThis.ipsListener;
  await state.ready;
  if (state !== globalThis.ipsListener) throw new Error("listener_disconnected");
  state.listeners.add(callback);
  return () => state.listeners.delete(callback);
}

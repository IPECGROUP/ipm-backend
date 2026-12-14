import * as webpush from "web-push";
import { createECDH } from "node:crypto";
import { prisma } from "./prisma";
import { inbox } from "./notifications";

const vapidDetails = {
  subject: process.env.VAPID_SUBJECT,
  publicKey: process.env.VAPID_PUBLIC_KEY,
  privateKey: process.env.VAPID_PRIVATE_KEY,
};

export function pushKey() {
  const { publicKey, privateKey, subject } = vapidDetails;
  if (!publicKey || !privateKey || !subject) return null;
  try {
    const curve = createECDH("prime256v1");
    curve.setPrivateKey(Buffer.from(privateKey, "base64url"));
    if (curve.getPublicKey().toString("base64url") !== publicKey) return null;
    webpush.setVapidDetails(subject, publicKey, privateKey);
    return publicKey;
  } catch { return null; }
}

function validSubscription({ endpoint, keys, expirationTime }) {
  try {
    const url = new URL(endpoint);
    if (url.protocol !== "https:" || url.port || url.username || url.password || endpoint.length > 2048) return false;
    if (!/^(fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com|web\.push\.apple\.com|([a-z0-9-]+\.)*notify\.windows\.com)$/.test(url.hostname)) return false;
    if (!/^[\w-]{87}$/.test(keys.p256dh) || !/^[\w-]{22}$/.test(keys.auth)) return false;
    const curve = createECDH("prime256v1");
    curve.generateKeys();
    curve.computeSecret(Buffer.from(keys.p256dh, "base64url"));
    return expirationTime == null || (Number.isFinite(expirationTime) && expirationTime > Date.now() && expirationTime < 8640000000000000);
  } catch { return false; }
}

export async function saveSubscription(user, subscription) {
  if (!pushKey() || !subscription || !validSubscription(subscription)) return false;
  const { endpoint, keys, expirationTime } = subscription;
  const expires = expirationTime ? new Date(expirationTime) : null;
  const saved = await prisma.$executeRaw`
    INSERT INTO ips_push_subscriptions(endpoint,user_id,p256dh,auth,expires_at)
    VALUES (${endpoint},${user.id},${keys.p256dh},${keys.auth},${expires})
    ON CONFLICT(endpoint) DO UPDATE SET expires_at=excluded.expires_at
    WHERE ips_push_subscriptions.user_id=excluded.user_id
      AND ips_push_subscriptions.auth=excluded.auth AND ips_push_subscriptions.p256dh=excluded.p256dh`;
  return saved === 1;
}

export async function unsubscribe(userId, endpoint) {
  await prisma.$executeRaw`DELETE FROM ips_push_subscriptions WHERE user_id=${userId} AND endpoint=${endpoint}`;
}

async function sendToDevice(userId, device, id) {
  const { endpoint, auth, p256dh } = device;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await webpush.sendNotification({ endpoint, keys: { auth, p256dh } },
        JSON.stringify({ id }), { vapidDetails, TTL: 3600, timeout: 10000, topic: "ips-" + id });
      return true;
    } catch (error) {
      // Never log a capability URL, subscription keys or provider response body.
      const status = error.statusCode;
      console.warn("push_delivery_failed", {
        provider: new URL(endpoint).hostname, code: status || error.code || error.name, attempt: attempt + 1,
      });
      if (status === 404 || status === 410) {
        await unsubscribe(userId, endpoint);
        return false;
      }
      if (attempt || (status && status < 500) || error.headers?.["retry-after"]) return false;
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
  }
  return false;
}

async function deliver(user, devices, source) {
  const items = await inbox(user, source);
  if (!items.length) return;
  const ids = items.map(i => i.notificationId);
  const claimed = await prisma.$queryRaw`
    UPDATE ips_notifications SET pushed_at=now()
    WHERE user_id=${user.id} AND id=ANY(${ids}::bigint[]) AND pushed_at IS NULL AND read_at IS NULL
    RETURNING id::text, created_at`;
  for (const event of claimed) {
    const eligible = devices.filter(device => device.created_at <= event.created_at);
    if (!eligible.length) continue;
    const results = await Promise.allSettled(eligible.map(device => sendToDevice(user.id, device, event.id)));
    // Keep the atomic claim for concurrent workflow writes, but release it
    // when no provider accepted delivery so a later sync can retry.
    if (!results.some(result => result.status === "fulfilled" && result.value)) {
      await prisma.$executeRaw`UPDATE ips_notifications SET pushed_at=NULL
        WHERE user_id=${user.id} AND id=${event.id}::bigint AND read_at IS NULL`;
    }
  }
}

export async function pushChanges(source) {
  if (!pushKey()) {
    console.warn("push_vapid_missing_or_invalid");
    return;
  }
  await prisma.$executeRaw`DELETE FROM ips_push_subscriptions WHERE expires_at <= now()`;
  const devices = await prisma.$queryRaw`SELECT * FROM ips_push_subscriptions`;
  if (!devices.length) return;
  const users = await prisma.user.findMany({
    where: { id: { in: devices.map(d => d.user_id) }, isActive: true, OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] },
    select: { id: true, username: true, role: true, access: true },
  });
  for (const user of users) {
    await deliver(user, devices.filter(d => d.user_id === user.id), source)
      .catch(error => console.warn("notification_push_sync_failed", source, error.code || error.name));
  }
}

import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

const mockModules = new Map([
  ["../../../../lib/prisma", "export const prisma = globalThis.__loginTest.prisma;"],
  ["next/headers", "export const cookies = async () => globalThis.__loginTest.jar;"],
  ["../../../../lib/auditLog", "export const writeAuditLog = async (entry) => { globalThis.__loginTest.audit.push(entry); };"],
  ["../../../../lib/sessionActivityLog", "export const logSessionStart = async () => {}; export const logSessionEnd = async () => {};"],
  ["../../../../lib/hrSupply", "export const isHrSupplyMember = async () => false;"],
  ["next/server", "export const NextResponse = Response;"],
]);

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "../../../../lib/security") return nextResolve(new URL("../lib/security.js", import.meta.url).href, context);
    const source = mockModules.get(specifier) || mockModules.get(specifier.replace(/^\.\//, "../../../../lib/"));
    if (source) return { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});

const state = {
  prisma: {
    user: { findFirst: async () => state.user },
    session: {
      findMany: async () => [],
      deleteMany: async ({ where }) => { if (where.id) state.sessions = state.sessions.filter(s => s.data.id !== where.id); },
      delete: async ({ where }) => { state.sessions = state.sessions.filter(s => s.data.id !== where.id); },
      findUnique: async ({ where }) => {
        const session = state.sessions.find(s => s.data.id === where.id);
        return session ? { ...session.data, user: state.user } : null;
      },
      update: async ({ data }) => Object.assign(state.sessions[0].data, data),
      create: async (value) => { state.sessions.push(value); return value; },
    },
  },
  jar: { get: () => ({ value: state.cookies.at(-1)?.[1] }), set: (...args) => state.cookies.push(args) },
  audit: [],
  cookies: [],
  sessions: [],
  user: null,
};
globalThis.__loginTest = state;

const { GET, POST } = await import("../app/api/auth/[...action]/route.js");
process.env.CAPTCHA_ENFORCEMENT_ENABLED = "false";

let sequence = 0;
function reset() {
  state.audit.length = 0;
  state.cookies.length = 0;
  state.sessions.length = 0;
  state.user = { id: 42, username: `user-${++sequence}`, password: "correct", isActive: true, role: "user", access: [] };
}

async function login({ remember, token = `token-${++sequence}`, password = "correct", username = state.user.username, ip = `192.0.2.${++sequence}`, host = "ips.ipec.com", action = "login" } = {}) {
  const request = new Request(`https://${host}/api/auth/${action}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Host: host, "x-real-ip": ip },
    body: JSON.stringify({ username, password, remember, captchaToken: token }),
  });
  const response = await POST(request, { params: { action: [action] } });
  return { status: response.status, body: await response.json() };
}

test("optional CAPTCHA preserves credential checking and session cookies", async () => {
  for (const token of ["", "invalid-payload"]) {
    reset();
    assert.equal((await login({ token, password: "wrong" })).status, 401);
    assert.equal(state.sessions.length, 0);
    assert.equal((await login({ token })).status, 200);
    assert.equal(state.sessions.length, 1);
    assert.equal(state.cookies[0][2].httpOnly, true);
    assert.equal(state.cookies[0][2].sameSite, "lax");
  }
});
test("enforcement rejects missing CAPTCHA", async () => {
  reset(); process.env.CAPTCHA_ENFORCEMENT_ENABLED = "true"; process.env.ALTCHA_HMAC_SECRET_INTERNAL = "x".repeat(40);
  try { assert.equal((await login({ token: "" })).status, 400); assert.equal(state.sessions.length, 0); }
  finally { process.env.CAPTCHA_ENFORCEMENT_ENABLED = "false"; }
});

test("IP limit and account lock still block login", async () => {
  reset();
  for (let index = 0; index < 5; index++) {
    const result = await login({ token: `lock-${index}`, password: "wrong" });
    assert.equal(result.status, index === 4 ? 429 : 401);
  }
  assert.equal((await login({ token: "locked-valid" })).status, 429);
  assert.equal(state.sessions.length, 0);

  reset();
  const fixedIp = `198.51.100.${++sequence}`;
  for (let index = 0; index < 10; index++) {
    await login({ token: `rate-${index}`, password: "wrong", ip: fixedIp });
  }
  const limited = await login({ token: "rate-valid", ip: fixedIp });
  assert.equal(limited.status, 429);
  assert.equal(limited.body.error, "too_many_login_attempts");
  assert.equal(state.sessions.length, 0);
});

test("independent test-login remains available without issuing a session", async () => {
  reset();
  const result = await login({ action: "test-login", username: "test", password: "test", token: "test-only-token" });
  assert.equal(result.status, 200);
  assert.equal(state.sessions.length, 0);
});


test("remember persists across inactivity, respects the deadline and ends on logout", async (t) => {
  reset();
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const me = async () => (await GET(new Request("https://ips.ipec.com/api/auth/me"), { params: { action: ["me"] } })).json();
  assert.equal((await login({ remember: true })).status, 200);
  const duration = 14 * 86400;
  assert.equal(state.cookies[0][2].maxAge, duration);
  assert.equal(state.cookies[0][2].httpOnly, true);
  const deadline = Date.now() + duration * 1000;
  t.mock.timers.tick(86400000);
  const restored = await me();
  assert.equal(restored.user.id, state.user.id);
  assert.equal(Date.parse(restored.expiresAt), deadline);
  t.mock.timers.tick(deadline - Date.now());
  assert.equal((await me()).user, null);

  await login({ remember: true });
  const id = state.cookies.at(-1)[1];
  await POST(new Request("https://ips.ipec.com/api/auth/logout", { method: "POST" }), { params: { action: ["logout"] } });
  assert.equal(state.cookies.at(-1)[2].maxAge, 0);
  assert.ok(!state.sessions.some(s => s.data.id === id));
  assert.equal((await me()).user, null);
});

test("normal login keeps session-only cookie and existing timeouts", async () => {
  reset();
  await login({ remember: false });
  const s = state.sessions[0].data;
  assert.equal(state.cookies[0][2].maxAge, undefined);
  assert.equal(s.expiresAt - s.lastActivityAt, 1800000);
  assert.equal(s.absoluteExpiresAt - s.lastActivityAt, 28800000);
});

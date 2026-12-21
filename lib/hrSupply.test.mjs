import test from "node:test";
import assert from "node:assert/strict";
import { hrSupplyRecipients, isHrSupplyMember } from "./hrSupply.js";

test("HR access uses direct and role-based unit membership", async () => {
  const db = { unit: { findMany: async ({ where }) => {
    const [direct, appointment] = where.OR;
    if (direct.users.some.userId === 1) return [{ name: "منابع انسانی و اداری" }];
    if (appointment.roles.some.role.users.some.userId === 2) return [{ name: "منابع انساني و  اداري" }];
    return [{ name: "مدیریت پروژه" }];
  } } };
  assert.equal(await isHrSupplyMember(db, 1), true);
  assert.equal(await isHrSupplyMember(db, 2), true);
  assert.equal(await isHrSupplyMember(db, 3), false);
  assert.equal(await isHrSupplyMember(db, null), false);
});

test("only active, unexpired Marandi and Nouri accounts qualify", async () => {
  const db = { user: { findMany: async ({ where }) => {
    assert.deepEqual(where.username, { in: ["marandi", "nouri"], mode: "insensitive" });
    assert.equal(where.isActive, true);
    assert.equal(where.OR[0].expiresAt, null);
    assert.ok(where.OR[1].expiresAt.gt instanceof Date);
    return [];
  } } };
  assert.deepEqual(await hrSupplyRecipients(db), []);
});

import test from "node:test";
import assert from "node:assert/strict";
import { paymentHistory, paymentHistoryMatches, uniqueLegacyNames } from "./paymentRequestVisibility.js";

test("past recipients and actors remain visible after completion", () => {
  const history = paymentHistory({ historyJson: [
    { type: "step_set", assignedToUserId: "2" },
    { type: "approved", byUserId: 3 },
    { type: "step_clear" },
  ] });
  for (const id of [2, 3]) assert.ok(history.some((entry) => paymentHistoryMatches(entry, id)));
  assert.equal(history.some((entry) => paymentHistoryMatches(entry, 4)), false);
});

test("legacy object and nested assignments recognize user IDs only", () => {
  for (const entry of [
    { assigned_to_user_id: "2" }, { action: { actor: { id: 2 } } },
    { performedByUserId: 2 }, { action: { approved_by_user_id: 2 } },
  ]) {
    assert.equal(paymentHistoryMatches(paymentHistory({ historyJson: entry })[0], 2), true);
  }
  assert.equal(paymentHistoryMatches({ project: { id: 2 }, actor: { unitId: 2 } }, 2), false);
});

test("an explicit ID takes priority over an identical display name", () => {
  assert.equal(paymentHistoryMatches({ byUserId: 2, actorName: "Alex" }, 3, new Set(["Alex"])), false);
});

test("name-only history requires a unique account", async () => {
  const rows = [{ historyJson: { actorName: "Alex" } }];
  const users = [{ id: 2, name: "Alex" }];
  const db = { user: { findMany: async () => users } };
  const names = () => uniqueLegacyNames(db, rows, 2, { actorName: "Alex" }, (name) => name?.toLowerCase());
  assert.equal(paymentHistoryMatches(rows[0].historyJson, 2, await names()), true);
  users.push({ id: 3, username: "alex" });
  assert.equal(paymentHistoryMatches(rows[0].historyJson, 2, await names()), false);
});

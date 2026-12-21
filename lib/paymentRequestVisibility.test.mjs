import test from "node:test";
import assert from "node:assert/strict";
import { beneficiarySummary, isPaymentBeneficiary, paymentHistory, paymentHistoryMatches, uniqueLegacyNames } from "./paymentRequestVisibility.js";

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

test("an older payment can belong to a beneficiary outside its workflow", async () => {
  const users = [{ id: 8, name: "علی کریمی", username: "karimi" }, { id: 4, name: "دیگر" }];
  const db = { user: { findMany: async () => users } };
  const rows = [" علی  كريمي ", "Karimi", "کریمی", "دیگر", null].map(beneficiaryName => ({
    beneficiaryName, status: "approved", createdById: 4, historyJson: [{ byUserId: 4 }],
  }));
  const normalize = value => String(value || "").trim().toLowerCase().replace(/ي/g, "ی").replace(/ك/g, "ک").replace(/\s+/g, " ");
  const matches = async () => {
    const names = await uniqueLegacyNames(db, rows, 8, { actorName: users[0].name, userName: users[0].username }, normalize);
    return rows.map(row => isPaymentBeneficiary(row, 8, names));
  };
  assert.deepEqual(await matches(), [true, true, false, false, false]);
  users.push({ id: 9, name: "علی کریمی" });
  assert.deepEqual(await matches(), [false, true, false, false, false]);
  assert.equal(isPaymentBeneficiary({ beneficiaryUserId: 4, beneficiaryName: "Karimi" }, 8, new Set(["Karimi"])), false);
});

test("beneficiary-only summaries do not expose workflow data or grant actions", () => {
  const summary = beneficiarySummary({ id: 7, serial: "05/100/0123", status: "approved", amount: "20",
    bankInfo: "private", attachments: [{}], cashReceipts: [{}], historyJson: [{}], relatedLetters: [{}], canAct: true });
  assert.equal(summary.amount, "20");
  assert.equal(summary.status, "approved");
  assert.equal(summary.isBeneficiary, true);
  for (const key of ["bankInfo", "attachments", "cashReceipts", "historyJson", "relatedLetters"]) assert.ok(!(key in summary));
  for (const key of ["canAct", "canEdit", "canDelete"]) assert.equal(summary[key], false);
});

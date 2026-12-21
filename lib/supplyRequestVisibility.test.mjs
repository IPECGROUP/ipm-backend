import test from "node:test";
import assert from "node:assert/strict";
import { participatedInSupplyRequest as participated } from "./supplyRequestVisibility.js";

test("only creator and recipient participate in an active assignment", () => {
  const row = { createdById: 1, currentAssigneeUserId: 2, historyJson: null };
  assert.equal(participated(row, 1), true);
  assert.equal(participated(row, 2), true);
  assert.equal(participated(row, 3), false);
});

test("cleared steps retain previous recipients even without an action", () => {
  const row = { createdById: 1, currentAssigneeUserId: null, historyJson: [
    { type: "step_set", assignedToUserId: "2" },
    { type: "step_clear" },
  ] };
  assert.equal(participated(row, 2), true);
  assert.equal(participated(row, 3), false);
});

test("legacy workflow actors remain visible without assignment records", () => {
  for (const entry of [
    { type: "approved", byUserId: 2 }, { type: "return", userId: "2" },
    { type: "rejected", actorUserId: 2 }, { type: "supply_action", byUserId: 2 },
  ]) {
    assert.equal(participated({ historyJson: [entry] }, 2), true);
  }
});

test("watching, CC and planning edits do not grant participation", () => {
  assert.equal(participated({ historyJson: [
    null, { type: "cc_added", userIds: ["3"] },
    { type: "project_control_watchers", userIds: [3] },
    { type: "planning_edit", byUserId: 3 },
    { type: "approved", byUserId: 2 },
  ] }, 3), false);
});

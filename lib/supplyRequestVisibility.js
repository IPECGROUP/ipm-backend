const workflowActions = new Set([
  "created", "approved", "returned", "rejected", "approve", "return", "reject", "supply_action",
]);

// Only explicit organizational links count. Names and workflow hints can overlap.
export function sharesCreatorUnit(creator, viewerUnitIds) {
  const matches = (link) => viewerUnitIds.has(link.unitId);
  return Boolean(creator?.units?.some(matches) ||
    creator?.roles?.some(({ role }) => role?.units?.some(matches)));
}

export function participatedInSupplyRequest(row, userId) {
  const id = Number(userId);
  if (!Number.isSafeInteger(id) || id <= 0) return false;
  if (Number(row.createdById) === id || Number(row.currentAssigneeUserId) === id) return true;

  // A past assignment survives step_clear. CC and automatic watchers are not assignments.
  return Array.isArray(row.historyJson) && row.historyJson.some((entry) => {
    if (Number(entry?.assignedToUserId) === id) return true;
    if (!workflowActions.has(entry?.type)) return false;
    return Number(entry.byUserId ?? entry.actorUserId ?? entry.userId) === id;
  });
}

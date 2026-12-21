export function paymentHistory(row) {
  const history = row.historyJson;
  if (Array.isArray(history)) return history;
  return history && typeof history === "object" ? [history] : [];
}

// Legacy rows may store actor, assignee or action details as nested objects.
// Never treat unrelated IDs (projects, documents, attachments) as user IDs.
const personKeys = /^(actor|user|assignee|assignedto|performedby|approvedby|handledby|createdby|requester|owner|byuser)$/;
const idKeys = /^(byuser|user|actor|actoruser|assignedtouser|targetassigneeuser|assigneeuser|assignee|performedbyuser|approvedbyuser|handledbyuser|createdby|requester|owner)id$/;
const nameKeys = /^(actor|user|performedby|approvedby|handledby)name$/;

function historyIdentity(entry) {
  const ids = [], names = [];
  function visit(value, person = false) {
    if (!value || typeof value !== "object") return;
    for (const [field, child] of Object.entries(value)) {
      const key = field.toLowerCase().replaceAll("_", "");
      if (idKeys.test(key) || (person && key === "id")) {
        if (Number(child) > 0) ids.push(Number(child));
      } else if (nameKeys.test(key) || (person && ["name", "fullname"].includes(key))) {
        if (typeof child === "string" && child.trim()) names.push(child);
      } else if (["action", "actions", "registrationinfo"].includes(key) || personKeys.test(key)) {
        if (Array.isArray(child)) child.forEach((item) => visit(item, personKeys.test(key)));
        else visit(child, personKeys.test(key));
      }
    }
  }
  visit(entry);
  return { ids, names };
}

export function paymentHistoryMatches(entry, userId, legacyNames) {
  const { ids, names } = historyIdentity(entry);
  if (ids.length) return ids.includes(userId);
  return names.some((name) => legacyNames?.has(name));
}

// Only resolve names for records without IDs. A duplicate display name must
// never grant another account access to the same payment.
export async function uniqueLegacyNames(prisma, rows, userId, context, normalize) {
  const viewerNames = new Set([context.actorName, context.userName].map(normalize).filter(Boolean));
  const candidates = new Set();
  for (const row of rows) {
    // The payment form stores the beneficiary separately from the workflow.
    // An actor ID in the history identifies the actor, not the payee.
    if (row.beneficiaryUserId == null && row.beneficiaryName && viewerNames.has(normalize(row.beneficiaryName))) {
      candidates.add(row.beneficiaryName);
    }
    for (const entry of paymentHistory(row)) {
      const { ids, names } = historyIdentity(entry);
      if (!ids.length) {
        for (const name of names) if (viewerNames.has(normalize(name))) candidates.add(name);
      }
    }
  }
  if (!candidates.size) return candidates;
  const users = await prisma.user.findMany({ select: { id: true, name: true, username: true } });
  for (const name of candidates) {
    const key = normalize(name);
    const matches = users.filter((u) => normalize(u.name) === key || normalize(u.username) === key);
    if (matches.length !== 1 || Number(matches[0].id) !== Number(userId)) candidates.delete(name);
  }
  return candidates;
}

export function isPaymentBeneficiary(row, userId, legacyNames) {
  if (row.beneficiaryUserId != null) return Number(row.beneficiaryUserId) === Number(userId);
  return Boolean(row.beneficiaryName && legacyNames?.has(row.beneficiaryName));
}

// A free-text payee match only permits a read-only payment summary.
// Keep bank details, correspondence, receipts and internal history private.
export function beneficiarySummary(item) {
  const { id, serial, dateFa, date_jalali, scope, title, amount, exchangeRate, rialAmount,
    currencyTypeId, beneficiaryName, projectId, projectName, projectCode, status,
    createdById, createdByName, currentStepRoleKey, currentStepIndex, createdAt, updatedAt } = item;
  return { id, serial, dateFa, date_jalali, scope, title, amount, exchangeRate, rialAmount,
    currencyTypeId, beneficiaryName, projectId, projectName, projectCode, status,
    createdById, createdByName, currentStepRoleKey, currentStepIndex, createdAt, updatedAt,
    isBeneficiary: true, beneficiaryOnly: true, canAct: false, canEdit: false, canDelete: false };
}

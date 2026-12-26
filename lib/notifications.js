import { GET as payments } from "../app/api/requests/[[...slug]]/route";
import { GET as advances } from "../app/api/tenkhah/route";
import { GET as expenses } from "../app/api/petty-cash-expenses/route";
import { GET as supplies } from "../app/api/supply-requests/route";
import { GET as actions } from "../app/api/supply-actions/route";
import { userHasPagePermission } from "./pagePermissions";
import { InboxContext } from "./notificationEvents";
import { prisma } from "./prisma";
import { commentEvents } from "./letterComments";

/** @type {Array<[string, typeof payments, string, string, string, string]>} */
const sources = [
  ["payment", payments, "requests?view=inbox&workflowView=1", "payment_request", "درخواست پرداخت", "/finance/payment-request"],
  ["finance", advances, "tenkhah?inbox=1", "tenkhah", "درخواست پرداخت", "/finance/payment-request"],
  ["cash", expenses, "petty-cash-expenses?inbox=1", "petty_cash_expense", "تنخواه گردان", "/finance/tenkhah"],
  ["supply", supplies, "supply-requests?cartable=1", "supply_request", "درخواست تأمین", "/supply/request"],
  ["supply", actions, "supply-actions", "supply_actions", "درخواست تأمین", "/supply/request"],
];

// A push can be opened after another device has already read it. Resolve
// the recipient's own event, then let the destination enforce record access.
export async function notificationDestination(user, id) {
  const [event] = await prisma.$queryRaw`
    SELECT entity_type, entity_id FROM ips_notifications
    WHERE user_id = ${user.id} AND id = ${id}::bigint`;
  if (!event) return null;
  if (event.entity_type === "letter_comment") return (await commentEvents(user, id))[0]?.url ?? null;
  const type = event.entity_type === "petty_cash_report" ? "petty_cash_expense" : event.entity_type;
  const source = sources.find(entry => entry[3] === type);
  if (!source || !userHasPagePermission(user, source[4], "نمایش منو")) return null;
  return notificationUrl(source[5], event.entity_type, event.entity_id);
}

function notificationUrl(route, entityType, id) {
  return route + "?" + new URLSearchParams({ request: id, notificationTarget: entityType });
}

export function affected(source, group) {
  return !source || source === group || (source === "finance" && group === "payment");
}

// Reuse the same workflow filters for online and offline recipients. Only
// display fields leave this module, never the full request or its attachments.
export async function inbox(user, source) {
  const groups = await Promise.all(sources.map(async ([group, get, path, type, page, route]) => {
    if (!affected(source, group) || !userHasPagePermission(user, page, "نمایش منو")) return [];
    const response = await get(new Request("http://localhost/api/" + path), new InboxContext(user));
    if (!response.ok) throw new Error("inbox_failed_" + type);
    const { items } = await response.json();
    return items.filter(item => {
      if (group === "payment" || group === "finance") return item.canAct === true;
      if (type === "supply_actions") return Number(item.currentAssigneeUserId) === user.id && item.workflowStatus === "in_progress";
      return true;
    }).map(item => {
      const entityType = item.notificationTarget || type;
      const version = entityType === "petty_cash_report"
        ? item.notificationVersion ?? item.version : item.updatedAt;
      if (version == null) throw new Error("missing_notification_version_" + type);
      return {
        group, entityType, entityId: Number(item.id), version: String(version),
        url: notificationUrl(route, entityType, item.id),
        title: item.title || item.purpose || item.subject || item.description || "",
        serial: item.serial || item.requestNumber || item.request_number || "",
        creatorDecision: item.creatorDecision,
      };
    });
  }));
  const items = groups.flat();
  const comments = affected(source, "letters") ? await commentEvents(user) : [];
  if (!items.length) return comments;
  const data = JSON.stringify(items.map(({ entityType, entityId, version, url }) => ({ entityType, entityId, version, url })));
  await prisma.$executeRaw`
    INSERT INTO ips_notifications(user_id, entity_type, entity_id, event_version, url)
    SELECT ${user.id}, "entityType", "entityId", version, url FROM jsonb_to_recordset(${data}::jsonb)
      AS events("entityType" text, "entityId" int, version text, url text)
    ORDER BY "entityType", "entityId" ON CONFLICT DO NOTHING`;
  const rows = await prisma.$queryRaw`
    SELECT n.id::text, n.entity_type, n.entity_id FROM ips_notifications n
    JOIN jsonb_to_recordset(${data}::jsonb) AS e("entityType" text, "entityId" int, version text)
      ON (n.entity_type,n.entity_id,n.event_version) = (e."entityType",e."entityId",e.version)
    WHERE user_id = ${user.id} AND read_at IS NULL`;
  const ids = new Map(rows.map(r => [r.entity_type + ":" + r.entity_id, r.id]));
  return items.map(item => ({ ...item, notificationId: ids.get(item.entityType + ":" + item.entityId) }))
    .filter(item => item.notificationId).concat(comments);
}

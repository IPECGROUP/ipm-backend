import { InboxContext, notifyAfter } from "../../../lib/notificationEvents";
import { workflowColleagueIds } from "../../../lib/workflowUnitVisibility";
import { canDeleteFinancialRecords } from "../../../lib/deleteAccess";
import { prisma } from "../../../lib/prisma";
import { isSessionExpired } from "../../../lib/security";
import { nextSharedPaymentSerial } from "../../../lib/paymentSerial";
import { requirePagePermission } from "../../../lib/pagePermissions";
import { pettyCashLimitStatus, readPettyCashBalance } from "../../../lib/pettyCashLimit";
import { isProjectControlUnit } from "../../../lib/project-control-unit";

export const runtime = "nodejs";
const json = (data, status = 200) => Response.json(data, { status });
const cookie = (r, n) => String(r.headers.get("cookie") || "").match(new RegExp(`(?:^|;\\s*)${n}=([^;]+)`))?.[1] || "";
async function userIdOf(r) { const sid = cookie(r, "ipm_session"); const s = sid && await prisma.session.findUnique({ where: { id: sid } }).catch(() => null); if (s && !isSessionExpired(s)) return s.userId; const raw = r.headers.get("x-user-id") || cookie(r, "user_id"); return process.env.NODE_ENV !== "production" && /^\d+$/.test(raw) ? +raw : (process.env.NODE_ENV !== "production" ? 1 : null); }
// Keep the top administrators' tenkhah access scoped to request editing and
// listing. Workflow decisions still follow the normal assignee rules.
async function isTenkhahRequestAdmin(userId) {
  const user = await prisma.user.findUnique({
    where: { id: Number(userId) },
    select: { username: true },
  }).catch(() => null);
  return ["ali", "marandi"].includes(String(user?.username || "").trim().toLowerCase());
}
const amount = (v) => { const x = String(v ?? "").replace(/[۰-۹]/g, d => "۰۱۲۳۴۵۶۷۸۹".indexOf(d)).replace(/[٠-٩]/g, d => "٠١٢٣٤٥٦٧٨٩".indexOf(d)).replace(/[^\d]/g, ""); return x ? BigInt(x) : 0n; };
const englishDigits = (value = "") => String(value).replace(/[۰-۹]/g, d => "۰۱۲۳۴۵۶۷۸۹".indexOf(d)).replace(/[٠-٩]/g, d => "٠١٢٣٤٥٦٧٨٩".indexOf(d));

let ready;
async function ensure() {
  if (!ready) ready = (async () => {
    await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS tenkhah_requests (id SERIAL PRIMARY KEY, request_number VARCHAR(120) NOT NULL, request_date VARCHAR(20) NOT NULL, project_id INTEGER NOT NULL, requested_amount BIGINT NOT NULL, purpose TEXT NOT NULL DEFAULT '', currency VARCHAR(12) NOT NULL DEFAULT 'IRR', unregistered_balance BIGINT NOT NULL DEFAULT 0, unsettled_balance BIGINT NOT NULL DEFAULT 0, created_by_id INTEGER NOT NULL, project_manager_id INTEGER NOT NULL, finance_user_id INTEGER, current_assignee_user_id INTEGER, stage VARCHAR(20) NOT NULL DEFAULT 'project_manager', status VARCHAR(20) NOT NULL DEFAULT 'pending', manager_approved_date VARCHAR(20), project_liquidity BIGINT, charged_date VARCHAR(20), charged_amount BIGINT, cash_payment_amount BIGINT, cash_payment_currency VARCHAR(32), cash_payment_method VARCHAR(100), credit_payment_amount BIGINT, credit_payment_currency VARCHAR(32), credit_payment_description TEXT, created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP)`);
    await prisma.$executeRawUnsafe("ALTER TABLE tenkhah_requests ADD COLUMN IF NOT EXISTS payment_request_id INTEGER");
    await prisma.$executeRawUnsafe("ALTER TABLE tenkhah_requests ADD COLUMN IF NOT EXISTS beneficiary_user_id INTEGER");
    await prisma.$executeRawUnsafe("ALTER TABLE tenkhah_requests ADD COLUMN IF NOT EXISTS purpose TEXT NOT NULL DEFAULT ''");
    await prisma.$executeRawUnsafe("ALTER TABLE tenkhah_requests ADD COLUMN IF NOT EXISTS cash_payment_amount BIGINT");
    await prisma.$executeRawUnsafe("ALTER TABLE tenkhah_requests ADD COLUMN IF NOT EXISTS cash_payment_currency VARCHAR(32)");
    await prisma.$executeRawUnsafe("ALTER TABLE tenkhah_requests ADD COLUMN IF NOT EXISTS cash_payment_method VARCHAR(100)");
    await prisma.$executeRawUnsafe("ALTER TABLE tenkhah_requests ADD COLUMN IF NOT EXISTS credit_payment_amount BIGINT");
    await prisma.$executeRawUnsafe("ALTER TABLE tenkhah_requests ADD COLUMN IF NOT EXISTS credit_payment_currency VARCHAR(32)");
    await prisma.$executeRawUnsafe("ALTER TABLE tenkhah_requests ADD COLUMN IF NOT EXISTS credit_payment_description TEXT");
    await prisma.$executeRawUnsafe("ALTER TABLE tenkhah_requests ADD COLUMN IF NOT EXISTS workflow_history JSONB NOT NULL DEFAULT '[]'::jsonb");
    await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS tenkhah_settlements (id SERIAL PRIMARY KEY, tenkhah_request_id INTEGER NOT NULL, created_by_id INTEGER NOT NULL, current_assignee_user_id INTEGER, stage VARCHAR(32) NOT NULL DEFAULT 'control_project', status VARCHAR(24) NOT NULL DEFAULT 'pending', created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP)`);
    await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS tenkhah_settlement_entries (id SERIAL PRIMARY KEY, settlement_id INTEGER NOT NULL, expense_date VARCHAR(20) NOT NULL, description TEXT NOT NULL DEFAULT '', budget_code VARCHAR(80) NOT NULL, amount BIGINT NOT NULL, file_name VARCHAR(255), file_url TEXT, created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP)`);
    await prisma.$executeRawUnsafe("CREATE INDEX IF NOT EXISTS tenkhah_assignee_idx ON tenkhah_requests(current_assignee_user_id)");
    await prisma.$executeRawUnsafe("CREATE UNIQUE INDEX IF NOT EXISTS tenkhah_payment_request_idx ON tenkhah_requests(payment_request_id) WHERE payment_request_id IS NOT NULL");
    await prisma.$executeRawUnsafe("CREATE INDEX IF NOT EXISTS tenkhah_settlement_assignee_idx ON tenkhah_settlements(current_assignee_user_id)");
    await prisma.$executeRawUnsafe("CREATE INDEX IF NOT EXISTS tenkhah_settlements_request_id_idx ON tenkhah_settlements(tenkhah_request_id)");
    await prisma.$executeRawUnsafe("CREATE INDEX IF NOT EXISTS tenkhah_settlement_entries_settlement_id_idx ON tenkhah_settlement_entries(settlement_id)");
    // A tenkhah is created together with a PaymentRequest.  Older records
    // could finish in the payment workflow without the mirror tenkhah row
    // being marked as charged, which hid the received amount from its
    // beneficiary.  Reconcile those rows when this API starts so existing
    // approved requests become available as well as future ones.
    await prisma.$executeRawUnsafe(`
      UPDATE tenkhah_requests t
      SET charged_amount = CASE
            WHEN COALESCE(p."cashAmount",0) + COALESCE(p."creditAmount",0) > 0
              THEN COALESCE(p."cashAmount",0) + COALESCE(p."creditAmount",0)
            ELSE COALESCE(p.amount,t.requested_amount,0)
          END,
          cash_payment_amount = COALESCE(p."cashAmount",0),
          credit_payment_amount = COALESCE(p."creditAmount",0),
          charged_date = COALESCE(NULLIF(t.charged_date,''),NULLIF(p."cashDateJalali",''),t.request_date),
          status = 'charged',stage = 'completed',current_assignee_user_id = NULL,
          updated_at = CURRENT_TIMESTAMP
      FROM "PaymentRequest" p
      WHERE p.id = t.payment_request_id AND p.status = 'approved' AND t.status <> 'charged'
    `);
  })();
  return ready;
}
async function requests(where = "", params = []) {
  return prisma.$queryRawUnsafe(`SELECT t.id,t.updated_at AS "updatedAt",t.request_number AS "requestNumber",t.request_date AS "requestDate",t.project_id AS "projectId",t.requested_amount::text AS "requestedAmount",t.purpose,t.currency,
    ((CASE WHEN t.status='charged' THEN COALESCE(t.charged_amount,0) ELSE 0 END)-COALESCE((SELECT SUM(e.amount) FROM tenkhah_settlements s JOIN tenkhah_settlement_entries e ON e.settlement_id=s.id WHERE s.tenkhah_request_id=t.id),0))::text AS "unregisteredBalance",
    (COALESCE((SELECT SUM(e.amount) FROM tenkhah_settlements s JOIN tenkhah_settlement_entries e ON e.settlement_id=s.id WHERE s.tenkhah_request_id=t.id),0)-COALESCE((SELECT SUM(e.amount) FROM tenkhah_settlements s JOIN tenkhah_settlement_entries e ON e.settlement_id=s.id WHERE s.tenkhah_request_id=t.id AND s.status='completed'),0))::text AS "unsettledBalance",
    COALESCE((SELECT SUM(e.amount) FROM tenkhah_settlements s JOIN tenkhah_settlement_entries e ON e.settlement_id=s.id WHERE s.tenkhah_request_id=t.id),0)::text AS "registeredAmount",
    COALESCE((SELECT SUM(e.amount) FROM tenkhah_settlements s JOIN tenkhah_settlement_entries e ON e.settlement_id=s.id WHERE s.tenkhah_request_id=t.id AND s.status='completed'),0)::text AS "approvedAmount",
    ((CASE WHEN t.status='charged' THEN COALESCE(t.charged_amount,0) ELSE 0 END)-COALESCE((SELECT SUM(e.amount) FROM tenkhah_settlements s JOIN tenkhah_settlement_entries e ON e.settlement_id=s.id WHERE s.tenkhah_request_id=t.id AND s.status='completed'),0))::text AS "totalOutstandingBalance",
    t.payment_request_id AS "paymentRequestId",t.created_by_id AS "createdById",COALESCE(t.beneficiary_user_id,t.created_by_id) AS "beneficiaryUserId",beneficiary.name AS "beneficiaryName",beneficiary.username AS "beneficiaryUsername",t.project_manager_id AS "projectManagerId",t.finance_user_id AS "financeUserId",t.current_assignee_user_id AS "currentAssigneeUserId",t.stage,t.status,t.workflow_history AS "workflowHistory",t.created_at AS "createdAt",t.manager_approved_date AS "managerApprovedDate",t.project_liquidity::text AS "projectLiquidity",t.charged_date AS "chargedDate",t.charged_amount::text AS "chargedAmount",t.cash_payment_amount::text AS "cashPaymentAmount",t.cash_payment_currency AS "cashPaymentCurrency",t.cash_payment_method AS "cashPaymentMethod",t.credit_payment_amount::text AS "creditPaymentAmount",t.credit_payment_currency AS "creditPaymentCurrency",t.credit_payment_description AS "creditPaymentDescription",p.code AS "projectCode",p.name AS "projectName",creator.name AS "requesterName",creator.username AS "requesterUsername",assignee.name AS "currentAssigneeName" FROM tenkhah_requests t LEFT JOIN projects p ON p.id=t.project_id LEFT JOIN "User" creator ON creator.id=t.created_by_id LEFT JOIN "User" beneficiary ON beneficiary.id=COALESCE(t.beneficiary_user_id,t.created_by_id) LEFT JOIN "User" assignee ON assignee.id=t.current_assignee_user_id ${where} ORDER BY t.created_at DESC`, ...params);
}
async function settlements(ids) { if (!ids.length) return []; const data = await prisma.$queryRawUnsafe(`SELECT s.id,s.tenkhah_request_id AS "tenkhahRequestId",s.created_by_id AS "createdById",s.current_assignee_user_id AS "currentAssigneeUserId",s.stage,s.status,u.name AS "currentAssigneeName",u.username AS "currentAssigneeUsername" FROM tenkhah_settlements s LEFT JOIN "User" u ON u.id=s.current_assignee_user_id WHERE s.tenkhah_request_id=ANY($1::int[]) ORDER BY s.created_at DESC`, ids); const es = await prisma.$queryRawUnsafe(`SELECT id,settlement_id AS "settlementId",expense_date AS "expenseDate",description,budget_code AS "budgetCode",amount::text AS amount,file_name AS "fileName",file_url AS "fileUrl" FROM tenkhah_settlement_entries WHERE settlement_id=ANY($1::int[]) ORDER BY id`, data.map(x => x.id)); return data.map(s => ({ ...s, entries: es.filter(e => +e.settlementId === +s.id) })); }
const norm = (value = "") => String(value).toLowerCase().replace(/ي/g, "ی").replace(/ك/g, "ک").replace(/\s+/g, " ");
function isWorkflowUnitMember(stage, links = []) {
  if (stage === "control_project") return (Array.isArray(links) ? links : []).some((link) => isProjectControlUnit(link?.unit));
  const unitNames = (Array.isArray(links) ? links : []).flatMap((link) => [norm(link?.unit?.name), norm(link?.unit?.code)]).filter(Boolean);
  const isProjectManagement = unitNames.some((name) => name.includes(norm("مدیریت پروژه")) || name.includes("project management"));
  if (stage === "project_manager") return isProjectManagement;
  // A user can legitimately belong to both project management and senior
  // management. Do not exclude them from the later workflow step.
  if (stage === "management") return unitNames.some((name) => name.includes(norm("مدیریت")) || name.includes("management"));
  if (stage === "finance") return unitNames.some((name) => /مالی|حسابداری|finance|accounting/i.test(name));
  return false;
}
async function isFinanceUser(userId) {
  const financeUsers = await settlementRecipients("finance", null);
  return financeUsers.some((user) => Number(user.id) === Number(userId));
}
async function isManagementUser(userId) {
  const users = await settlementRecipients("management", null);
  return users.some((user) => Number(user.id) === Number(userId));
}
async function financeRequesterManagementRecipients() {
  // Finance-originated petty-cash requests skip project management and are
  // deliberately routed only to the two named senior-management accounts.
  const users = await prisma.user.findMany({
    where: { username: { in: ["marandi", "nouri"], mode: "insensitive" }, isActive: { not: false } },
    select: { id: true, name: true, username: true, email: true },
    orderBy: { id: "asc" },
  });
  return users;
}
async function settlementRecipients(stage, excludeId) {
  // A user's membership can come from a direct unit assignment or from one of
  // that unit's designated positions (UnitRoleMap -> UserRoleMap).
  const mappedMembers = await prisma.$queryRawUnsafe(`
    SELECT DISTINCT urm."userId" AS "userId", un."name" AS "unitName", un."code" AS "unitCode"
    FROM "UserRoleMap" urm
    INNER JOIN "UnitRoleMap" unit_role ON unit_role."roleId" = urm."roleId"
    INNER JOIN "Unit" un ON un."id" = unit_role."unitId"
  `).catch(() => []);
  const mappedUserIds = new Set(
    mappedMembers
      .filter((row) => isWorkflowUnitMember(stage, [{ unit: { name: row?.unitName, code: row?.unitCode } }]))
      .map((row) => Number(row.userId))
  );
  const users = await prisma.user.findMany({ include: { units: { include: { unit: true } }, roles: { include: { role: true } } }, orderBy: { id: "asc" } });
  return users.filter(u => u.isActive !== false).filter(u =>
    mappedUserIds.has(Number(u.id)) || isWorkflowUnitMember(stage, u.units)
  ).map(u => ({ id: u.id, name: u.name, username: u.username, email: u.email }));
}

export async function GET(r, ctx) {
  const viewer = ctx instanceof InboxContext ? ctx.user : null;
  try {
    await ensure(); const uid = viewer?.id ?? await userIdOf(r); if (!uid) return json({ error: "unauthorized" }, 401);
    const url = new URL(r.url), recipientStage = url.searchParams.get("recipients"), balanceBeneficiaryId = +url.searchParams.get("beneficiaryId");
    const dashboardReport = url.searchParams.get("dashboard") === "1";
    if (dashboardReport) { const denied = await requirePagePermission(r, "پیش‌بینی جریان نقدی", "داشبورد مدیریت مالی"); if (denied) return denied; }
    const tenkhahAdmin = dashboardReport ? false : await isTenkhahRequestAdmin(uid);
    const workflowView = url.searchParams.get("workflowView") === "1";
    const canViewAllRequests = dashboardReport || (!workflowView && (tenkhahAdmin || await canDeleteFinancialRecords(uid)));
    // Beneficiary selection is intentionally independent from administrative
    // role-management access. Return only the profile fields needed by the
    // request form, never users' roles or unit assignments.
    if (url.searchParams.get("beneficiaries") === "1") {
      const users = await prisma.user.findMany({
        select: { id: true, name: true, username: true, email: true, isActive: true },
        orderBy: [{ name: "asc" }, { username: "asc" }, { id: "asc" }],
      });
      return json({ users });
    }
    if (url.searchParams.get("currentUserFinance") === "1") return json({ isFinance: await isFinanceUser(uid) });
    if (url.searchParams.get("limit") === "1") return json(await pettyCashLimitStatus(uid));
    if (recipientStage === "finance_request_management") return json({ users: await financeRequesterManagementRecipients() });
    if (["control_project", "finance", "project_manager", "management"].includes(recipientStage)) return json({ users: await settlementRecipients(recipientStage, uid) });
    // A petty-cash debt belongs to its beneficiary, not to the project that
    // happened to be selected when it was requested.  Project remains on the
    // request for budgeting and workflow, while every balance shown to the
    // user is the aggregate across that beneficiary's projects.
    if (balanceBeneficiaryId) {
      return json(await readPettyCashBalance(balanceBeneficiaryId));
    }
    const inbox = url.searchParams.get("inbox") === "1";
    const colleagueIds = canViewAllRequests || workflowView ? [] : Array.from(await workflowColleagueIds(prisma, uid));
    const financeMember = dashboardReport ? false : await isFinanceUser(uid);
    // Finance is a shared queue.  Do not let an old individual assignee hide
    // the request from the other members of the finance unit.
    const managementMember = dashboardReport ? false : await isManagementUser(uid);
    const sharedFinanceWhere = financeMember ? " OR (t.stage='finance' AND t.status='pending')" : "";
    const sharedManagementWhere = managementMember
      ? workflowView
        ? " OR (t.stage='management' AND t.status='pending' AND t.current_assignee_user_id IS NULL)"
        : " OR (t.stage='management' AND t.status='pending')"
      : "";
    const historicalFinanceWhere = financeMember ? " OR COALESCE(t.workflow_history,'[]'::jsonb) @> '[{\"assignedToUnit\":\"finance\"}]'::jsonb" : "";
    const historicalManagementWhere = managementMember ? " OR COALESCE(t.workflow_history,'[]'::jsonb) @> '[{\"assignedToUnit\":\"management\"}]'::jsonb" : "";
    // Beneficiaries can view their requests in the payment table without
    // receiving a new inbox assignment or approval rights.
    const extraVisibility = workflowView
      ? `${inbox ? "" : " OR t.beneficiary_user_id=$1"}
          OR EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(t.workflow_history,'[]'::jsonb)) h
          WHERE h->>'assignedToUserId'=$1::int::text OR h->>'byUserId'=$1::int::text)`
      : ` OR COALESCE(t.beneficiary_user_id,t.created_by_id)=$1
          OR EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(t.workflow_history,'[]'::jsonb)) h
          WHERE h->>'type' IN ('approved','returned','rejected','approve','return','reject')
            AND COALESCE(h->>'stage','') <> 'requester' AND h->>'byUserId' = ANY($2::text[]))`;
    const items = await requests(canViewAllRequests ? "" : inbox
      ? `WHERE t.current_assignee_user_id=$1 OR t.project_manager_id=$1 OR t.finance_user_id=$1${extraVisibility}${sharedFinanceWhere}${sharedManagementWhere}${historicalFinanceWhere}${historicalManagementWhere} OR COALESCE(t.workflow_history,'[]'::jsonb) @> jsonb_build_array(jsonb_build_object('byUserId', $1)) OR EXISTS (SELECT 1 FROM tenkhah_settlements s WHERE s.tenkhah_request_id=t.id AND s.current_assignee_user_id=$1)`
      : `WHERE t.created_by_id=$1 OR t.current_assignee_user_id=$1 OR t.project_manager_id=$1 OR t.finance_user_id=$1${extraVisibility}${sharedFinanceWhere}${sharedManagementWhere}${historicalFinanceWhere}${historicalManagementWhere} OR COALESCE(t.workflow_history,'[]'::jsonb) @> jsonb_build_array(jsonb_build_object('byUserId', $1)) OR EXISTS (SELECT 1 FROM tenkhah_settlements s WHERE s.tenkhah_request_id=t.id AND (s.current_assignee_user_id=$1 OR s.created_by_id=$1))`, canViewAllRequests ? [] : workflowView ? [uid] : [uid, colleagueIds.map(String)]);
    // Workflow entries retain the actor id. Resolve it here so the client can
    // show the same person/date/note audit trail as payment requests.
    const workflowActorIds = [...new Set(items.flatMap((item) => (Array.isArray(item.workflowHistory) ? item.workflowHistory : [])
      .map((entry) => Number(entry?.byUserId))
      .filter(Number.isInteger)))];
    const workflowActors = workflowActorIds.length
      ? await prisma.user.findMany({ where: { id: { in: workflowActorIds } }, select: { id: true, name: true, username: true, email: true } })
      : [];
    const workflowActorNames = new Map(workflowActors.map((person) => [Number(person.id), person.name || person.username || person.email || null]));
    const itemsWithWorkflowActors = items.map((item) => ({
      ...item,
      workflowHistory: (Array.isArray(item.workflowHistory) ? item.workflowHistory : []).map((entry) => {
        const actorName = workflowActorNames.get(Number(entry?.byUserId));
        return actorName ? { ...entry, actorName } : entry;
      }),
    }));
    const managementApproverIds = dashboardReport
      ? [...new Set(itemsWithWorkflowActors.flatMap((item) => (Array.isArray(item.workflowHistory) ? item.workflowHistory : [])
        .filter((entry) => entry?.stage === "management" && ["approve", "approved"].includes(entry?.type))
        .map((entry) => Number(entry?.byUserId))
        .filter(Number.isInteger)))]
      : [];
    const managementApprovers = managementApproverIds.length
      ? await prisma.user.findMany({ where: { id: { in: managementApproverIds } }, select: { id: true, name: true, username: true, email: true } })
      : [];
    const managementApproverById = new Map(managementApprovers.map((person) => [Number(person.id), person.name || person.username || person.email || null]));
    const managementApproverByRequestId = new Map(itemsWithWorkflowActors.map((item) => {
      const approval = [...(Array.isArray(item.workflowHistory) ? item.workflowHistory : [])]
        .reverse()
        .find((entry) => entry?.stage === "management" && ["approve", "approved"].includes(entry?.type));
      return [Number(item.id), managementApproverById.get(Number(approval?.byUserId)) || null];
    }));
    const all = dashboardReport ? [] : await settlements(itemsWithWorkflowActors.map(x => x.id)); const shown = inbox ? all.filter(s => +s.currentAssigneeUserId === uid && s.status === "pending") : all.filter(s => +s.createdById === uid || +s.currentAssigneeUserId === uid);
    const beneficiaryBalances = dashboardReport && url.searchParams.get("beneficiaryBalances") === "1"
      ? await Promise.all([...new Set(items.filter((item) => item.status === "charged").map((item) => Number(item.beneficiaryUserId)).filter((id) => Number.isInteger(id) && id > 0))].map(async (id) => {
        const item = items.find((request) => Number(request.beneficiaryUserId) === id);
        const balance = await readPettyCashBalance(id);
        return {
          id,
          name: item?.beneficiaryName || item?.beneficiaryUsername || item?.requesterName || `کاربر #${id}`,
          ...balance,
        };
      }))
      : undefined;
    return json({ beneficiaryBalances, items: itemsWithWorkflowActors.map(x => ({
      ...x,
      managementApprover: dashboardReport ? managementApproverByRequestId.get(Number(x.id)) || null : null,
      canAct: !dashboardReport && x.status === "pending" && (x.stage === "finance" ? financeMember : x.stage === "management" ? (x.currentAssigneeUserId ? +x.currentAssigneeUserId === uid : managementMember) : +x.currentAssigneeUserId === uid),
      canEdit: !dashboardReport && (tenkhahAdmin || canViewAllRequests),
      settlements: all.filter(s => +s.tenkhahRequestId === +x.id),
    })), settlements: shown });
  } catch (e) { return json({ error: "internal_error", message: String(e?.message || e) }, 500); }
}

export const POST = notifyAfter("finance", handlePOST);

async function handlePOST(r) {
  try {
    await ensure(); const uid = await userIdOf(r); if (!uid) return json({ error: "unauthorized" }, 401); const b = await r.json().catch(() => ({}));
    if (b.action === "create_settlement") {
      const tid = +b.tenkhahRequestId, next = +b.sendToUserId, entries = Array.isArray(b.entries) ? b.entries : [];
      const settledAmount = entries.reduce((total, entry) => total + amount(entry.amount), 0n);
      if (!next || !entries.length || settledAmount <= 0n) return json({ error: "invalid_settlement" }, 400);
      if (entries.some(e => !String(e.expenseDate || "").trim() || !String(e.budgetCode || "").trim() || amount(e.amount) <= 0n)) return json({ error: "invalid_entry" }, 400);
      const result = await prisma.$transaction(async (tx) => {
        const rows = await tx.$queryRawUnsafe('SELECT created_by_id, COALESCE(beneficiary_user_id,created_by_id) AS beneficiary FROM tenkhah_requests WHERE id=$1', tid);
        const t = rows[0];
        if (!t || Number(t.created_by_id) !== uid) return false;
        await tx.$executeRawUnsafe("SELECT pg_advisory_xact_lock($1)", Number(t.beneficiary));
        const balance = await readPettyCashBalance(Number(t.beneficiary), tx);
        const requestBalance = await tx.$queryRawUnsafe(`SELECT (CASE WHEN t.status='charged' THEN COALESCE(t.charged_amount,0) ELSE 0 END)-COALESCE((SELECT SUM(e.amount) FROM tenkhah_settlements s JOIN tenkhah_settlement_entries e ON e.settlement_id=s.id WHERE s.tenkhah_request_id=t.id),0) AS available FROM tenkhah_requests t WHERE t.id=$1 FOR UPDATE`, tid);
        if (settledAmount > BigInt(balance.unregisteredBalance) || settledAmount > BigInt(requestBalance[0].available)) return false;
        const inserted = await tx.$queryRawUnsafe("INSERT INTO tenkhah_settlements (tenkhah_request_id,created_by_id,current_assignee_user_id) VALUES ($1,$2,$3) RETURNING id", tid, uid, next);
        for (const e of entries) await tx.$executeRawUnsafe("INSERT INTO tenkhah_settlement_entries (settlement_id,expense_date,description,budget_code,amount,file_name,file_url) VALUES ($1,$2,$3,$4,$5::bigint,$6,$7)", inserted[0].id, String(e.expenseDate), String(e.description || ""), String(e.budgetCode), String(amount(e.amount)), e.fileName || null, e.fileUrl || null);
        await tx.$executeRawUnsafe("UPDATE tenkhah_requests SET unregistered_balance=unregistered_balance-$1::bigint,updated_at=CURRENT_TIMESTAMP WHERE id=$2", String(settledAmount), tid);
        return true;
      });
      if (!result) return json({ error: "invalid_settlement" }, 400);
      return json({ ok: true }, 201);
    }
    const pid = +b.projectId, selectedRecipientId = +b.projectManagerId, beneficiaryId = +b.beneficiaryUserId, w = amount(b.amount);
    const beneficiary = beneficiaryId ? await prisma.user.findUnique({ where: { id: beneficiaryId }, select: { id: true } }) : null;
    if (!String(b.requestDate || "").trim() || !String(b.purpose || "").trim() || !pid || !selectedRecipientId || !beneficiary || w <= 0n) return json({ error: "invalid_input" }, 400);
    if ((await pettyCashLimitStatus(uid)).blocked) return json({ error: "petty_cash_limit_reached" }, 409);
    const requesterIsFinance = await isFinanceUser(uid);
    const validRecipients = requesterIsFinance
      ? await financeRequesterManagementRecipients()
      : await settlementRecipients("project_manager", uid);
    if (!validRecipients.some((user) => +user.id === selectedRecipientId)) return json({ error: requesterIsFinance ? "invalid_management_recipient" : "invalid_project_manager_user" }, 400);
    const initialAssigneeId = selectedRecipientId;
    const initialStage = requesterIsFinance ? "management" : "project_manager";
    const requestNumber = await nextSharedPaymentSerial(prisma, { dateJalali: b.requestDate, projectId: pid });
    // A tenkhah remains in its own tables and workflow.  The linked payment
    // request is a tracking identity only and is excluded from the normal
    // payment-request API, so its workflow can never be mixed with tenkhah.
    const linkedPayment = await prisma.paymentRequest.create({ data: {
      serial: requestNumber, dateJalali: String(b.requestDate), scope: "tenkhah",
      title: `تنخواه - ${String(b.purpose).trim()}`, amount: w, projectId: pid, docId: "tenkhah_request",
      createdById: uid, currentAssigneeUserId: initialAssigneeId, status: "pending",
      historyJson: [{ type: "created", at: new Date().toISOString(), byUserId: uid, rialAmount: String(w) }],
    } });
    const history = JSON.stringify([{ type: "created", at: new Date().toISOString(), byUserId: uid }, { type: "step_set", stage: initialStage, assignedToUserId: initialAssigneeId, at: new Date().toISOString() }]);
    await prisma.$executeRawUnsafe("INSERT INTO tenkhah_requests (payment_request_id,request_number,request_date,project_id,requested_amount,purpose,currency,unregistered_balance,unsettled_balance,created_by_id,beneficiary_user_id,project_manager_id,finance_user_id,current_assignee_user_id,project_liquidity,stage,workflow_history) VALUES ($1,$2,$3,$4,$5::bigint,$6,$7,$8::bigint,$9::bigint,$10,$11,$12,$13,$14,$15::bigint,$16,$17::jsonb)", linkedPayment.id, requestNumber, String(b.requestDate), pid, String(w), String(b.purpose).trim(), String(b.currency || ""), String(w), String(w), uid, beneficiaryId, requesterIsFinance ? null : initialAssigneeId, null, initialAssigneeId, String(amount(b.projectLiquidity)), initialStage, history);
    return json({ ok: true, requestNumber }, 201);
  } catch (e) { return json({ error: "internal_error", message: String(e?.message || e) }, 500); }
}

export const PATCH = notifyAfter("finance", handlePATCH);

async function handlePATCH(r) {
  try {
    await ensure(); const uid = await userIdOf(r), b = await r.json().catch(() => ({}));
    if (b.action === "edit_request") {
      if (!(await isTenkhahRequestAdmin(uid))) return json({ error: "forbidden" }, 403);
      const id = +b.id, projectId = +b.projectId, beneficiaryId = +b.beneficiaryUserId, requestedAmount = amount(b.amount);
      const row = (await requests("WHERE t.id=$1", [id]))[0];
      const [project, beneficiary] = await Promise.all([
        projectId ? prisma.project.findUnique({ where: { id: projectId }, select: { id: true } }) : null,
        beneficiaryId ? prisma.user.findUnique({ where: { id: beneficiaryId }, select: { id: true } }) : null,
      ]);
      if (!row || !project || !beneficiary || !String(b.requestDate || "").trim() || !String(b.purpose || "").trim() || requestedAmount <= 0n) return json({ error: "invalid_input" }, 400);
      await prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(
          "UPDATE tenkhah_requests SET request_date=$1,project_id=$2,beneficiary_user_id=$3,requested_amount=$4::bigint,purpose=$5,currency=$6,updated_at=CURRENT_TIMESTAMP WHERE id=$7",
          String(b.requestDate), projectId, beneficiaryId, String(requestedAmount), String(b.purpose).trim(), String(b.currency || row.currency || "IRR"), id,
        );
        if (row.paymentRequestId) await tx.paymentRequest.update({
          where: { id: Number(row.paymentRequestId) },
          data: { dateJalali: String(b.requestDate), projectId, amount: requestedAmount, title: `تنخواه - ${String(b.purpose).trim()}` },
        });
      });
      return json({ ok: true });
    }
    if (b.action === "advance_settlement") {
      const s = (await prisma.$queryRawUnsafe("SELECT * FROM tenkhah_settlements WHERE id=$1", +b.settlementId))[0]; if (!s || +s.current_assignee_user_id !== uid || s.status !== "pending") return json({ error: "not_allowed" }, 403);
      if (s.stage === "project_manager") await prisma.$executeRawUnsafe("UPDATE tenkhah_settlements SET stage='requester_delivery',current_assignee_user_id=created_by_id,updated_at=CURRENT_TIMESTAMP WHERE id=$1", s.id);
      else if (s.stage === "requester_delivery") {
        const rows = await prisma.$queryRawUnsafe(`SELECT COALESCE(SUM(e.amount),0)::text AS total FROM tenkhah_settlement_entries e WHERE e.settlement_id=$1`, s.id);
        await prisma.$executeRawUnsafe("UPDATE tenkhah_requests SET unsettled_balance=GREATEST(0,unsettled_balance-$1::bigint),updated_at=CURRENT_TIMESTAMP WHERE id=$2", rows[0].total, s.tenkhah_request_id);
        await prisma.$executeRawUnsafe("UPDATE tenkhah_settlements SET stage='completed',status='completed',current_assignee_user_id=NULL,updated_at=CURRENT_TIMESTAMP WHERE id=$1", s.id);
      } else { const next = +b.sendToUserId; if (!next) return json({ error: "next_user_required" }, 400); await prisma.$executeRawUnsafe("UPDATE tenkhah_settlements SET stage=$1,current_assignee_user_id=$2,updated_at=CURRENT_TIMESTAMP WHERE id=$3", s.stage === "control_project" ? "finance" : "project_manager", next, s.id); }
      return json({ ok: true });
    }
    const row = (await requests("WHERE t.id=$1", [+b.id]))[0];
    // The financial stage is shared by all finance members, including for
    // legacy rows that still have an individual assignee value.
    const canActOnSharedFinance = row?.stage === "finance" && await isFinanceUser(uid);
    const canActOnSharedManagement = row?.stage === "management" && !row?.currentAssigneeUserId && await isManagementUser(uid);
    if (!uid || !row || (+row.currentAssigneeUserId !== uid && !canActOnSharedFinance && !canActOnSharedManagement) || row.status !== "pending") return json({ error: "not_allowed" }, 403);
    const decision = ["approve", "return", "reject"].includes(b.action) ? b.action : "approve";
    const history = Array.isArray(row.workflowHistory) ? row.workflowHistory : [];
    history.push({ type: decision, stage: row.stage, at: new Date().toISOString(), byUserId: uid, note: String(b.note || "").slice(0, 1000) });
    if (decision === "reject") {
      await prisma.$executeRawUnsafe("UPDATE tenkhah_requests SET status='rejected',stage='completed',unregistered_balance=0,unsettled_balance=0,current_assignee_user_id=NULL,workflow_history=$1::jsonb,updated_at=CURRENT_TIMESTAMP WHERE id=$2", JSON.stringify(history), row.id);
      if (row.paymentRequestId) await prisma.paymentRequest.update({ where: { id: Number(row.paymentRequestId) }, data: { status: "rejected", currentAssigneeUserId: null } });
      return json({ ok: true });
    }
    if (decision === "return") {
      await prisma.$executeRawUnsafe("UPDATE tenkhah_requests SET status='returned',stage='returned',current_assignee_user_id=created_by_id,workflow_history=$1::jsonb,updated_at=CURRENT_TIMESTAMP WHERE id=$2", JSON.stringify(history), row.id);
      if (row.paymentRequestId) await prisma.paymentRequest.update({ where: { id: Number(row.paymentRequestId) }, data: { status: "returned", currentAssigneeUserId: row.createdById } });
      return json({ ok: true });
    }
    if (row.stage === "project_manager") {
      if (!String(b.approvedDate || "").trim()) return json({ error: "invalid_input" }, 400);
      const managers = await settlementRecipients("management", row.createdById);
      if (!managers.length) return json({ error: "management_users_not_found" }, 400);
      history.push({ type: "step_set", stage: "management", assignedToUnit: "management", at: new Date().toISOString() });
      await prisma.$executeRawUnsafe("UPDATE tenkhah_requests SET current_assignee_user_id=NULL,stage='management',manager_approved_date=$1,workflow_history=$2::jsonb,updated_at=CURRENT_TIMESTAMP WHERE id=$3", String(b.approvedDate), JSON.stringify(history), row.id);
      if (row.paymentRequestId) {
        const linked = await prisma.paymentRequest.findUnique({ where: { id: Number(row.paymentRequestId) }, select: { historyJson: true } });
        const linkedHistory = Array.isArray(linked?.historyJson) ? linked.historyJson : [];
        await prisma.paymentRequest.update({
          where: { id: Number(row.paymentRequestId) },
          data: {
            status: "pending",
            currentAssigneeUserId: null,
            historyJson: [...linkedHistory, { type: "approved", roleKey: "project_manager", index: 2, at: new Date().toISOString() }],
          },
        });
      }
    }
    else if (row.stage === "management") { const finances = await settlementRecipients("finance", row.createdById); if (!finances.length) return json({ error: "finance_users_not_found" }, 400); history.push({ type: "step_set", stage: "finance", assignedToUnit: "finance", at: new Date().toISOString() }); await prisma.$executeRawUnsafe("UPDATE tenkhah_requests SET finance_user_id=NULL,current_assignee_user_id=NULL,stage='finance',workflow_history=$1::jsonb,updated_at=CURRENT_TIMESTAMP WHERE id=$2", JSON.stringify(history), row.id); }
    else if (row.stage === "finance") {
      const cashPaymentAmount = amount(b.cashPaymentAmount);
      const creditPaymentAmount = amount(b.creditPaymentAmount);
      const hasCashPayment = cashPaymentAmount > 0n;
      const hasCreditPayment = creditPaymentAmount > 0n;

      // Either payment type can finalize the request independently. Credit
      // payment details are only required when a credit amount is entered.
      if (!hasCashPayment && !hasCreditPayment) return json({ error: "payment_amount_required" }, 400);
      if (hasCashPayment && !String(b.cashPaymentMethod || "").trim()) return json({ error: "cash_payment_method_required" }, 400);
      if (hasCreditPayment && !String(b.creditPaymentDescription || "").trim()) return json({ error: "credit_payment_description_required" }, 400);

      await prisma.$executeRawUnsafe("UPDATE tenkhah_requests SET charged_date=$1,charged_amount=$2::bigint,cash_payment_amount=$3::bigint,cash_payment_currency=$4,cash_payment_method=$5,credit_payment_amount=$6::bigint,credit_payment_currency=$7,credit_payment_description=$8,status='charged',stage='completed',current_assignee_user_id=NULL,workflow_history=$9::jsonb,updated_at=CURRENT_TIMESTAMP WHERE id=$10", String(b.chargedDate || ""), String(cashPaymentAmount + creditPaymentAmount), String(cashPaymentAmount), String(b.cashPaymentCurrency || row.currency || ""), String(b.cashPaymentMethod || ""), String(creditPaymentAmount), String(b.creditPaymentCurrency || row.currency || ""), String(b.creditPaymentDescription || "").trim(), JSON.stringify(history), row.id);
      if (row.paymentRequestId) await prisma.paymentRequest.update({
        where: { id: Number(row.paymentRequestId) },
        data: { status: "approved", currentAssigneeUserId: null, cashAmount: cashPaymentAmount, creditAmount: creditPaymentAmount },
      });
    }
    else return json({ error: "invalid_stage" }, 400);
    return json({ ok: true });
  } catch (e) { return json({ error: "internal_error", message: String(e?.message || e) }, 500); }
}

export const DELETE = notifyAfter("finance", handleDELETE);

async function handleDELETE(r) {
  try {
    await ensure();
    const uid = await userIdOf(r);
    if (!uid) return json({ error: "unauthorized" }, 401);

    const url = new URL(r.url);
    const id = Number(url.searchParams.get("id"));
    if (!Number.isFinite(id) || id <= 0) return json({ error: "invalid_id" }, 400);

    const row = (await requests("WHERE t.id=$1", [id]))[0];
    if (!row) return json({ error: "not_found" }, 404);
    const privileged = await canDeleteFinancialRecords(uid);
    if (!privileged && Number(row.createdById) !== Number(uid)) return json({ error: "forbidden" }, 403);
    const history = Array.isArray(row.workflowHistory) ? row.workflowHistory : [];
    const hasWorkflowAction = history.some((event) => String(event?.type || "") !== "created");
    if (!privileged && (row.status !== "pending" || hasWorkflowAction)) return json({ error: "delete_not_allowed" }, 409);

    await prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(
        "DELETE FROM tenkhah_settlement_entries WHERE settlement_id IN (SELECT id FROM tenkhah_settlements WHERE tenkhah_request_id=$1)",
        id
      );
      await tx.$executeRawUnsafe("DELETE FROM tenkhah_settlements WHERE tenkhah_request_id=$1", id);
      await tx.$executeRawUnsafe("DELETE FROM tenkhah_requests WHERE id=$1", id);
      if (row.paymentRequestId) {
        await tx.paymentRequest.deleteMany({ where: { id: Number(row.paymentRequestId) } });
      }
    });

    return json({ ok: true });
  } catch (e) {
    return json({ error: "internal_error", message: String(e?.message || e) }, 500);
  }
}

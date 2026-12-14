import { InboxContext, notifyAfter } from "../../../lib/notificationEvents";
import { getAuthenticatedUser } from "../../../lib/security";
import { supplyDelegatedUserId } from "../../../lib/supplyDelegation";
import { workflowColleagueIds, colleagueHandledWorkflow } from "../../../lib/workflowUnitVisibility";
import { canDeleteFinancialRecords } from "../../../lib/deleteAccess";
import { NextResponse } from "next/server";
import { prisma } from "../../../lib/prisma";
import { fallbackUnitsForRoleNames } from "../../../lib/orgStructureFallback";
import { requirePagePermission } from "../../../lib/pagePermissions";
import { isProjectControlUnit, workflowUnitValues } from "../../../lib/project-control-unit";

export const runtime = "nodejs";

const REQUEST_DOC_ID = "supply_request";
let requestTypesReady;
async function ensureRequestTypeTables() {
  if (!requestTypesReady) {
    requestTypesReady = (async () => {
      await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS supply_request_types (
        id SERIAL PRIMARY KEY, title TEXT NOT NULL UNIQUE,
        created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`);
      await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS supply_request_type_assignments (
        request_id INTEGER PRIMARY KEY REFERENCES "PaymentRequest"(id) ON DELETE CASCADE,
        type_id INTEGER REFERENCES supply_request_types(id) ON DELETE SET NULL,
        type_title TEXT NOT NULL
      )`);
    })().catch((error) => { requestTypesReady = null; throw error; });
  }
  return requestTypesReady;
}

async function findRequestType(rawId) {
  if (rawId === null || rawId === undefined || rawId === "") return null;
  const id = Number(rawId);
  if (!Number.isInteger(id) || id <= 0) return undefined;
  await ensureRequestTypeTables();
  const rows = await prisma.$queryRawUnsafe("SELECT id, title FROM supply_request_types WHERE id = $1", id);
  return rows[0];
}

async function requestTypesForRequests(ids) {
  if (!ids.length) return new Map();
  await ensureRequestTypeTables();
  const rows = await prisma.$queryRawUnsafe(`
    SELECT a.request_id AS "requestId", a.type_id AS "typeId",
           COALESCE(t.title, a.type_title) AS "typeTitle"
    FROM supply_request_type_assignments a
    LEFT JOIN supply_request_types t ON t.id = a.type_id
    WHERE a.request_id = ANY($1::int[])
  `, ids.map(Number));
  return new Map(rows.map((row) => [Number(row.requestId), row]));
}

async function saveRequestType(tx, requestId, requestType) {
  if (!requestType) {
    await tx.$executeRawUnsafe("DELETE FROM supply_request_type_assignments WHERE request_id = $1", requestId);
    return;
  }
  await tx.$executeRawUnsafe(`
    INSERT INTO supply_request_type_assignments (request_id, type_id, type_title)
    VALUES ($1, $2, $3)
    ON CONFLICT (request_id) DO UPDATE SET type_id = EXCLUDED.type_id, type_title = EXCLUDED.type_title
  `, requestId, requestType.id, requestType.title);
}

const SUPPLY_STEP = {
  REQUESTER: "requester",
  PROJECT_MANAGER: "project_manager",
  COMMERCIAL: "commercial",
};
const SUPPLY_UNIT_ALIASES = ["تامین", "تأمین", "واحد تامین", "واحد تأمین", "تامین و پشتیبانی", "بازرگانی"];

const json = (data, status = 200) =>
  NextResponse.json(data, {
    status,
    headers: { "Cache-Control": "no-store" },
  });

function mapDbError(error) {
  const code = String(error?.code || "");
  const message = String(error?.message || "").toLowerCase();
  if (code === "ECONNREFUSED" || message.includes("can't reach database") || message.includes("econnrefused")) {
    return { error: "database_unreachable", status: 503 };
  }
  if (message.includes("authentication failed")) return { error: "database_auth_failed", status: 503 };
  if (code === "P2003") return { error: "invalid_relation_reference", status: 400 };
  if (code === "P2021" || code === "P2022") return { error: "database_schema_not_ready", status: 503 };
  if (code === "P1001") return { error: "database_unreachable", status: 503 };
  if (code === "P1000") return { error: "database_auth_failed", status: 503 };
  return null;
}

function internalErrorPayload(error) {
  const code = String(error?.code || "").trim();
  const name = String(error?.name || "").trim();
  const message = String(error?.message || "").split("\n").map((line) => line.trim()).filter(Boolean).slice(-1)[0] || "";
  return {
    error: "internal_error",
    ...(code ? { code } : {}),
    ...(name ? { name } : {}),
    ...(message ? { message: message.slice(0, 220) } : {}),
  };
}

async function readJson(req) {
  try {
    return await req.json();
  } catch {
    return {};
  }
}

function readCookieValue(cookie, name) {
  const safe = String(name || "").replace(/[-/\\^$*+?.()|[\]{}]/g, "\\$&");
  const re = new RegExp(`(?:^|;\\s*)${safe}=([^;]+)`);
  const m = String(cookie || "").match(re);
  return m ? decodeURIComponent(m[1]) : null;
}

async function getUserId(req) {
  const cookie = req.headers.get("cookie") || "";
  const sessionId = readCookieValue(cookie, "ipm_session");
  if (sessionId) {
    try {
      const session = await prisma.session.findUnique({
        where: { id: sessionId },
        include: { user: true },
      });
      if (session?.user?.id && (!session.expiresAt || new Date(session.expiresAt).getTime() >= Date.now())) {
        return Number(session.user.id);
      }
    } catch {}

    try {
      const session = await prisma.session.findUnique({
        where: { token: sessionId },
      });
      if (session?.userId && (!session.expiresAt || new Date(session.expiresAt).getTime() >= Date.now())) {
        return Number(session.userId);
      }
    } catch {}

    try {
      const session = await prisma.session.findFirst({
        where: { OR: [{ id: sessionId }, { token: sessionId }] },
      });
      if (session?.userId && (!session.expiresAt || new Date(session.expiresAt).getTime() >= Date.now())) {
        return Number(session.userId);
      }
    } catch {}
  }

  const fromHeader = req.headers.get("x-user-id");
  const fromCookie = readCookieValue(cookie, "user_id");
  const direct = fromHeader || fromCookie;
  if (direct && /^\d+$/.test(String(direct))) {
    const directId = Number(direct);
    try {
      const user = await prisma.user.findUnique({ where: { id: directId }, select: { id: true } });
      if (user?.id) return directId;
    } catch {}
  }

  if (process.env.NODE_ENV !== "production") return 1;
  return null;
}

function normalizeDigits(value = "") {
  return String(value ?? "")
    .replace(/[۰-۹]/g, (d) => "۰۱۲۳۴۵۶۷۸۹".indexOf(d))
    .replace(/[٠-٩]/g, (d) => "٠١٢٣٤٥٦٧٨٩".indexOf(d));
}

function cleanText(value, max = 255) {
  return String(value ?? "").trim().slice(0, max);
}

function toPositiveInt(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : null;
}

function toBigIntAmount(value) {
  const raw = normalizeDigits(value).replace(/[^\d]/g, "");
  if (!raw) return 0n;
  try {
    return BigInt(raw);
  } catch {
    return 0n;
  }
}

function bigintToJson(value) {
  if (typeof value !== "bigint") return value;
  const n = Number(value);
  return Number.isSafeInteger(n) ? n : value.toString();
}

function getJalaliYY(value) {
  const fromBody = normalizeDigits(String(value || "")).match(/^(\d{4})/)?.[1];
  if (fromBody) return fromBody.slice(-2);

  try {
    const year = new Intl.DateTimeFormat("fa-IR-u-ca-persian", { year: "numeric" }).format(new Date());
    return normalizeDigits(year).slice(-2);
  } catch {
    return "00";
  }
}

function normalizeProjectCode(value = "") {
  const raw = normalizeDigits(value).trim();
  if (/^\d{3}$/.test(raw)) return raw;
  return raw.match(/^(\d{3})/)?.[1] || "";
}

function canEditAllSupplyRequests(user) {
  return ["ali", "marandi"].includes(String(user?.username || "").trim().toLowerCase());
}

function isMainAdmin(user) {
  const username = String(user?.username || "").trim().toLowerCase();
  const email = String(user?.email || "").trim().toLowerCase();
  return username === "marandi" || email === "marandi@ipecgroup.net";
}

function formatRegistrationDateTime(date = new Date()) {
  const dateJalali = new Intl.DateTimeFormat("fa-IR-u-ca-persian", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
  const time = new Intl.DateTimeFormat("fa-IR", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(date);
  return { dateJalali: normalizeDigits(dateJalali).replace(/\//g, "/"), time: normalizeDigits(time) };
}

function clientDateTimeInfo(value) {
  const dateJalali = cleanText(value?.dateJalali ?? value?.date ?? "", 20).replaceAll("-", "/");
  const time = cleanText(value?.time ?? "", 10);
  const timezone = cleanText(value?.timezone ?? "", 80);
  if (!dateJalali && !time) return null;
  return {
    ...(dateJalali ? { dateJalali: normalizeDigits(dateJalali) } : {}),
    ...(time ? { time: normalizeDigits(time) } : {}),
    ...(timezone ? { timezone } : {}),
  };
}

function createdHistory(row) {
  const history = Array.isArray(row?.historyJson) ? row.historyJson : [];
  return history.find((entry) => entry?.type === "created") || {};
}

function getCurrentStep(historyJson) {
  const history = Array.isArray(historyJson) ? historyJson : [];
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const entry = history[i];
    if (entry?.type === "step_set" && entry.roleKey) return entry;
    if (entry?.type === "step_clear") return null;
  }
  return null;
}

function latestWorkflowAction(historyJson) {
  const history = Array.isArray(historyJson) ? historyJson : [];
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const entry = history[i];
    if (["approved", "returned", "rejected"].includes(entry?.type)) return entry;
  }
  return null;
}

function workflowStatusOf(row) {
  const step = getCurrentStep(row?.historyJson);
  if (step?.roleKey === SUPPLY_STEP.PROJECT_MANAGER) return "final_approval";
  if (step?.roleKey === SUPPLY_STEP.COMMERCIAL) return "in_progress";
  if (step?.roleKey === SUPPLY_STEP.REQUESTER) return "in_progress";
  if (row?.status === "approved") return "done";
  if (row?.status === "rejected") return "canceled";
  if (row?.status === "returned") return "in_progress";
  return "pending";
}

function ccUserIdsOf(row) {
  const history = Array.isArray(row?.historyJson) ? row.historyJson : [];
  const ids = new Set();
  history.forEach((entry) => {
    if (!["cc_added", "project_control_watchers"].includes(entry?.type)) return;
    normalizeIdList(entry.userIds).forEach((id) => ids.add(String(id)));
  });
  return Array.from(ids);
}

function hasBeenAssignedToUser(row, userId) {
  const targetUserId = Number(userId);
  if (!targetUserId) return false;
  const history = Array.isArray(row?.historyJson) ? row.historyJson : [];
  return history.some((entry) => {
    if (!entry || typeof entry !== "object") return false;
    if (["assignedToUserId", "byUserId", "userId", "actorUserId", "createdById"].some((key) => Number(entry[key]) === targetUserId)) return true;
    return normalizeIdList(entry.userIds).includes(String(targetUserId));
  });
}

// Being named in an assignment record only means a request passed through a
// user's queue; it does not establish that they actually handled it.  Keep
// the request detail visible to people who performed a workflow action.
function hasPerformedWorkflowAction(row, userId) {
  const targetUserId = Number(userId);
  if (!targetUserId) return false;
  return (Array.isArray(row?.historyJson) ? row.historyJson : []).some((entry) =>
    ["approved", "returned", "rejected"].includes(entry?.type) &&
    Number(entry?.byUserId) === targetUserId
  );
}

async function supplyActionRequestIdsForUser(userIds, requestIds) {
  const ids = Array.from(new Set((requestIds || []).map(Number).filter((id) => id > 0)));
  if (!ids.length) return new Set();
  try {
    const rows = await prisma.$queryRawUnsafe(
      `SELECT DISTINCT "request_id" FROM "supply_action_entries" WHERE "created_by" = ANY($1::int[]) AND "request_id" = ANY($2::int[])`,
      Array.from(userIds),
      ids
    );
    return new Set((rows || []).map((row) => Number(row.request_id)).filter(Boolean));
  } catch {
    return new Set();
  }
}

function latestWorkflowMeta(row) {
  const history = Array.isArray(row?.historyJson) ? row.historyJson : [];
  const meta = {};
  history.forEach((entry) => {
    if (entry?.type !== "workflow_meta") return;
    if (entry.finalAmount !== undefined) meta.finalAmount = entry.finalAmount;
    if (entry.actionText !== undefined) meta.actionText = entry.actionText;
    if (entry.deadlineDate !== undefined) meta.deadlineDate = entry.deadlineDate;
  });
  return meta;
}

function normalizeIdList(value) {
  if (!Array.isArray(value)) return [];
  return value.map((item) => String(item ?? "").trim()).filter(Boolean);
}

function normalizeFaText(value = "") {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/ي/g, "ی")
    .replace(/ك/g, "ک")
    .replace(/\s+/g, " ");
}

function inferredUnitNamesFromRoles(roleNames = []) {
  const units = new Set();
  for (const raw of Array.isArray(roleNames) ? roleNames : []) {
    const role = normalizeFaText(raw);
    if (!role) continue;

    if (
      role === "admin" ||
      role.includes("مدیریت ارشد") ||
      role.includes("رئیس هیات مدیره") ||
      role.includes("رییس هیات مدیره") ||
      role.includes("هیات مدیره") ||
      role.includes("مدیرعامل") ||
      role.includes("مدیر عامل")
    ) {
      units.add("مدیریت");
    }

    if (
      role.includes("مسئول اداری") ||
      role.includes("مسوول اداری") ||
      role.includes("اداری") ||
      role.includes("منابع انسانی") ||
      role.includes("hr")
    ) {
      units.add("منابع انسانی و اداری");
    }

    if (
      role.includes("برنامه ریزی") ||
      role.includes("برنامه‌ریزی") ||
      role.includes("کنترل پروژه") ||
      role.includes("مدیر برنامه")
    ) {
      units.add("برنامه ریزی و کنترل پروژه");
    }

    if (role.includes("مالی") || role.includes("حسابدار") || role.includes("حسابداری")) {
      units.add("مالی");
    }

    if (role.includes("تامین") || role.includes("تأمین") || role.includes("بازرگانی")) {
      units.add("تامین");
    }
  }
  return Array.from(units);
}

async function creatorContext(userId) {
  const user = await prisma.user.findUnique({
    where: { id: Number(userId) },
    select: { id: true, name: true, username: true, email: true, department: true },
  });
  let userUnits = [];
  let userRoles = [];
  try {
    [userUnits, userRoles] = await Promise.all([
      prisma.userUnit.findMany({
        where: { userId: Number(userId) },
        include: { unit: true },
        orderBy: { unitId: "asc" },
      }),
      prisma.userRoleMap.findMany({
        where: { userId: Number(userId) },
        include: { role: true },
        orderBy: { roleId: "asc" },
      }),
    ]);
  } catch (err) {
    console.warn("supply_requests_creator_context_assignment_warn", err?.message || err);
  }
  if (user?.role && user.role !== "user") {
    const exists = userRoles.some((row) => String(row?.role?.name || "") === String(user.role));
    if (!exists) userRoles.push({ roleId: null, role: { name: user.role } });
  }
  const roleIds = userRoles.map((row) => Number(row.roleId)).filter(Boolean);
  const roleNamesRaw = Array.from(new Set(userRoles.map((row) => row.role?.name).filter(Boolean)));
  let unitRoleRows = [];
  if (roleIds.length) {
    try {
      unitRoleRows = await prisma.unitRoleMap.findMany({
          where: { roleId: { in: roleIds } },
          include: { unit: true, role: true },
          orderBy: [{ unitId: "asc" }, { roleId: "asc" }],
        });
    } catch (err) {
      console.warn("supply_requests_creator_context_unit_role_warn", err?.message || err);
    }
  }
  if (roleNamesRaw.length) {
    try {
      const byNameRows = await prisma.unitRoleMap.findMany({
        where: { role: { name: { in: roleNamesRaw } } },
        include: { unit: true, role: true },
        orderBy: [{ unitId: "asc" }, { roleId: "asc" }],
      });
      const seen = new Set(unitRoleRows.map((row) => `${row.unitId}:${row.roleId}`));
      byNameRows.forEach((row) => {
        const key = `${row.unitId}:${row.roleId}`;
        if (!seen.has(key)) unitRoleRows.push(row);
      });
    } catch (err) {
      console.warn("supply_requests_creator_context_unit_role_name_warn", err?.message || err);
    }
  }
  const unitNames = Array.from(
    new Set([
      ...userUnits.map((row) => row.unit?.name).filter(Boolean),
      ...unitRoleRows.map((row) => row.unit?.name).filter(Boolean),
      ...fallbackUnitsForRoleNames(roleNamesRaw),
      ...inferredUnitNamesFromRoles(roleNamesRaw),
    ])
  );
  const roleNames = roleNamesRaw;
  const userName = user?.name || user?.username || user?.email || `کاربر #${userId}`;
  const unitName = unitNames.join("، ") || "نامشخص";
  const roleName = roleNames.join("، ") || "نامشخص";
  const isProjectControlMember = [...userUnits, ...unitRoleRows].some((row) => isProjectControlUnit(row.unit));
  const workflowUnitNames = [...userUnits, ...unitRoleRows].flatMap((row) => workflowUnitValues(row.unit));
  return { user, userName, unitName, roleName, unitNames, workflowUnitNames, roleNames, isProjectControlMember };
}

async function userRoleAndUnitContext(userId) {
  const base = await creatorContext(userId);
  return {
    ...base,
    unitNames: Array.isArray(base.unitNames) ? base.unitNames : [],
    roleNames: Array.isArray(base.roleNames) ? base.roleNames : [],
  };
}

function includesAny(values, patterns) {
  const text = (Array.isArray(values) ? values : []).map((value) => normalizeFaText(value)).join(" ");
  return patterns.some((pattern) => text.includes(normalizeFaText(pattern)));
}

function isProjectControlContext(ctx) {
  if (ctx?.isProjectControlMember) return true;
  return includesAny([...(ctx?.workflowUnitNames || ctx?.unitNames || []), ...(ctx?.roleNames || [])], ["برنامه ریزی", "برنامه‌ریزی", "کنترل پروژه"]);
}

function isProjectManagementContext(ctx) {
  return includesAny([...(ctx?.unitNames || []), ...(ctx?.workflowUnitNames || []), ...(ctx?.roleNames || [])], ["مدیریت پروژه", "project management"]);
}

function isProjectManagerContext(ctx) {
  return includesAny(ctx?.roleNames || [], ["مدیر پروژه", "مدیریت پروژه", "project manager"]);
}

function isCommercialContext(ctx) {
  return includesAny([...(ctx?.unitNames || []), ...(ctx?.roleNames || [])], SUPPLY_UNIT_ALIASES);
}

function isManagementContext(ctx) {
  return includesAny([...(ctx?.unitNames || []), ...(ctx?.roleNames || [])], ["مدیریت", "مدیرعامل", "هیئت مدیره"]);
}

async function findWorkflowUsers(kind, excludeUserId = null) {
  let users = [];
  try {
    users = await prisma.user.findMany({
      include: {
        units: { include: { unit: true } },
        roles: { include: { role: true } },
      },
      orderBy: { id: "asc" },
      take: 500,
    });
  } catch (err) {
    console.warn("supply_requests_find_workflow_users_include_warn", err?.message || err);
    users = await prisma.user.findMany({
      orderBy: { id: "asc" },
      take: 500,
    });
  }

  const unitRoleRows = prisma.unitRoleMap
    ? await prisma.unitRoleMap.findMany({
        include: { unit: true, role: true },
        orderBy: [{ unitId: "asc" }, { roleId: "asc" }],
      }).catch(() => [])
    : [];
  const unitNamesByRoleId = new Map();
  unitRoleRows.forEach((row) => {
    const roleId = Number(row.roleId);
    if (!roleId || !row.unit) return;
    const list = unitNamesByRoleId.get(roleId) || [];
    list.push(row.unit);
    unitNamesByRoleId.set(roleId, list);
  });
  const candidates = users
    .map((user) => {
      const roleIds = Array.isArray(user.roles) ? user.roles.map((row) => Number(row.roleId)).filter(Boolean) : [];
      const roleNames = [
        ...(Array.isArray(user.roles) ? user.roles.map((row) => row.role?.name).filter(Boolean) : []),
        user.role && user.role !== "user" ? user.role : "",
      ].filter(Boolean);
      const units = [
        ...(Array.isArray(user.units) ? user.units.map((row) => row.unit).filter(Boolean) : []),
        ...roleIds.flatMap((roleId) => unitNamesByRoleId.get(roleId) || []),
      ];
      const unitNames = [
        ...units.flatMap(workflowUnitValues),
        ...fallbackUnitsForRoleNames(roleNames),
        ...inferredUnitNamesFromRoles(roleNames),
      ];
      return { user, roleNames, unitNames, isProjectControlMember: units.some(isProjectControlUnit) };
    })
    .filter((ctx) => {
      if (kind === SUPPLY_STEP.PROJECT_MANAGER) return isProjectManagerContext(ctx);
      if (kind === SUPPLY_STEP.COMMERCIAL) return isCommercialContext(ctx);
      if (kind === "project_control_watchers") return isProjectControlContext(ctx);
      if (kind === "management") return isManagementContext(ctx);
      return false;
    });

  return candidates
    .filter((ctx) => !excludeUserId || Number(ctx.user.id) !== Number(excludeUserId))
    .map((ctx) => ctx.user);
}

function isGeneralProject(project) {
  return normalizeDigits(project?.code).trim() === "100" && normalizeFaText(project?.name).includes("عمومی");
}

async function findInitialWorkflowUsers(kind, project, excludeUserId = null) {
  const workflowUsers = await findWorkflowUsers(kind, excludeUserId);
  if (!isGeneralProject(project)) return workflowUsers;
  const managementUsers = await findWorkflowUsers("management", excludeUserId);
  return [...workflowUsers, ...managementUsers].filter(
    (user, index, users) => users.findIndex((candidate) => Number(candidate.id) === Number(user.id)) === index
  );
}

function serializeWorkflowUsers(users = []) {
  return (Array.isArray(users) ? users : []).map((user) => ({
    id: user.id,
    name: user.name || user.username || user.email || `کاربر #${user.id}`,
    username: user.username || null,
    email: user.email || null,
    department: user.department || null,
  }));
}

async function requireWorkflowAssignee(kind, selectedUserId, excludeUserId, errorCode) {
  // A requester who has the required assignment may also be selected for the
  // next step, including their own request.
  const users = await findWorkflowUsers(kind);
  if (!users.length) return { error: errorCode };
  const selected = selectedUserId ? users.find((user) => Number(user.id) === Number(selectedUserId)) : null;
  if (!selected) return { error: selectedUserId ? "target_assignee_invalid" : "target_assignee_required" };
  return { user: selected, users };
}

function nextRoleKeyForCreatorContext(ctx) {
  // Every new supply request starts with final review by project management.
  return SUPPLY_STEP.PROJECT_MANAGER;
}

async function nextApproveRoleKeyForRow(row, step) {
  if (!step) return null;
  if (step.roleKey === SUPPLY_STEP.REQUESTER) {
    const creatorCtx = await userRoleAndUnitContext(row.createdById);
    return nextRoleKeyForCreatorContext(creatorCtx);
  }
  if (step.roleKey === SUPPLY_STEP.PROJECT_MANAGER) return SUPPLY_STEP.COMMERCIAL;
  return null;
}

function canActOnSupplyStep({ row, userId }) {
  const step = getCurrentStep(row?.historyJson);
  if (!step) return false;
  const isCreator = Number(row.createdById) === Number(userId);
  if (step.roleKey === SUPPLY_STEP.REQUESTER) {
    const latestAction = latestWorkflowAction(row?.historyJson);
    if (isCreator) return Number(row.currentAssigneeUserId) === Number(userId) && latestAction?.type === "returned";
    return Number(row.currentAssigneeUserId) === Number(userId);
  }
  if (Number(row.currentAssigneeUserId) === Number(userId)) return true;
  return false;
}

function serializeItem(row) {
  if (!row) return null;
  const created = createdHistory(row);
  const step = getCurrentStep(row.historyJson);
  const canAct = row.canAct === true;
  return {
    id: row.id,
    serial: row.serial,
    dateJalali: row.dateJalali,
    dateFa: row.dateJalali,
    projectId: row.projectId,
    projectCode: row.project?.code || null,
    projectName: row.project?.name || null,
    budgetCode: row.budgetCode,
    requestTypeId: row.requestType?.typeId ?? null,
    requestTypeTitle: row.requestType?.typeTitle || null,
    title: row.title,
    description: row.description,
    needDateJalali: row.docDateJalali,
    amount: bigintToJson(row.amount),
    currencyTypeId: row.currencyTypeId,
    currencyName: row.currencyType?.title || "ریال",
    attachments: row.attachments,
    relatedLetterIds: normalizeIdList(created.relatedLetterIds),
    status: row.status,
    workflowStatus: workflowStatusOf(row),
    historyJson: row.historyJson,
    currentStepRoleKey: step?.roleKey || null,
    currentStepIndex: typeof step?.index === "number" ? step.index : null,
    currentAssigneeUserId: row.currentAssigneeUserId,
    currentAssigneeName: row.currentAssigneeUser?.name || row.currentAssigneeUser?.username || row.currentAssigneeUser?.email || null,
    ccUserIds: ccUserIdsOf(row),
    workflowMeta: latestWorkflowMeta(row),
    canAct,
    canEditPlanning: row.canEditPlanning === true,
    canEditAll: row.canEditAll === true,
    delegatedCreator: row.delegatedCreator === true,
    delegatedAssignee: row.delegatedAssignee === true,
    canDelete: row.canDelete === true,
    createdById: row.createdById,
    createdByName: row.createdBy?.name || row.createdBy?.username || row.createdBy?.email || null,
    registrationInfo: created.registrationInfo || null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

async function resolveProject(projectId) {
  if (!projectId) return null;
  return prisma.project.findFirst({
    where: { id: projectId, isActive: true },
    select: { id: true, code: true, name: true },
  });
}

function serialForProject(serial, projectCode) {
  const parts = normalizeDigits(serial).match(/^(\d{2})\/\d+\/(\d{3,})$/);
  const code = normalizeDigits(projectCode).replace(/[^\d]/g, "");
  return parts && code ? `${parts[1]}/${code}/${parts[2]}` : null;
}

function historyWithSerial(historyJson, serial) {
  return (Array.isArray(historyJson) ? historyJson : []).map((entry) =>
    entry?.type === "created" && entry.registrationInfo
      ? { ...entry, registrationInfo: { ...entry.registrationInfo, serial } }
      : entry
  );
}

async function makeSerial({ dateJalali, projectCode }, db = prisma) {
  const yy = getJalaliYY(dateJalali);
  const normalizedProjectCode = normalizeDigits(String(projectCode || "").trim()).replace(/[^\d]/g, "");
  const prefix = normalizedProjectCode ? `${yy}/${normalizedProjectCode}` : yy;
  const rows = await db.paymentRequest.findMany({
    where: {
      docId: REQUEST_DOC_ID,
      // The sequence is shared by every project within the same Jalali year.
      serial: { startsWith: `${yy}/` },
    },
    select: { serial: true },
  });

  let maxSeq = 0;
  const escapedYear = yy.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`^${escapedYear}/[^/]+/(\\d{3,})$`);
  for (const row of rows) {
    const m = String(row?.serial || "").match(re);
    if (m) maxSeq = Math.max(maxSeq, Number(m[1]) || 0);
  }

  return `${prefix}/${String(maxSeq + 1).padStart(3, "0")}`;
}

async function userContext(userId) {
  const user = await prisma.user.findUnique({ where: { id: Number(userId) } });
  return { user, mainAdmin: isMainAdmin(user) };
}

export async function GET(req, ctx) {
  const viewer = ctx instanceof InboxContext ? ctx.user : null;
  const url = new URL(req.url);
  const dashboardView = url.searchParams.get("dashboard") === "1";
  const denied = viewer ? null : dashboardView
    ? await requirePagePermission(req, "درخواست تأمین", "داشبورد مدیریت تأمین")
    : await requirePagePermission(req, "درخواست تأمین", "نمایش منو");
  if (denied) return denied;
  const allRequestsView = url.searchParams.get("allRequests") === "1";
  if (allRequestsView) {
    const financialDenied = await requirePagePermission(req, "پیش‌بینی جریان نقدی", "داشبورد مدیریت مالی");
    if (financialDenied) return financialDenied;
  }
  try {
    const userId = viewer?.id ?? await getUserId(req);
    if (!userId) return json({ error: "unauthorized" }, 401);

    const authenticatedUser = viewer ?? await getAuthenticatedUser(req);
    const delegatedUserId = authenticatedUser && Number(authenticatedUser.id) === Number(userId) ? await supplyDelegatedUserId(prisma, authenticatedUser) : null;

    if (url.searchParams.get("nextRecipientsForCreate") === "1") {
      const creatorCtx = await userRoleAndUnitContext(userId);
      const targetRoleKey = nextRoleKeyForCreatorContext(creatorCtx);
      if (!targetRoleKey) return json({ targetRoleKey: null, users: [] });
      const project = await resolveProject(toPositiveInt(url.searchParams.get("projectId")));
      const users = await findInitialWorkflowUsers(targetRoleKey, project);
      return json({ targetRoleKey, users: serializeWorkflowUsers(users) });
    }

    const nextRecipientsForItem = toPositiveInt(url.searchParams.get("nextRecipientsForItem"));
    if (nextRecipientsForItem) {
      const row = await prisma.paymentRequest.findFirst({
        where: { id: nextRecipientsForItem, docId: REQUEST_DOC_ID },
      });
      if (!row) return json({ error: "not_found" }, 404);
      const { mainAdmin } = await userContext(userId);
      const userCtx = await userRoleAndUnitContext(userId);
      if (!canActOnSupplyStep({ row, userId, userCtx, mainAdmin }) && !(delegatedUserId && canActOnSupplyStep({ row, userId: delegatedUserId }))) return json({ error: "forbidden" }, 403);
      const step = getCurrentStep(row.historyJson);
      const targetRoleKey = await nextApproveRoleKeyForRow(row, step);
      if (!targetRoleKey) return json({ targetRoleKey: null, users: [] });
      const users = await findWorkflowUsers(targetRoleKey);
      return json({ targetRoleKey, users: serializeWorkflowUsers(users) });
    }

    if (url.searchParams.get("users") === "1") {
      const users = await prisma.user.findMany({
        select: { id: true, name: true, username: true, email: true, department: true },
        orderBy: { id: "asc" },
        take: 1000,
      });
      return json({ users });
    }

    const { mainAdmin, user } = await userContext(userId);
    const canEditAll = canEditAllSupplyRequests(user);
    const ownerOnly = url.searchParams.get("owner") === "me";
    const search = cleanText(url.searchParams.get("search") || "", 120);
    const requestedPage = Number(url.searchParams.get("page") || 1);
    const requestedPageSize = Number(url.searchParams.get("pageSize") || (ownerOnly ? 50 : 500));
    const page = Number.isFinite(requestedPage) && requestedPage > 0 ? Math.trunc(requestedPage) : 1;
    // Keep the picker responsive even after the request archive becomes large.
    const pageSize = Math.min(dashboardView ? 5000 : ownerOnly ? 100 : 500, Math.max(10, Number.isFinite(requestedPageSize) ? Math.trunc(requestedPageSize) : (ownerOnly ? 50 : 500)));
    const where = {
      docId: REQUEST_DOC_ID,
      ...(viewer ? { currentAssigneeUserId: { in: [userId, delegatedUserId].filter(Boolean) } } : {}),
      ...(ownerOnly ? { createdById: Number(userId) } : {}),
      ...(search ? {
        OR: [
          { serial: { contains: search } },
          { title: { contains: search } },
          { description: { contains: search } },
        ],
      } : {}),
    };

    const [rows, total] = await Promise.all([
      prisma.paymentRequest.findMany({
        where,
        include: {
          createdBy: { select: { name: true, username: true, email: true } },
          currentAssigneeUser: { select: { name: true, username: true, email: true } },
          currencyType: { select: { id: true, title: true } },
        },
        orderBy: { id: "desc" },
        ...(viewer ? {} : { skip: (page - 1) * pageSize, take: pageSize }),
      }),
      prisma.paymentRequest.count({ where }),
    ]);

    const projectIds = Array.from(new Set(rows.map((row) => row.projectId).filter(Boolean)));
    const projects = projectIds.length
      ? await prisma.project.findMany({
          where: { id: { in: projectIds } },
          select: { id: true, code: true, name: true },
        })
      : [];
    const projectById = new Map(projects.map((project) => [Number(project.id), project]));
    const requestTypesById = await requestTypesForRequests(rows.map((row) => row.id));

    // Dashboard data is read-only. It intentionally uses the same supply-page
    // permission as the registry, while bypassing cartable filtering so the
    // management view can calculate complete operational statistics.
    if (dashboardView) {
      const supplyUsers = await findWorkflowUsers(SUPPLY_STEP.COMMERCIAL);
      const actionRows = await prisma.$queryRawUnsafe(
        `SELECT "request_id" AS "requestId", "created_by" AS "byUserId", "created_at" AS "createdAt", "status"
         FROM "supply_action_entries"
         WHERE "request_id" = ANY($1::int[])
         ORDER BY "created_at" ASC`,
        rows.map((row) => Number(row.id)).filter(Boolean),
      ).catch(() => []);
      const actionsByRequestId = new Map();
      (actionRows || []).forEach((action) => {
        const requestId = Number(action.requestId);
        if (!actionsByRequestId.has(requestId)) actionsByRequestId.set(requestId, []);
        actionsByRequestId.get(requestId).push(action);
      });
      return json({
        items: rows.map((row) => ({
          ...serializeItem({ ...row, requestType: requestTypesById.get(Number(row.id)), project: projectById.get(Number(row.projectId)) || null, canAct: false, canDelete: false }),
          supplyActions: actionsByRequestId.get(Number(row.id)) || [],
        })),
        supplyUsers: serializeWorkflowUsers(supplyUsers),
      });
    }

    const userCtx = await userRoleAndUnitContext(userId);
    const isPlanningMember = isProjectControlContext(userCtx);
    const isProjectManagementMember = isProjectManagementContext(userCtx);
    const cartableOnly = url.searchParams.get("cartable") === "1";
    const workflowView = url.searchParams.get("workflowView") === "1";
    const colleagueIds = await workflowColleagueIds(prisma, userId);
    colleagueIds.add(Number(userId));
    if (delegatedUserId) colleagueIds.add(delegatedUserId);
    const actionParticipantRequestIds = cartableOnly
      ? new Set()
      : await supplyActionRequestIdsForUser(colleagueIds, rows.map((row) => row.id));
    const canDelete = await canDeleteFinancialRecords(userId);
    const visibleRows = rows.filter((row) => {
      if (allRequestsView) return true;
      const delegatedAssignee = !!delegatedUserId && Number(row.currentAssigneeUserId) === delegatedUserId;
      const canAct = canActOnSupplyStep({ row, userId, userCtx, mainAdmin }) || (delegatedAssignee && canActOnSupplyStep({ row, userId: delegatedUserId }));
      const currentStep = getCurrentStep(row.historyJson);
      const isCompletedCommercialOwner =
        !currentStep &&
        Number(row.currentAssigneeUserId) === Number(userId) &&
        ["approved", "rejected"].includes(row.status);
      if (cartableOnly) return canAct && (Number(row.currentAssigneeUserId) === Number(userId) || delegatedAssignee);
      return (
        (!workflowView && (canEditAll || canDelete)) || Number(row.createdById) === Number(userId) ||
        (delegatedUserId && (Number(row.createdById) === delegatedUserId || Number(row.currentAssigneeUserId) === delegatedUserId || hasBeenAssignedToUser(row, delegatedUserId))) ||
        (!workflowView && (isPlanningMember || isProjectManagementMember)) ||
        hasPerformedWorkflowAction(row, userId) || colleagueHandledWorkflow(row.historyJson, colleagueIds) ||
        actionParticipantRequestIds.has(Number(row.id)) ||
        isCompletedCommercialOwner ||
        (canAct && (Number(row.currentAssigneeUserId) === Number(userId) || delegatedAssignee))
      );
    });
    const finalRows = cartableOnly
      ? visibleRows.filter((row) => {
          const step = getCurrentStep(row.historyJson);
          return !!step && step.roleKey !== SUPPLY_STEP.COMMERCIAL && (canActOnSupplyStep({ row, userId, userCtx, mainAdmin }) || (delegatedUserId && canActOnSupplyStep({ row, userId: delegatedUserId })));
        })
      : visibleRows;
    return json({
      items: finalRows.map((row) => serializeItem({
        ...row,
        requestType: requestTypesById.get(Number(row.id)),
        project: projectById.get(Number(row.projectId)) || null,
        canAct: canActOnSupplyStep({ row, userId, userCtx, mainAdmin }) || !!(delegatedUserId && canActOnSupplyStep({ row, userId: delegatedUserId })),
        delegatedCreator: !!delegatedUserId && Number(row.createdById) === delegatedUserId,
        delegatedAssignee: !!delegatedUserId && Number(row.currentAssigneeUserId) === delegatedUserId,
        canEditAll,
        canEditPlanning: isPlanningMember && !!getCurrentStep(row.historyJson) && row.status !== "rejected",
        canDelete: canDelete || Number(row.createdById) === Number(userId),
      })),
      canEditAll,
      hasSupplyDelegation: !!delegatedUserId,
      pagination: { page, pageSize, total, hasMore: page * pageSize < total },
    });
  } catch (e) {
    console.error("supply_requests_get_error", e);
    const mapped = mapDbError(e);
    if (mapped) return json({ error: mapped.error }, mapped.status);
    return json(internalErrorPayload(e), 500);
  }
}

export const POST = notifyAfter("supply", handlePOST);

async function handlePOST(req) {
  const denied = await requirePagePermission(req, "درخواست تأمین", "افزودن");
  if (denied) return denied;
  try {
    const userId = await getUserId(req);
    if (!userId) return json({ error: "unauthorized" }, 401);

    const body = await readJson(req);
    const workflowAction = cleanText(body.workflowAction ?? body.action, 40);
    if (workflowAction) {
      const id = toPositiveInt(body.id);
      const note = cleanText(body.note, 2000);
      const nextBudgetCode = cleanText(body.budgetCode ?? body.budget_code, 80);
      const finalAmount = body.finalAmount !== undefined || body.final_amount !== undefined ? toBigIntAmount(body.finalAmount ?? body.final_amount) : null;
      const actionText = cleanText(body.actionText ?? body.action_text, 500);
      const deadlineDate = cleanText(body.deadlineDate ?? body.deadline_date, 20).replaceAll("-", "/");
      const ccUserIds = normalizeIdList(body.ccUserIds ?? body.cc_user_ids).map(Number).filter((n) => Number.isFinite(n) && n > 0);
      const targetAssigneeUserId = toPositiveInt(body.targetAssigneeUserId ?? body.target_assignee_user_id ?? body.assigneeUserId ?? body.assignee_user_id);
      if (!id) return json({ error: "invalid_id" }, 400);
      if (!["approve", "return", "reject"].includes(workflowAction)) return json({ error: "invalid_action" }, 400);
      if (["return", "reject"].includes(workflowAction) && !note) return json({ error: "note_required" }, 400);

      const row = await prisma.paymentRequest.findFirst({
        where: { id, docId: REQUEST_DOC_ID },
        include: {
          createdBy: { select: { name: true, username: true, email: true } },
          currentAssigneeUser: { select: { name: true, username: true, email: true } },
          currencyType: { select: { id: true, title: true } },
        },
      });
      if (!row) return json({ error: "not_found" }, 404);

      const { mainAdmin } = await userContext(userId);
      const userCtx = await userRoleAndUnitContext(userId);
      const authenticatedUser = await getAuthenticatedUser(req);
      const delegatedUserId = authenticatedUser && Number(authenticatedUser.id) === Number(userId) ? await supplyDelegatedUserId(prisma, authenticatedUser) : null;
      if (!canActOnSupplyStep({ row, userId, userCtx, mainAdmin }) && !(delegatedUserId && canActOnSupplyStep({ row, userId: delegatedUserId }))) return json({ error: "forbidden" }, 403);

      const history = Array.isArray(row.historyJson) ? row.historyJson : [];
      const step = getCurrentStep(history);
      if (!step) return json({ error: "no_active_step" }, 400);
      if (step.roleKey === SUPPLY_STEP.REQUESTER && latestWorkflowAction(history)?.type !== "returned") {
        return json({ error: "forbidden" }, 403);
      }

      const nowIso = new Date().toISOString();
      const actorName = userCtx.user?.name || userCtx.user?.username || userCtx.user?.email || `کاربر #${userId}`;
      const actionClientInfo = clientDateTimeInfo(body.clientRegistrationInfo);
      const currentIndex = typeof step.index === "number" ? step.index : 0;
      const scalarUpdates = {};
      if (nextBudgetCode) return json({ error: "forbidden" }, 403);
      if (step.roleKey === SUPPLY_STEP.PROJECT_MANAGER && finalAmount !== null && finalAmount > 0n) scalarUpdates.amount = finalAmount;
      if (step.roleKey === SUPPLY_STEP.PROJECT_MANAGER && (actionText || deadlineDate || finalAmount !== null)) {
        history.push({
          byUserId: Number(userId),
          type: "workflow_meta",
          at: nowIso,
          roleKey: step.roleKey,
          ...(finalAmount !== null && finalAmount > 0n ? { finalAmount: bigintToJson(finalAmount) } : {}),
          ...(actionText ? { actionText } : {}),
          ...(deadlineDate ? { deadlineDate } : {}),
        });
      }
      if (step.roleKey === SUPPLY_STEP.PROJECT_MANAGER && ccUserIds.length) {
        history.push({
          byUserId: Number(userId),
          type: "cc_added",
          at: nowIso,
          roleKey: step.roleKey,
          userIds: Array.from(new Set(ccUserIds.map(String))),
        });
      }
      history.push({
        byUserId: Number(userId),
        type: workflowAction === "approve" ? "approved" : workflowAction === "return" ? "returned" : "rejected",
        status: workflowAction === "approve" ? "approved" : workflowAction === "return" ? "returned" : "rejected",
        note,
        at: nowIso,
        ...(actionClientInfo ? { clientRegistrationInfo: actionClientInfo } : {}),
        actorName,
        roleKey: step.roleKey,
        index: currentIndex,
      });

      let data = { historyJson: history };
      if (workflowAction === "return") {
        if (step.roleKey !== SUPPLY_STEP.PROJECT_MANAGER) return json({ error: "return_not_allowed_for_step" }, 403);
        history.push({
          type: "step_set",
          at: nowIso,
          roleKey: SUPPLY_STEP.REQUESTER,
          index: 0,
          assignedToUserId: Number(row.createdById),
        });
        data = { ...scalarUpdates, status: "returned", currentAssigneeUserId: Number(row.createdById), historyJson: history };
      } else if (workflowAction === "reject") {
        if (step.roleKey !== SUPPLY_STEP.PROJECT_MANAGER) return json({ error: "reject_not_allowed_for_step" }, 403);
        history.push({ type: "step_clear", at: nowIso });
        data = { ...scalarUpdates, status: "rejected", currentAssigneeUserId: null, historyJson: history };
      } else if (step.roleKey === SUPPLY_STEP.REQUESTER) {
        const nextRoleKey = await nextApproveRoleKeyForRow(row, step);
        if (!nextRoleKey) {
          history.push({ type: "step_clear", at: nowIso });
          data = { ...scalarUpdates, status: "approved", currentAssigneeUserId: Number(row.createdById), historyJson: history };
        } else {
          const resolved = await requireWorkflowAssignee(
            nextRoleKey,
            targetAssigneeUserId,
            row.createdById,
            nextRoleKey === SUPPLY_STEP.PROJECT_MANAGER
                ? "project_manager_user_not_found"
                : "commercial_user_not_found"
          );
          if (resolved.error) return json({ error: resolved.error }, 400);
          history.push({
            type: "step_set",
            at: nowIso,
            roleKey: nextRoleKey,
            index: nextRoleKey === SUPPLY_STEP.PROJECT_MANAGER ? 1 : 2,
            assignedToUserId: Number(resolved.user.id),
          });
          data = { ...scalarUpdates, status: "pending", currentAssigneeUserId: Number(resolved.user.id), historyJson: history };
        }
      } else if (step.roleKey === SUPPLY_STEP.PROJECT_MANAGER) {
        const resolved = await requireWorkflowAssignee(SUPPLY_STEP.COMMERCIAL, targetAssigneeUserId, null, "commercial_user_not_found");
        if (resolved.error) return json({ error: resolved.error }, 400);
        history.push({
          type: "step_set",
          at: nowIso,
          roleKey: SUPPLY_STEP.COMMERCIAL,
          index: 2,
          assignedToUserId: Number(resolved.user.id),
        });
        data = { ...scalarUpdates, status: "pending", currentAssigneeUserId: Number(resolved.user.id), historyJson: history };
      } else if (step.roleKey === SUPPLY_STEP.COMMERCIAL) {
        history.push({ type: "step_clear", at: nowIso });
        data = { ...scalarUpdates, status: "approved", currentAssigneeUserId: Number(row.createdById), historyJson: history };
      } else {
        return json({ error: "invalid_step" }, 400);
      }

      const updated = await prisma.paymentRequest.update({
        where: { id },
        data,
        include: {
          createdBy: { select: { name: true, username: true, email: true } },
          currentAssigneeUser: { select: { name: true, username: true, email: true } },
          currencyType: { select: { id: true, title: true } },
        },
      });
      const requestType = (await requestTypesForRequests([id])).get(id);
      return json({ ok: true, item: serializeItem({
        ...updated,
        requestType,
        project: updated.projectId ? await prisma.project.findUnique({ where: { id: updated.projectId }, select: { id: true, code: true, name: true } }) : null,
        canAct: canActOnSupplyStep({ row: updated, userId, userCtx, mainAdmin }),
        canEditPlanning: isProjectControlContext(userCtx) && !!getCurrentStep(updated.historyJson) && updated.status !== "rejected",
        canDelete: await canDeleteFinancialRecords(userId) || Number(updated.createdById) === Number(userId),
      }) });
    }

    const projectId = toPositiveInt(body.projectId ?? body.project_id);
    const project = await resolveProject(projectId);
    if (!project) return json({ error: "active_project_not_found" }, 404);

    const title = cleanText(body.title, 255);
    const budgetCode = cleanText(body.budgetCode ?? body.budget_code, 80);
    const dateJalali = cleanText(body.dateJalali ?? body.dateFa ?? body.date_jalali, 20);
    const needDateJalali = cleanText(body.needDateJalali ?? body.need_date_jalali, 20);
    const description = cleanText(body.description, 2000);
    const amount = toBigIntAmount(body.amount);
    const currencyTypeId = toPositiveInt(body.currencyTypeId ?? body.currency_type_id);
    const requestType = await findRequestType(body.requestTypeId);
    const targetAssigneeUserId = toPositiveInt(body.targetAssigneeUserId ?? body.target_assignee_user_id ?? body.assigneeUserId ?? body.assignee_user_id);

    if (requestType === undefined) return json({ error: "invalid_request_type" }, 400);
    if (!title) return json({ error: "title_required" }, 400);
    if (!budgetCode) return json({ error: "budget_code_required" }, 400);
    if (amount <= 0n) return json({ error: "amount_must_be_positive" }, 400);
    if (currencyTypeId && !await prisma.currencyType.findUnique({ where: { id: currencyTypeId }, select: { id: true } })) return json({ error: "invalid_currency_type" }, 400);

    const creatorCtxForRouting = await userRoleAndUnitContext(userId);
    const initialTargetRoleKey = nextRoleKeyForCreatorContext(creatorCtxForRouting);
    const initialAssignee = initialTargetRoleKey
      ? await (async () => {
          const users = await findInitialWorkflowUsers(initialTargetRoleKey, project);
          const selected = users.find((user) => Number(user.id) === Number(targetAssigneeUserId));
          if (!users.length) return { error: "workflow_user_not_found" };
          if (!selected) return { error: targetAssigneeUserId ? "target_assignee_invalid" : "target_assignee_required" };
          return { user: selected, users };
        })()
      : { user: null };
    if (initialAssignee.error) return json({ error: initialAssignee.error }, 400);

    const effectiveDateJalali = dateJalali || formatRegistrationDateTime().dateJalali;
    const serial = await makeSerial({ dateJalali: effectiveDateJalali, projectCode: project.code });
    if (!serial) return json({ error: "serial_generation_failed" }, 400);

    const now = new Date();
    const nowIso = now.toISOString();
    const { userName, unitName, roleName } = await creatorContext(userId);
    const clientInfo = clientDateTimeInfo(body.clientRegistrationInfo);
    const registrationInfo = {
      ...formatRegistrationDateTime(now),
      ...(clientInfo || {}),
      serial,
      userId: Number(userId),
      userName,
      unitName,
      roleName,
    };
    const relatedLetterIds = normalizeIdList(body.relatedLetterIds ?? body.related_letter_ids);
    const projectControlWatchers = await findWorkflowUsers("project_control_watchers");
    const historyJson = [
      {
        byUserId: Number(userId),
        type: "created",
        status: initialTargetRoleKey ? "pending" : "approved",
        note: "",
        at: nowIso,
        requestKind: REQUEST_DOC_ID,
        registrationInfo,
        relatedLetterIds,
      },
    ];
    if (projectControlWatchers.length) {
      historyJson.push({
        type: "project_control_watchers",
        at: nowIso,
        userIds: projectControlWatchers.map((user) => String(user.id)),
      });
    }
    if (initialTargetRoleKey) {
      historyJson.push({
        type: "step_set",
        at: nowIso,
        roleKey: initialTargetRoleKey,
        index: initialTargetRoleKey === SUPPLY_STEP.PROJECT_MANAGER ? 1 : 2,
        assignedToUserId: Number(initialAssignee.user.id),
      });
    } else {
      historyJson.push({ type: "step_clear", at: nowIso });
    }
    await ensureRequestTypeTables();
    const created = await prisma.$transaction(async (tx) => {
      await tx.$queryRawUnsafe("SELECT pg_advisory_xact_lock(hashtext($1))::text AS locked", `supply_request_serial_${getJalaliYY(effectiveDateJalali)}`);
      const savedSerial = await makeSerial({ dateJalali: effectiveDateJalali, projectCode: project.code }, tx);
      const savedHistory = historyWithSerial(historyJson, savedSerial);
      const item = await tx.paymentRequest.create({
        data: {
          serial: savedSerial,
          dateJalali: effectiveDateJalali,
          scope: "projects",
          title,
          description: description || null,
          amount,
          cashAmount: null,
          cashDateJalali: null,
          creditAmount: null,
          creditPay: null,
          beneficiaryName: null,
          bankInfo: null,
          docId: REQUEST_DOC_ID,
          docOther: "درخواست تامین",
          docNumber: null,
          docDateJalali: needDateJalali || null,
          currencyTypeId: currencyTypeId || null,
          currencySourceId: null,
          projectId,
          budgetCode,
          attachments: Array.isArray(body.attachments) ? body.attachments : [],
          createdById: Number(userId),
          currentAssigneeUserId: initialTargetRoleKey ? Number(initialAssignee.user.id) : Number(userId),
          status: initialTargetRoleKey ? "pending" : "approved",
          historyJson: savedHistory,
        },
        include: {
          createdBy: { select: { name: true, username: true, email: true } },
          currentAssigneeUser: { select: { name: true, username: true, email: true } },
          currencyType: { select: { id: true, title: true } },
        },
      });
      if (requestType) await saveRequestType(tx, item.id, requestType);
      return item;
    });

    return json({ ok: true, item: serializeItem({ ...created, requestType: requestType ? { typeId: requestType.id, typeTitle: requestType.title } : null, project, canAct: false, canDelete: true }) }, 201);
  } catch (e) {
    console.error("supply_requests_post_error", e);
    const mapped = mapDbError(e);
    if (mapped) return json({ error: mapped.error }, mapped.status);
    return json(internalErrorPayload(e), 500);
  }
}

export const PATCH = notifyAfter("supply", handlePATCH);

async function handlePATCH(req) {
  const denied = await requirePagePermission(req, "درخواست تأمین", "نمایش منو");
  if (denied) return denied;
  try {
    const userId = await getUserId(req);
    if (!userId) return json({ error: "unauthorized" }, 401);

    const body = await readJson(req);
    const url = new URL(req.url);
    const id = toPositiveInt(body.id ?? url.searchParams.get("id"));
    if (!id) return json({ error: "invalid_id" }, 400);

    const row = await prisma.paymentRequest.findFirst({
      where: { id, docId: REQUEST_DOC_ID },
      select: { id: true, createdById: true, projectId: true, budgetCode: true, historyJson: true },
    });
    if (!row) return json({ error: "not_found" }, 404);
    if (body.planningEdit === true) {
      const userCtx = await userRoleAndUnitContext(userId);
      if (!isProjectControlContext(userCtx)) return json({ error: "forbidden" }, 403);
      const projectId = toPositiveInt(body.projectId);
      const project = await resolveProject(projectId);
      if (!project) return json({ error: "active_project_not_found" }, 404);
      const budgetCode = cleanText(body.budgetCode, 80);
      if (!budgetCode) return json({ error: "budget_code_required" }, 400);
      const budgets = await prisma.costBreakdownItem.findMany({ where: { projectId }, select: { budgetCode: true } });
      const normalizeCode = (value) => normalizeDigits(value).trim().toUpperCase()
        .replace(/[^\d.-]/g, "-").replace(/[.-]+/g, "-").replace(/^-|-$/g, "");
      if (!budgets.some((budget) => {
        const code = normalizeCode(budget.budgetCode);
        return code && (normalizeCode(budgetCode) === code || normalizeCode(budgetCode) === `${normalizeCode(project.code)}-${code}`);
      })) return json({ error: "budget_code_not_found" }, 400);
      const result = await prisma.$transaction(async (tx) => {
        const locked = await tx.$queryRawUnsafe(`SELECT "projectId", "serial", "status", "historyJson" FROM "PaymentRequest" WHERE "id"=$1 AND "docId"=$2 FOR UPDATE`, id, REQUEST_DOC_ID);
        const current = locked[0];
        if (!current || !getCurrentStep(current.historyJson) || current.status === "rejected") return { error: "request_changed" };
        const serial = serialForProject(current.serial, project.code);
        if (!serial) return { error: "invalid_serial" };
        if (serial !== current.serial && await tx.paymentRequest.findFirst({ where: { serial, id: { not: id } }, select: { id: true } })) return { error: "serial_conflict" };
        const historyJson = [...historyWithSerial(current.historyJson, serial), {
          type: "planning_edit", byUserId: Number(userId), at: new Date().toISOString(),
          projectId, budgetCode, serial,
        }];
        const updated = await tx.paymentRequest.update({ where: { id }, data: { projectId, budgetCode, serial, historyJson },
          include: { createdBy: { select: { name: true, username: true, email: true } }, currentAssigneeUser: { select: { name: true, username: true, email: true } }, currencyType: { select: { id: true, title: true } } } });
        return { updated };
      });
      if (result.error) return json({ error: result.error }, result.error === "request_changed" || result.error === "serial_conflict" ? 409 : 400);
      const requestType = (await requestTypesForRequests([id])).get(id);
      return json({ ok: true, item: serializeItem({ ...result.updated, project, requestType,
        canAct: canActOnSupplyStep({ row: result.updated, userId }), canEditPlanning: true,
        canDelete: await canDeleteFinancialRecords(userId) || Number(result.updated.createdById) === Number(userId) }) });
    }
    const { user } = await userContext(userId);
    const canEditAll = canEditAllSupplyRequests(user);
    const authenticatedUser = await getAuthenticatedUser(req);
    const delegatedUserId = authenticatedUser && Number(authenticatedUser.id) === Number(userId) ? await supplyDelegatedUserId(prisma, authenticatedUser) : null;
    if (!canEditAll && Number(row.createdById) !== Number(userId) && Number(row.createdById) !== delegatedUserId) return json({ error: "forbidden" }, 403);
    if (!canEditAll && Array.isArray(row.historyJson) && row.historyJson.some((entry) => entry?.type === "approved" || entry?.status === "approved")) {
      return json({ error: "approval_already_recorded" }, 409);
    }

    const projectId = toPositiveInt(body.projectId ?? body.project_id);
    const project = canEditAll && projectId === Number(row.projectId) ? await prisma.project.findUnique({ where: { id: projectId }, select: { id: true, code: true, name: true } }) : await resolveProject(projectId);
    if (!project) return json({ error: "active_project_not_found" }, 404);
    const title = cleanText(body.title, 255);
    const budgetCode = cleanText(body.budgetCode ?? body.budget_code, 80);
    if (!canEditAll && (projectId !== Number(row.projectId) || budgetCode !== row.budgetCode)) return json({ error: "forbidden" }, 403);
    if (canEditAll && (projectId !== Number(row.projectId) || budgetCode !== row.budgetCode)) {
      const budgets = await prisma.costBreakdownItem.findMany({ where: { projectId }, select: { budgetCode: true } });
      const normalizeCode = (value) => normalizeDigits(value).trim().toUpperCase().replace(/[^\d.-]/g, "-").replace(/[.-]+/g, "-").replace(/^-|-$/g, "");
      if (!budgets.some((budget) => { const code = normalizeCode(budget.budgetCode); return code && (normalizeCode(budgetCode) === code || normalizeCode(budgetCode) === normalizeCode(project.code) + "-" + code); })) return json({ error: "budget_code_not_found" }, 400);
    }
    const amount = toBigIntAmount(body.amount);
    const currencyTypeId = toPositiveInt(body.currencyTypeId ?? body.currency_type_id);
    const hasRequestType = Object.hasOwn(body, "requestTypeId");
    const requestType = hasRequestType ? await findRequestType(body.requestTypeId) : null;
    if (requestType === undefined) return json({ error: "invalid_request_type" }, 400);
    if (!title) return json({ error: "title_required" }, 400);
    if (!budgetCode) return json({ error: "budget_code_required" }, 400);
    if (amount <= 0n) return json({ error: "amount_must_be_positive" }, 400);
    if (currencyTypeId && !await prisma.currencyType.findUnique({ where: { id: currencyTypeId }, select: { id: true } })) return json({ error: "invalid_currency_type" }, 400);

    await ensureRequestTypeTables();
    const updated = await prisma.$transaction(async (tx) => {
      const lockedRows = await tx.$queryRawUnsafe(
        `SELECT "historyJson", "serial" FROM "PaymentRequest" WHERE "id" = $1 FOR UPDATE`,
        id,
      );
      if (!canEditAll && Array.isArray(lockedRows?.[0]?.historyJson) && lockedRows[0].historyJson.some((entry) => entry?.type === "approved" || entry?.status === "approved")) {
        throw new Error("approval_already_recorded");
      }
      const serial = serialForProject(lockedRows?.[0]?.serial, project.code);
      if (!serial) throw new Error("invalid_serial");
      if (serial !== lockedRows[0].serial && await tx.paymentRequest.findFirst({ where: { serial, id: { not: id } }, select: { id: true } })) throw new Error("serial_conflict");
      const item = await tx.paymentRequest.update({
        where: { id },
        data: {
          projectId,
          serial,
          historyJson: historyWithSerial(lockedRows[0].historyJson, serial),
          budgetCode,
          title,
          description: cleanText(body.description, 2000) || null,
          amount,
          currencyTypeId: currencyTypeId || null,
          docDateJalali: cleanText(body.needDateJalali ?? body.need_date_jalali, 20).replaceAll("-", "/") || null,
          ...(Array.isArray(body.attachments) ? { attachments: body.attachments } : {}),
        },
        include: {
          createdBy: { select: { name: true, username: true, email: true } },
          currentAssigneeUser: { select: { name: true, username: true, email: true } },
          currencyType: { select: { id: true, title: true } },
        },
      });
      if (hasRequestType) await saveRequestType(tx, id, requestType);
      return item;
    });
    const savedRequestType = (await requestTypesForRequests([id])).get(id);
    const { mainAdmin } = await userContext(userId);
    const userCtx = await userRoleAndUnitContext(userId);
    return json({ ok: true, item: serializeItem({
      ...updated,
      requestType: savedRequestType,
      project,
      canAct: canActOnSupplyStep({ row: updated, userId, userCtx, mainAdmin }),
      canEditPlanning: isProjectControlContext(userCtx) && !!getCurrentStep(updated.historyJson) && updated.status !== "rejected",
      canEditAll,
      canDelete: await canDeleteFinancialRecords(userId) || Number(updated.createdById) === Number(userId),
    }) });
  } catch (e) {
    console.error("supply_requests_patch_error", e);
    if (e?.message === "approval_already_recorded") return json({ error: "approval_already_recorded" }, 409);
    if (e?.message === "serial_conflict") return json({ error: "serial_conflict" }, 409);
    if (e?.message === "invalid_serial") return json({ error: "invalid_serial" }, 400);
    const mapped = mapDbError(e);
    if (mapped) return json({ error: mapped.error }, mapped.status);
    return json(internalErrorPayload(e), 500);
  }
}

export const DELETE = notifyAfter("supply", handleDELETE);

async function handleDELETE(req) {
  try {
    const userId = await getUserId(req);
    if (!userId) return json({ error: "unauthorized" }, 401);

    const url = new URL(req.url);
    const id = toPositiveInt(url.searchParams.get("id"));
    if (!id) return json({ error: "invalid_id" }, 400);

    const row = await prisma.paymentRequest.findFirst({
      where: { id, docId: REQUEST_DOC_ID },
      select: { id: true, createdById: true, historyJson: true },
    });
    if (!row) return json({ error: "not_found" }, 404);
    const privileged = await canDeleteFinancialRecords(userId);
    if (!privileged && Number(row.createdById) !== Number(userId)) return json({ error: "forbidden" }, 403);
    if (!privileged) {
      const history = Array.isArray(row.historyJson) ? row.historyJson : [];
      const hasWorkflowAction = history.some((entry) => ["approved", "returned", "rejected"].includes(entry?.type));
      const actionRows = await prisma.$queryRawUnsafe(`SELECT 1 FROM "supply_action_entries" WHERE "request_id" = $1 LIMIT 1`, id).catch(() => []);
      if (hasWorkflowAction || actionRows.length) return json({ error: "delete_not_allowed" }, 409);
    }

    await prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`DELETE FROM "supply_action_entries" WHERE "request_id" = $1`, id);
      await tx.paymentRequest.delete({ where: { id } });
    });
    return json({ ok: true });
  } catch (e) {
    console.error("supply_requests_delete_error", e);
    const mapped = mapDbError(e);
    if (mapped) return json({ error: mapped.error }, mapped.status);
    return json(internalErrorPayload(e), 500);
  }
}

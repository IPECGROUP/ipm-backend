import { prisma } from "@/lib/prisma";
import { Prisma } from "@prisma/client";
import { NextResponse } from "next/server";
import { requirePagePermission } from "@/lib/pagePermissions";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

let ensureRoznegarSchemaPromise = null;

function json(data, status = 200) {
  return NextResponse.json(data, { status });
}

function bad(message, status = 400) {
  return json({ error: message }, status);
}

async function readJsonSafely(req) {
  const txt = await req.text();
  if (!txt) return {};
  try {
    return JSON.parse(txt);
  } catch {
    throw new Error("invalid_json");
  }
}

async function getUserIdFromReq(req) {
  try {
    const h =
      (req?.headers?.get?.("x-user-id") || req?.headers?.get?.("x-userid") || "")
        .toString()
        .trim();
    const c =
      (req?.cookies?.get?.("user_id")?.value ||
        req?.cookies?.get?.("userid")?.value ||
        "")
        .toString()
        .trim();
    const raw = h || c;
    if (raw) {
      const n = Number(raw);
      if (Number.isFinite(n) && n > 0) return n;
    }

    const sid = (req?.cookies?.get?.("ipm_session")?.value || "").toString().trim();
    if (!sid) return null;
    const sess = await prisma.session.findUnique({
      where: { id: sid },
      select: { userId: true, expiresAt: true },
    });
    if (!sess?.userId) return null;
    if (sess?.expiresAt && new Date(sess.expiresAt).getTime() < Date.now()) return null;
    const uid = Number(sess.userId);
    return Number.isFinite(uid) && uid > 0 ? uid : null;
  } catch {
    return null;
  }
}

function parseBool(v, def = false) {
  if (v === undefined || v === null) return def;
  if (typeof v === "boolean") return v;
  if (typeof v === "number") return v === 1;
  const s = String(v).trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(s)) return true;
  if (["0", "false", "no", "off"].includes(s)) return false;
  return def;
}

function parseOptionalDate(v) {
  if (v == null || v === "") return null;
  const d = new Date(v);
  return Number.isFinite(d.getTime()) ? d : null;
}

function toStringArray(v) {
  return (Array.isArray(v) ? v : [])
    .map((x) => String(x ?? "").trim())
    .filter(Boolean);
}

function normalizeFiles(v) {
  return (Array.isArray(v) ? v : [])
    .map((f) => ({
      serverId: Number(f?.serverId || f?.server_id || 0) || null,
      name: String(f?.name || "").trim(),
      size: Number(f?.size || 0) || 0,
      type: String(f?.type || "").trim(),
      url: String(f?.url || "").trim() || null,
      lastModified: Number(f?.lastModified || 0) || 0,
    }))
    .filter((f) => f.name);
}

function validDateYmd(v) {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(v || "").trim());
}

function mapDatabaseError(e) {
  if (!e) return null;

  if (e instanceof Prisma.PrismaClientInitializationError) {
    const initMsg = String(e?.message || "").toLowerCase();
    if (initMsg.includes("authentication failed")) {
      return { message: "database_auth_failed", status: 503 };
    }
    if (initMsg.includes("can't reach database server")) {
      return { message: "database_unreachable", status: 503 };
    }
    return { message: "database_init_failed", status: 503 };
  }

  if (e instanceof Prisma.PrismaClientKnownRequestError) {
    if (e.code === "P2021" || e.code === "P2022") return { message: "roznegar_table_not_ready", status: 503 };
    if (e.code === "P2003") return { message: "invalid_relation_reference", status: 400 };
    if (e.code === "P2025") return { message: "not_found", status: 404 };
  }

  const msg = String(e?.message || "").toLowerCase();
  if (msg.includes("can't reach database server")) {
    return { message: "database_unreachable", status: 503 };
  }
  if (msg.includes("authentication failed")) {
    return { message: "database_auth_failed", status: 503 };
  }
  if (msg.includes("permission denied")) {
    return { message: "database_permission_denied", status: 503 };
  }

  return null;
}

async function ensureRoznegarSchema() {
  if (ensureRoznegarSchemaPromise) return ensureRoznegarSchemaPromise;

  ensureRoznegarSchemaPromise = (async () => {
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "roznegar_entries" (
        "id" SERIAL NOT NULL,
        "project_id" INTEGER NOT NULL,
        "user_id" INTEGER NOT NULL,
        "date_ymd" VARCHAR(10) NOT NULL,
        "day_name" VARCHAR(30) NOT NULL,
        "activity" TEXT,
        "is_hr_admin_entry" BOOLEAN,
        "tag_ids" JSONB,
        "related_doc_ids" JSONB,
        "files" JSONB,
        "confirmed" BOOLEAN NOT NULL DEFAULT false,
        "confirmed_at" TIMESTAMP(3),
        "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "updated_at" TIMESTAMP(3) NOT NULL,
        CONSTRAINT "roznegar_entries_pkey" PRIMARY KEY ("id")
      );
    `);

    await prisma.$executeRawUnsafe(`
      ALTER TABLE "roznegar_entries"
      ADD COLUMN IF NOT EXISTS "project_id" INTEGER,
      ADD COLUMN IF NOT EXISTS "user_id" INTEGER,
      ADD COLUMN IF NOT EXISTS "date_ymd" VARCHAR(10),
      ADD COLUMN IF NOT EXISTS "day_name" VARCHAR(30),
      ADD COLUMN IF NOT EXISTS "activity" TEXT,
      ADD COLUMN IF NOT EXISTS "is_hr_admin_entry" BOOLEAN,
      ADD COLUMN IF NOT EXISTS "tag_ids" JSONB,
      ADD COLUMN IF NOT EXISTS "related_doc_ids" JSONB,
      ADD COLUMN IF NOT EXISTS "files" JSONB,
      ADD COLUMN IF NOT EXISTS "confirmed" BOOLEAN NOT NULL DEFAULT false,
      ADD COLUMN IF NOT EXISTS "confirmed_at" TIMESTAMP(3),
      ADD COLUMN IF NOT EXISTS "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      ADD COLUMN IF NOT EXISTS "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;
    `);

    await prisma.$executeRawUnsafe(`
      UPDATE "roznegar_entries"
      SET
        "tag_ids" = COALESCE("tag_ids", '[]'::jsonb),
        "related_doc_ids" = COALESCE("related_doc_ids", '[]'::jsonb),
        "files" = COALESCE("files", '[]'::jsonb),
        "confirmed" = COALESCE("confirmed", false),
        "created_at" = COALESCE("created_at", CURRENT_TIMESTAMP),
        "updated_at" = COALESCE("updated_at", CURRENT_TIMESTAMP);
    `);

    await prisma.$executeRawUnsafe(`
      CREATE UNIQUE INDEX IF NOT EXISTS "roznegar_entries_project_id_user_id_date_ymd_key"
      ON "roznegar_entries"("project_id", "user_id", "date_ymd");
    `);
    await prisma.$executeRawUnsafe(`
      CREATE INDEX IF NOT EXISTS "roznegar_entries_project_id_idx"
      ON "roznegar_entries"("project_id");
    `);
    await prisma.$executeRawUnsafe(`
      CREATE INDEX IF NOT EXISTS "roznegar_entries_user_id_idx"
      ON "roznegar_entries"("user_id");
    `);
    await prisma.$executeRawUnsafe(`
      CREATE INDEX IF NOT EXISTS "roznegar_entries_is_hr_admin_entry_user_id_idx"
      ON "roznegar_entries"("is_hr_admin_entry", "user_id");
    `);
    await prisma.$executeRawUnsafe(`
      CREATE INDEX IF NOT EXISTS "roznegar_entries_date_ymd_idx"
      ON "roznegar_entries"("date_ymd");
    `);
    await prisma.$executeRawUnsafe(`
      CREATE INDEX IF NOT EXISTS "roznegar_entries_confirmed_idx"
      ON "roznegar_entries"("confirmed");
    `);
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "roznegar_entry_audit" (
        "id" SERIAL PRIMARY KEY,
        "entry_id" INTEGER NOT NULL,
        "edited_by_user_id" INTEGER NOT NULL,
        "before_json" JSONB,
        "after_json" JSONB,
        "edited_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
    `);
    await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "roznegar_entry_audit_entry_id_idx" ON "roznegar_entry_audit"("entry_id")`);
    await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "roznegar_entry_audit_edited_at_idx" ON "roznegar_entry_audit"("edited_at")`);

    await prisma.$executeRawUnsafe(`
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint WHERE conname = 'roznegar_entries_project_id_fkey'
        ) THEN
          ALTER TABLE "roznegar_entries"
          ADD CONSTRAINT "roznegar_entries_project_id_fkey"
          FOREIGN KEY ("project_id")
          REFERENCES "projects"("id")
          ON DELETE CASCADE
          ON UPDATE CASCADE;
        END IF;
      END $$;
    `);

    await prisma.$executeRawUnsafe(`
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint WHERE conname = 'roznegar_entries_user_id_fkey'
        ) THEN
          ALTER TABLE "roznegar_entries"
          ADD CONSTRAINT "roznegar_entries_user_id_fkey"
          FOREIGN KEY ("user_id")
          REFERENCES "User"("id")
          ON DELETE CASCADE
          ON UPDATE CASCADE;
        END IF;
      END $$;
    `);
  })().catch((err) => {
    ensureRoznegarSchemaPromise = null;
    throw err;
  });

  return ensureRoznegarSchemaPromise;
}

async function withRoznegarSchema(action) {
  try {
    return await action();
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && (e.code === "P2021" || e.code === "P2022")) {
      await ensureRoznegarSchema();
      return action();
    }
    throw e;
  }
}

function handleRequestError(e) {
  console.error("roznegar_api_error", {
    name: e?.name,
    code: e?.code,
    message: e?.message,
  });
  if (e?.message === "invalid_json") return bad("invalid_json");
  const dbErr = mapDatabaseError(e);
  if (dbErr) return bad(dbErr.message, dbErr.status);
  return bad(e?.message || "request_failed", 500);
}

function mapEntry(row) {
  if (!row) return null;
  // A user's organizational units can be assigned directly or through a role
  // appointment (UserRoleMap -> UnitRoleMap). Return both kinds to consumers.
  const unitNames = Array.from(new Set([
    ...(row.user?.units || []).map((membership) => membership?.unit?.name).filter(Boolean),
    ...(row.user?.roles || []).flatMap((appointment) =>
      (appointment?.role?.units || []).map((membership) => membership?.unit?.name).filter(Boolean)
    ),
  ]));
  return {
    id: row.id,
    project_id: row.projectId,
    user_id: row.userId,
    is_hr_admin_entry: row.isHrAdminEntry ?? null,
    date_ymd: row.dateYmd,
    day_name: row.dayName,
    activity: row.activity || "",
    tag_ids: Array.isArray(row.tagIds) ? row.tagIds : [],
    related_doc_ids: Array.isArray(row.relatedDocIds) ? row.relatedDocIds : [],
    files: Array.isArray(row.files) ? row.files : [],
    confirmed: !!row.confirmed,
    confirmed_at: row.confirmedAt,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
    user_name: row.user?.name || row.user?.username || row.user?.email || `کاربر #${row.userId}`,
    user_units: unitNames,
    user_department: unitNames.join("، ") || row.user?.department || "",
  };
}

export async function GET(req) {
  try {
    const url = new URL(req.url);
    const isDashboardRequest = parseBool(url.searchParams.get("dashboard"), false);
    const denied = isDashboardRequest
      ? await requirePagePermission(req, "کاربرگ مالی", "داشبورد مدیریت پروژه")
      : await requirePagePermission(req, "روزنگار پروژه", "نمایش منو");
    if (denied) return denied;
    const userId = await getUserIdFromReq(req);
    if (!userId) return bad("unauthorized", 401);

    const projectIdParam = String(url.searchParams.get("projectId") || url.searchParams.get("project_id") || "").trim();
    const projectId = Number(projectIdParam);
    const dateYmd = String(url.searchParams.get("dateYmd") || url.searchParams.get("date_ymd") || "").trim();
    const confirmedParam = url.searchParams.get("confirmed");
    const activeProjectsOnly = parseBool(url.searchParams.get("activeProjects"), false);
    const authorParam = String(url.searchParams.get("userId") || url.searchParams.get("user_id") || "").trim();
    const authorId = Number(authorParam);
    const hrAdminParam = url.searchParams.get("isHrAdminEntry");

    if (projectIdParam && (!Number.isFinite(projectId) || projectId <= 0)) return bad("invalid_project_id");
    if (dateYmd && !validDateYmd(dateYmd)) return bad("invalid_date_ymd");
    if (authorParam && (!Number.isInteger(authorId) || authorId <= 0)) return bad("invalid_user_id");
    if (hrAdminParam !== null && !["true", "false"].includes(hrAdminParam)) return bad("invalid_hr_admin_filter");

    const where = {
      ...(projectIdParam ? { projectId } : {}),
      ...(dateYmd ? { dateYmd } : {}),
      ...(confirmedParam != null ? { confirmed: parseBool(confirmedParam, false) } : {}),
      ...(activeProjectsOnly ? { project: { isActive: true } } : {}),
      ...(authorParam ? { userId: authorId } : {}),
      ...(hrAdminParam !== null ? { isHrAdminEntry: hrAdminParam === "true" } : {}),
    };

    const items = await withRoznegarSchema(() =>
      prisma.roznegarEntry.findMany({
        where,
        orderBy: [{ dateYmd: "desc" }, { id: "desc" }],
        include: {
          user: {
            select: {
              name: true,
              username: true,
              email: true,
              department: true,
              units: { select: { unit: { select: { name: true } } } },
              roles: { select: { role: { select: { units: { select: { unit: { select: { name: true } } } } } } } },
            },
          },
        },
      })
    );

    return json({ items: items.map(mapEntry) });
  } catch (e) {
    return handleRequestError(e);
  }
}

export async function POST(req) {
  try {
    const denied = await requirePagePermission(req, "روزنگار پروژه", "افزودن");
    if (denied) return denied;
    const userId = await getUserIdFromReq(req);
    if (!userId) return bad("unauthorized", 401);

    const b = await readJsonSafely(req);
    const projectId = Number(b.projectId ?? b.project_id);
    const dateYmd = String(b.dateYmd ?? b.date_ymd ?? "").trim();
    const dayName = String(b.dayName ?? b.day_name ?? "").trim();
    const activity = String(b.activity ?? "").trim();
    const tagIds = toStringArray(b.tagIds ?? b.tag_ids);
    const relatedDocIds = toStringArray(b.relatedDocIds ?? b.related_doc_ids);
    const files = normalizeFiles(b.files);
    const confirmed = parseBool(b.confirmed, false);
    const confirmedAt = parseOptionalDate(b.confirmedAt ?? b.confirmed_at);

    if (!Number.isFinite(projectId) || projectId <= 0) return bad("invalid_project_id");
    if (!validDateYmd(dateYmd)) return bad("invalid_date_ymd");
    if (!dayName) return bad("day_name_required");

    const author = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        units: { select: { unit: { select: { name: true } } } },
        roles: { select: { role: { select: { units: { select: { unit: { select: { name: true } } } } } } } },
      },
    });
    if (!author) return bad("unauthorized", 401);
    const unitNames = [
      ...author.units.map((membership) => membership.unit?.name),
      ...author.roles.flatMap((appointment) => appointment.role?.units.map((membership) => membership.unit?.name) || []),
    ];
    const normalizeUnitName = (name) => String(name || "").replace(/[يى]/g, "ی").replace(/ك/g, "ک").replace(/[\u200c\s]+/g, " ").trim();
    const isHrAdminEntry = unitNames.some((name) => normalizeUnitName(name) === "منابع انسانی و اداری");

    const item = await withRoznegarSchema(() =>
      prisma.roznegarEntry.upsert({
        where: { projectId_userId_dateYmd: { projectId, userId, dateYmd } },
        create: {
          projectId,
          userId,
          isHrAdminEntry,
          dateYmd,
          dayName,
          activity: activity || null,
          tagIds,
          relatedDocIds,
          files,
          confirmed,
          confirmedAt: confirmed ? confirmedAt || new Date() : null,
        },
        update: {
          dayName,
          activity: activity || null,
          tagIds,
          relatedDocIds,
          files,
          confirmed,
          confirmedAt: confirmed ? confirmedAt || new Date() : null,
        },
      })
    );

    return json({ item: mapEntry(item) }, 201);
  } catch (e) {
    return handleRequestError(e);
  }
}

export async function PATCH(req) {
  try {
    const denied = await requirePagePermission(req, "روزنگار پروژه", "افزودن");
    if (denied) return denied;
    const userId = await getUserIdFromReq(req);
    if (!userId) return bad("unauthorized", 401);
    await ensureRoznegarSchema();

    const b = await readJsonSafely(req);
    const id = Number(b.id);
    if (!Number.isFinite(id) || id <= 0) return bad("invalid_id");

    const data = {};
    if (b.dayName !== undefined || b.day_name !== undefined) data.dayName = String(b.dayName ?? b.day_name ?? "").trim();
    if (b.activity !== undefined) data.activity = String(b.activity || "").trim() || null;
    if (b.tagIds !== undefined || b.tag_ids !== undefined) data.tagIds = toStringArray(b.tagIds ?? b.tag_ids);
    if (b.relatedDocIds !== undefined || b.related_doc_ids !== undefined) data.relatedDocIds = toStringArray(b.relatedDocIds ?? b.related_doc_ids);
    if (b.files !== undefined) data.files = normalizeFiles(b.files);
    if (b.confirmed !== undefined) data.confirmed = parseBool(b.confirmed, false);
    if (b.confirmedAt !== undefined || b.confirmed_at !== undefined) {
      data.confirmedAt = parseOptionalDate(b.confirmedAt ?? b.confirmed_at);
    }

    const exists = await withRoznegarSchema(() =>
      prisma.roznegarEntry.findUnique({ where: { id } })
    );
    if (!exists) return bad("not_found", 404);

    const item = await withRoznegarSchema(() =>
      prisma.roznegarEntry.update({
        where: { id },
        data,
      })
    );

    await prisma.$executeRaw`
      INSERT INTO "roznegar_entry_audit" ("entry_id", "edited_by_user_id", "before_json", "after_json")
      VALUES (${id}, ${userId}, ${JSON.stringify(mapEntry(exists))}::jsonb, ${JSON.stringify(mapEntry(item))}::jsonb)
    `;

    return json({ item: mapEntry(item) });
  } catch (e) {
    return handleRequestError(e);
  }
}

export async function DELETE(req) {
  try {
    const denied = await requirePagePermission(req, "روزنگار پروژه", "افزودن");
    if (denied) return denied;
    const userId = await getUserIdFromReq(req);
    if (!userId) return bad("unauthorized", 401);

    const url = new URL(req.url);
    const id = Number(url.searchParams.get("id") || "");

    if (!Number.isFinite(id) || id <= 0) return bad("invalid_id");

    const exists = await withRoznegarSchema(() =>
      prisma.roznegarEntry.findFirst({ where: { id, userId }, select: { id: true } })
    );
    if (!exists) return bad("not_found", 404);

    await withRoznegarSchema(() => prisma.roznegarEntry.delete({ where: { id } }));
    return json({ ok: true });
  } catch (e) {
    return handleRequestError(e);
  }
}

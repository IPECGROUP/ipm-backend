import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getAuthenticatedUser } from "@/lib/security";

export async function GET(request) {
  const user = await getAuthenticatedUser(request);
  if (!user) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const month = new URL(request.url).searchParams.get("month");
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month ?? "")) {
    return NextResponse.json({ error: "invalid_month" }, { status: 400 });
  }

  try {
    const rows = await prisma.roznegarEntry.findMany({
      where: {
        isHrAdminEntry: true,
        confirmed: true,
        dateYmd: { gte: `${month}-01`, lte: `${month}-31` },
      },
      orderBy: [{ dateYmd: "asc" }, { id: "asc" }],
      select: {
        id: true,
        dateYmd: true,
        activity: true,
        tagIds: true,
        relatedDocIds: true,
        files: true,
        project: { select: { name: true, code: true } },
        user: { select: { name: true, username: true } },
      },
    });
    const tagIds = [...new Set(rows.flatMap((row) => Array.isArray(row.tagIds) ? row.tagIds.map(Number) : []))]
      .filter((id) => Number.isInteger(id) && id > 0 && id <= 2147483647);
    const tags = tagIds.length
      ? await prisma.tag.findMany({ where: { id: { in: tagIds } }, select: { id: true, label: true } })
      : [];
    const tagLabels = new Map(tags.map(({ id, label }) => [id, label]));
    const items = rows.map((row) => ({
      id: row.id,
      dateYmd: row.dateYmd,
      activity: row.activity?.trim() || "",
      project: row.project,
      author: row.user.name || row.user.username,
      tags: Array.isArray(row.tagIds) ? row.tagIds.map((id) => tagLabels.get(Number(id))).filter(Boolean) : [],
      documentCount: Array.isArray(row.relatedDocIds) ? row.relatedDocIds.length : 0,
      fileNames: Array.isArray(row.files) ? row.files.map((file) => file?.name).filter((name) => typeof name === "string" && name.trim()) : [],
    })).filter((row) => row.activity || row.tags.length || row.documentCount || row.fileNames.length);
    return NextResponse.json({ items }, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    console.error("home_hr_diary_load_failed", error);
    return NextResponse.json({ error: "load_failed" }, { status: 500 });
  }
}

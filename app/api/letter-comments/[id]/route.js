import { prisma } from "@/lib/prisma";
import { getAuthenticatedUser } from "@/lib/security";
import { canDiscuss, commentUrl, isConfidentialLetter } from "@/lib/letterComments";
import { notifyAfter } from "@/lib/notificationEvents";

const identity = { id: true, name: true, username: true };
const include = { author: { select: identity } };
const canDeleteAny = user => ["nouri", "marandi"].includes(user.username.toLowerCase());
const validId = id => Number.isInteger(id) && id > 0 && id <= 2147483647;
const error = (message, status = 400) => Response.json({ error: message }, { status });

async function context(request, ctx) {
  const id = Number((await ctx.params).id);
  const user = await getAuthenticatedUser(request);
  if (!user || !validId(id)) return null;
  const letter = await prisma.letter.findUnique({
    where: { id }, select: { id: true, classificationLabel: true, docClass: true },
  });
  return canDiscuss(user, letter) ? { user, letter } : null;
}

async function directory(letter, ids) {
  const users = await prisma.user.findMany({
    where: { isActive: true, OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
      ...(ids ? { id: { in: ids } } : {}) },
    select: { ...identity, access: true, role: true },
  });
  const entries = users.map(user => ({
    id: user.id, name: user.name?.trim() || user.username, username: user.username,
    allowed: canDiscuss(user, letter),
  }));
  return isConfidentialLetter(letter) ? entries.filter(entry => entry.allowed) : entries;
}

export async function GET(request, ctx) {
  const viewer = await context(request, ctx);
  if (!viewer) return error("not_found", 404);
  const [items, users] = await Promise.all([
    prisma.letterComment.findMany({ where: { letterId: viewer.letter.id }, include, orderBy: { id: "asc" } }),
    directory(viewer.letter),
  ]);
  return Response.json({ items, users, canDeleteAny: canDeleteAny(viewer.user) });
}

export const POST = notifyAfter("letters", async (request, ctx) => {
  if (request.headers.get("content-type")?.split(";")[0] !== "application/json") return error("invalid_request");
  const viewer = await context(request, ctx);
  if (!viewer) return error("not_found", 404);
  const { letter, user } = viewer;
  const data = await request.json().catch(() => null);
  const body = typeof data?.body === "string" ? data.body.trim() : "";
  const parentId = data?.parentId ?? null;
  const ids = data?.mentions ?? [];
  if (!body || body.length > 4000 || (parentId !== null && !validId(parentId)) ||
      !Array.isArray(ids) || !ids.every(validId)) return error("invalid_comment");
  const parent = parentId && await prisma.letterComment.findFirst({
    where: { id: parentId, letterId: letter.id }, select: { authorId: true },
  });
  if (parentId && !parent) return error("invalid_parent");
  const mentioned = new Set(ids);
  const recipients = new Set(mentioned);
  if (parent?.authorId) recipients.add(parent.authorId);
  const users = recipients.size ? await directory(letter, [...recipients]) : [];
  const allowed = users.filter(u => u.allowed);
  const mentions = allowed.filter(u => mentioned.has(u.id)).map(({ id, name }) => ({ id, name }));
  if (mentions.length !== mentioned.size) return error("invalid_mentions");

  const item = await prisma.$transaction(async tx => {
    const comment = await tx.letterComment.create({
      data: { letterId: letter.id, authorId: user.id, body, parentId, mentions }, include,
    });
    const events = allowed.filter(u => u.id !== user.id).map(u => ({
      userId: u.id, entityType: "letter_comment", entityId: comment.id,
      eventVersion: mentioned.has(u.id) ? "mention" : "reply", url: commentUrl(letter.id, comment.id),
    }));
    if (events.length) await tx.notification.createMany({ data: events });
    return comment;
  });
  return Response.json({ item }, { status: 201 });
});

export async function DELETE(request, ctx) {
  if (request.headers.get("content-type")?.split(";")[0] !== "application/json") return error("invalid_request");
  const viewer = await context(request, ctx);
  if (!viewer) return error("not_found", 404);
  const id = (await request.json().catch(() => null))?.id;
  if (!validId(id)) return error("invalid_comment");
  const { letter, user } = viewer;
  return prisma.$transaction(async tx => {
    // Lock before checking replies: an insert takes a foreign-key lock on
    // this row, and deleting a parent would otherwise cascade to its replies.
    const [comment] = await tx.$queryRaw`
      SELECT author_id FROM letter_comments
      WHERE id=${id} AND letter_id=${letter.id}
      FOR UPDATE`;
    if (!comment) return error("not_found", 404);
    if (canDeleteAny(user)) {
      // Preserve direct replies as independent threads, including their descendants.
      await tx.letterComment.updateMany({ where: { parentId: id }, data: { parentId: null } });
    } else {
      if (comment.author_id !== user.id) return error("not_found", 404);
      const reply = await tx.letterComment.findFirst({ where: { parentId: id }, select: { id: true } });
      if (reply) return error("has_replies", 409);
    }
    await tx.letterComment.delete({ where: { id } });
    await tx.notification.deleteMany({ where: { entityType: "letter_comment", entityId: id } });
    await tx.$queryRaw`SELECT pg_notify('ips_inbox', '{"source":"letters"}')::text`;
    return Response.json({ ok: true });
  }, { isolationLevel: "ReadCommitted" });
}

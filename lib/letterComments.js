import { prisma } from "./prisma";
import { userHasPagePermission } from "./pagePermissions";

export function isConfidentialLetter(letter) {
  const label = (letter.classificationLabel ?? letter.docClass ?? "").replace(/[\u200c\u200f\u202a-\u202e]/g, "");
  return /محرمانه|confidential|secret/i.test(label);
}

export function canDiscuss(user, letter) {
  if (!letter || !userHasPagePermission(user, "مدیریت اسناد", "نمایش منو")) return false;
  return !isConfidentialLetter(letter) ||
    userHasPagePermission(user, "مدیریت اسناد", "اسناد محرمانه");
}

export function commentUrl(letterId, id) {
  return `/letters?letter=${letterId}&comment=${id}`;
}

export async function commentEvents(user, eventId = null) {
  if (!userHasPagePermission(user, "مدیریت اسناد", "نمایش منو")) return [];
  const rows = await prisma.$queryRaw`
    SELECT n.id::text AS "notificationId", c.id, c.letter_id, n.event_version,
      l."letterNo", l.subject, l.classification_label AS "classificationLabel", l.doc_class AS "docClass"
    FROM ips_notifications n JOIN letter_comments c ON c.id=n.entity_id
    JOIN "Letter" l ON l.id=c.letter_id
    WHERE n.user_id=${user.id} AND n.entity_type='letter_comment'
      AND CASE WHEN ${eventId}::bigint IS NULL THEN n.read_at IS NULL ELSE n.id=${eventId}::bigint END
    ORDER BY n.id DESC`.catch(error => {
    // Keep existing inboxes available during rollout before the comments migration.
    if (error.code === "P2010" && error.meta?.code === "42P01") return [];
    throw error;
  });
  return rows.filter(row => canDiscuss(user, row)).map(row => ({
    notificationId: row.notificationId, group: "letters", entityType: "letter_comment",
    entityId: row.id, version: row.event_version, url: commentUrl(row.letter_id, row.id),
    title: row.subject || "نامه دبیرخانه", serial: row.letterNo,
  }));
}

// Use actual unit assignments, including appointments through a role.
export async function isHrSupplyMember(db, userId) {
  const id = Number(userId);
  if (!Number.isSafeInteger(id) || id <= 0) return false;
  const units = await db.unit.findMany({
    where: { OR: [
      { users: { some: { userId: id } } },
      { roles: { some: { role: { users: { some: { userId: id } } } } } },
    ] },
    select: { name: true },
  });
  return units.some(({ name }) => name.replace(/ي/g, "ی").replace(/[\s\u200c]+/g, " ").trim() === "منابع انسانی و اداری");
}

export async function hrSupplyRecipients(db) {
  return db.user.findMany({
    where: {
      username: { in: ["marandi", "nouri"], mode: "insensitive" },
      isActive: true,
      OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
    },
    select: { id: true, name: true, username: true, email: true, department: true },
    orderBy: { username: "asc" },
  });
}

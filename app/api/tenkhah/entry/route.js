import { readPettyCashBalance } from "../../../../lib/pettyCashLimit";
import { prisma } from "../../../../lib/prisma";
import { isSessionExpired } from "../../../../lib/security";
export const runtime = "nodejs";

const json = (data, status = 200) => Response.json(data, { status });
const cookie = (request, name) => String(request.headers.get("cookie") || "").match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`))?.[1] || "";
async function userIdOf(request) { const sid=cookie(request,"ipm_session"); const session=sid&&await prisma.session.findUnique({where:{id:sid}}).catch(()=>null); if(session&&!isSessionExpired(session)) return session.userId; const raw=request.headers.get("x-user-id")||cookie(request,"user_id"); return process.env.NODE_ENV!=="production"&&/^\d+$/.test(raw) ? +raw : (process.env.NODE_ENV!=="production" ? 1 : null); }
const amount = (value) => { const raw=String(value??"").replace(/[۰-۹]/g,d=>"۰۱۲۳۴۵۶۷۸۹".indexOf(d)).replace(/[٠-٩]/g,d=>"٠١٢٣٤٥٦٧٨٩".indexOf(d)).replace(/[^\d]/g,""); return raw ? BigInt(raw) : 0n; };

export async function PATCH(request) {
  try {
    const userId = await userIdOf(request); if (!userId) return json({ error: "unauthorized" }, 401);
    const body = await request.json().catch(() => ({})); const entryId=Number(body.entryId);
    if (!entryId || !String(body.expenseDate||"").trim() || !String(body.budgetCode||"").trim() || amount(body.amount)<=0n) return json({ error: "invalid_input" },400);
    const result = await prisma.$transaction(async (tx) => {
      const owners = await tx.$queryRawUnsafe(`SELECT COALESCE(t.beneficiary_user_id,t.created_by_id) AS beneficiary FROM tenkhah_settlement_entries e JOIN tenkhah_settlements s ON s.id=e.settlement_id JOIN tenkhah_requests t ON t.id=s.tenkhah_request_id WHERE e.id=$1`, entryId);
      if (!owners.length) return "not_allowed";
      await tx.$executeRawUnsafe("SELECT pg_advisory_xact_lock($1)", Number(owners[0].beneficiary));
      const rows = await tx.$queryRawUnsafe(`SELECT s.created_by_id,s.current_assignee_user_id,s.status,e.amount,t.id AS request_id, (CASE WHEN t.status='charged' THEN COALESCE(t.charged_amount,0) ELSE 0 END)-COALESCE((SELECT SUM(x.amount) FROM tenkhah_settlements ss JOIN tenkhah_settlement_entries x ON x.settlement_id=ss.id WHERE ss.tenkhah_request_id=t.id),0) AS request_available FROM tenkhah_settlement_entries e JOIN tenkhah_settlements s ON s.id=e.settlement_id JOIN tenkhah_requests t ON t.id=s.tenkhah_request_id WHERE e.id=$1 FOR UPDATE OF e,s,t`,entryId);
      const row=rows[0]; if(!row || row.status!=="pending" || (+row.created_by_id!==userId && +row.current_assignee_user_id!==userId)) return "not_allowed";
      const delta = amount(body.amount)-BigInt(row.amount);
      const balance = await readPettyCashBalance(Number(owners[0].beneficiary), tx);
      if (delta > 0n && (delta > BigInt(balance.unregisteredBalance) || delta > BigInt(row.request_available))) return "petty_cash_balance_exceeded";
      await tx.$executeRawUnsafe(`UPDATE tenkhah_settlement_entries SET expense_date=$1,description=$2,budget_code=$3,amount=$4::bigint,file_name=$5,file_url=$6 WHERE id=$7`,String(body.expenseDate),String(body.description||""),String(body.budgetCode),String(amount(body.amount)),body.fileName||null,body.fileUrl||null,entryId);
      return null;
    });
    if (result) return json({ error:result },result === "not_allowed" ? 403 : 400);
    return json({ ok:true });
  } catch (error) { return json({ error:"internal_error",message:String(error?.message||error) },500); }
}

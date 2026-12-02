import { NextResponse } from "next/server";
import { requireActiveStaff } from "@/lib/server/admin-audit";
import { uuidPattern } from "@/lib/booking/reservation-edit";

export async function PATCH(request: Request) {
  const json = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
  try {
    const staff = await requireActiveStaff();
    if (!staff) return json({ message: "Sign in as an active administrator." }, 401);
    if (staff.staffUser.role !== "admin") return json({ message: "Only administrators can archive or restore records." }, 403);
    const body = await request.json().catch(() => null);
    if (!body || !["reservation", "reschedule", "ocular"].includes(body.recordType) || typeof body.recordId !== "string" || !uuidPattern.test(body.recordId)
      || typeof body.archive !== "boolean" || typeof body.reason !== "string" || body.reason.trim().length < 3 || body.reason.length > 500
      || !(body.expectedArchivedAt === null || typeof body.expectedArchivedAt === "string" && Number.isFinite(Date.parse(body.expectedArchivedAt)))) {
      return json({ message: "Choose a record and enter a reason between 3 and 500 characters." }, 400);
    }
    const { data, error } = await staff.supabase.rpc("set_admin_record_archived", { p_type: body.recordType, p_id: body.recordId,
      p_archive: body.archive, p_reason: body.reason.trim(), p_expected_archived_at: body.expectedArchivedAt });
    if (error) {
      const status = error.code === "42501" ? 403 : error.code === "40001" ? 409 : error.code === "P0002" ? 404 : error.code === "22023" ? 400 : 503;
      return json({ message: status === 503 ? "Record archiving is unavailable. Apply admin-record-archival-migration.sql and retry." : error.message }, status);
    }
    return json({ success: true, record: data, message: body.archive ? "Record archived. Its history and billing records are retained." : "Record restored. It is excluded from automatic archiving." });
  } catch { return json({ message: "Unable to update the record archive. Please retry." }, 503); }
}

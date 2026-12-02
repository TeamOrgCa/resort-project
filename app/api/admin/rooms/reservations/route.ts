import { NextResponse } from "next/server";
import { requireActiveStaff } from "@/lib/server/admin-audit";
import { staffHasPermission } from "@/lib/server/role-permissions";
import { createAdminClient } from "@/lib/supabase/admin";
import { uuidPattern } from "@/lib/booking/reservation-edit";
import { fetchAllPages } from "@/lib/server/fetch-all-pages";
import { loadReservationGuestNames } from "@/lib/booking/reservation-guest-names";

export async function GET(request: Request) {
  const json = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: { "Cache-Control": "private, no-store" } });
  try {
    const staff = await requireActiveStaff();
    if (!staff) return json({ message: "Sign in as active resort staff." }, 401);
    const permissions = await Promise.all((["rooms", "room_operations", "create_reservation"] as const).map(permission => staffHasPermission(staff.supabase, staff.staffUser.role, permission)));
    if (permissions.some(allowed => !allowed)) return json({ message: "Room operation and reservation creation permissions are required." }, 403);
    const id = new URL(request.url).searchParams.get("roomId") ?? "";
    if (!uuidPattern.test(id)) return json({ message: "Select a valid room." }, 400);
    const db = createAdminClient();
    const { data: room, error } = await db.from("physical_rooms").select("room_id,is_active,private_swimming_only").eq("room_id", id).maybeSingle();
    if (error) throw error;
    if (!room?.is_active) return json({ message: "Select an active room." }, 404);
    const now = new Date().toISOString();
    const [reservations, assignments] = await Promise.all([
      fetchAllPages((from, to) => {
        let query = db.from("reservations").select("reservation_id,reference_number,guest_id,walk_in_guest_id,commercial_type,room_pricing,status,start_datetime,end_datetime")
          .in("status", ["pending", "payment_submitted", "confirmed"]).is("checked_out_at", null).gt("end_datetime", now)
          .or(`status.neq.pending,payment_deadline_at.is.null,payment_deadline_at.gt.${now}`);
        if (room.private_swimming_only) query = query.eq("commercial_type", "private_swimming").eq("room_pricing", false);
        return query.order("start_datetime").order("reservation_id").range(from, to);
      }),
      fetchAllPages((from, to) => db.from("room_assignments").select("assignment_id,reservation_id").eq("room_id", id).in("state", ["reserved", "occupied"]).order("assignment_id").range(from, to)),
    ]);
    const assigned = new Set(assignments.map(row => row.reservation_id));
    const available = reservations.filter(row => !assigned.has(row.reservation_id));
    const names = await loadReservationGuestNames(db, available);
    return json({ reservations: available.map(row => ({ reservation_id: row.reservation_id, reference_number: row.reference_number,
      guest_name: names[row.reservation_id], commercial_type: row.commercial_type, status: row.status, start_datetime: row.start_datetime, end_datetime: row.end_datetime })) });
  } catch { return json({ message: "Unable to load existing reservations. Please retry." }, 503); }
}

import { NextResponse } from "next/server";
import { requireAdminStaff } from "@/lib/server/admin-audit";
import { createAdminClient } from "@/lib/supabase/admin";
import { parseRoomDurations } from "@/lib/booking/room-durations";

const migrationMessage = "Apply docs/room-booking-durations-migration.sql, then reload room durations.";

export async function GET() {
  if (!await requireAdminStaff()) return NextResponse.json({ message: "Admin access required." }, { status: 403 });
  const { data, error } = await createAdminClient().from("room_guest_durations").select("hours,version").eq("singleton", true).single();
  if (error || !data || !parseRoomDurations(data.hours)) return NextResponse.json({ message: migrationMessage }, { status: 503 });
  return NextResponse.json({ durations: data.hours, version: data.version }, { headers: { "Cache-Control": "no-store" } });
}

export async function POST(request: Request) {
  const staff = await requireAdminStaff();
  if (!staff) return NextResponse.json({ message: "Admin access required." }, { status: 403 });
  const body = await request.json().catch(() => null), durations = parseRoomDurations(body?.durations);
  if (!durations || !Number.isSafeInteger(body?.expectedVersion) || body.expectedVersion < 1) {
    return NextResponse.json({ message: "Select at least one duration using whole hours from 3 to 24." }, { status: 400 });
  }
  const { data, error } = await createAdminClient().rpc("room_save_guest_durations", {
    p_staff: staff.staffUser.id, p_version: body.expectedVersion, p_hours: durations,
  });
  if (error) return NextResponse.json({ message: ["PGRST202", "42P01", "42883", "42703"].includes(error.code) ? migrationMessage : error.message },
    { status: error.code === "40001" ? 409 : error.code === "42501" ? 403 : error.code === "22023" ? 400 : 503 });
  return NextResponse.json({ durations: data.hours, version: data.version, message: "Room durations saved. Existing bookings keep their stays and prices." });
}

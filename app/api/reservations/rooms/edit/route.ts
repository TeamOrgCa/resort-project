import { createHash } from "node:crypto";
import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { uuidPattern } from "@/lib/booking/reservation-edit";
import { guestRoomEditPreview, parseGuestRoomEdit, type GuestRoomEditDetail } from "@/lib/booking/guest-room-edit";
import { createNotifications, NOTIFICATION_AUDIENCES } from "@/lib/notifications";
import { emailUpdatedBillingStatement } from "@/lib/server/billing-email";

const migrationMessage = "Room booking editing needs docs/room-guest-edit-migration.sql. Contact the resort administrator.";
async function ownedDetail(request: Request) {
  const id = new URL(request.url).searchParams.get("reservationId") ?? "";
  if (!uuidPattern.test(id)) return { error: NextResponse.json({ message: "Choose a valid reservation." }, { status: 400 }) };
  const client = await createClient(), { data: { user }, error } = await client.auth.getUser();
  if (error || !user) return { error: NextResponse.json({ message: "Sign in to edit your booking." }, { status: 401 }) };
  const owner = await client.from("reservations").select("reservation_id").eq("reservation_id", id).eq("guest_id", user.id).maybeSingle();
  if (owner.error) throw new Error("Unable to verify your booking. Please retry.");
  if (!owner.data) return { error: NextResponse.json({ message: "Booking not found for this account." }, { status: 403 }) };
  const { data, error: loadError } = await createAdminClient().rpc("room_guest_edit_detail", { p_reservation: id, p_guest: user.id });
  if (loadError || !data) return { error: NextResponse.json({ message: loadError && ["PGRST202", "42883", "42703"].includes(loadError.code) ? migrationMessage : loadError?.message ?? "Unable to load your room booking." }, { status: loadError?.code === "42501" ? 403 : 503 }) };
  const { snapshot, ...publicDetail } = data;
  const version = createHash("sha256").update(JSON.stringify(snapshot)).digest("hex");
  return { id, user, snapshot, detail: { ...publicDetail, version } as GuestRoomEditDetail };
}

export async function GET(request: Request) {
  try {
    const result = await ownedDetail(request);
    return result.error ?? NextResponse.json(result.detail, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) { return NextResponse.json({ message: error instanceof Error ? error.message : "Unable to load your room booking." }, { status: 503 }); }
}

export async function POST(request: Request) {
  const edit = parseGuestRoomEdit(await request.json().catch(() => null));
  if (!edit) return NextResponse.json({ message: "Choose valid rooms, guest counts and services, then review the total." }, { status: 400 });
  try {
    const result = await ownedDetail(request);
    if (result.error) return result.error;
    const { detail, id, user, snapshot } = result;
    if (detail.lockedReason) return NextResponse.json({ message: detail.lockedReason }, { status: 409 });
    if (edit.version !== detail.version) return NextResponse.json({ message: "This booking changed. Reload before saving." }, { status: 409 });
    let quote;
    try { quote = guestRoomEditPreview(detail, edit.rooms, edit.services); }
    catch (error) { return NextResponse.json({ message: error instanceof Error ? error.message : "Review your rooms and services." }, { status: 409 }); }
    if (Math.abs(quote.total - edit.expectedTotal) > 0.001) return NextResponse.json({ message: "The bill changed. Reload and review the total." }, { status: 409 });
    const { data, error } = await createAdminClient().rpc("edit_guest_room_accommodation", {
      p_reservation: id, p_guest: user.id, p_expected: snapshot, p_rooms: edit.rooms, p_services: edit.services, p_expected_total: edit.expectedTotal,
    });
    if (error) return NextResponse.json({ message: ["PGRST202", "42883", "42703"].includes(error.code) ? migrationMessage : error.message },
      { status: error.code === "42501" ? 403 : ["40001", "23P01", "23505"].includes(error.code) ? 409 : ["22023", "22P02", "23514"].includes(error.code) ? 400 : 503 });
    try { await createNotifications({ actorId: user.id, guestId: user.id, staffRoles: NOTIFICATION_AUDIENCES.reservation,
      title: "Room booking updated", message: `${detail.reservation.reference_number}: rooms, occupants or services updated. Remaining balance: PHP ${Number(data.remainingBalance).toFixed(2)}.`,
      entityType: "reservation", entityId: id, guestActionUrl: "/manage", staffActionUrl: "/admin/rooms" }); } catch { /* The audited booking has committed. */ }
    let billingEmail;
    try { billingEmail = await emailUpdatedBillingStatement(id, Number(data.totalAmount)); }
    catch { billingEmail = { sent: false, error: "Unable to deliver the updated billing statement." }; }
    return NextResponse.json({ success: true, ...data, billingEmail, message: `Room booking updated. Your bill and remaining balance have been recalculated.${billingEmail.sent ? " Updated billing statement emailed." : ""}` });
  } catch (error) { return NextResponse.json({ message: error instanceof Error ? error.message : "Unable to update your room booking." }, { status: 503 }); }
}

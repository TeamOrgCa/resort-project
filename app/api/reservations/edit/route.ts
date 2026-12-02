import { serviceQuantityError } from "@/lib/booking/service-quantity";
import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { loadReservationEditor } from "@/lib/server/reservation-editor";
import { previewReservationEdit, serviceSelectionsChanged, uuidPattern } from "@/lib/booking/reservation-edit";
import { guestEditRestriction, parseGuestBookingEdit, type GuestEditDetail } from "@/lib/booking/guest-edit";
import { createNotifications, NOTIFICATION_AUDIENCES } from "@/lib/notifications";
import { emailUpdatedBillingStatement } from "@/lib/server/billing-email";
import { swimmingRoomsQuote, swimmingRoomsChanged } from "@/lib/booking/swimming-rooms";
import { GET as getRoomEdit, POST as postRoomEdit } from "@/app/api/reservations/rooms/edit/route";

async function ownedDetail(request: Request) {
  const id = new URL(request.url).searchParams.get("reservationId") ?? "";
  if (!uuidPattern.test(id)) return { error: NextResponse.json({ message: "Choose a valid reservation." }, { status: 400 }) };
  const client = await createClient();
  const { data: { user }, error } = await client.auth.getUser();
  if (error || !user) return { error: NextResponse.json({ message: "Sign in to edit your booking." }, { status: 401 }) };
  const owner = await client.from("reservations").select("reservation_id,commercial_type,room_pricing").eq("reservation_id", id).eq("guest_id", user.id).maybeSingle();
  if (owner.error) return { error: NextResponse.json({ message: "Unable to verify your booking. Please retry." }, { status: 503 }) };
  if (!owner.data) return { error: NextResponse.json({ message: "Booking not found for this account." }, { status: 403 }) };
  if (owner.data.room_pricing || owner.data.commercial_type === "room_accommodation") return { roomAccommodation: true as const };
  const loaded = await loadReservationEditor(id, { allowSwimmingRooms: true });
  if (!loaded || loaded.reservation.guest_id !== user.id) return { error: NextResponse.json({ message: "Booking not found." }, { status: 404 }) };
  const refunds = await createAdminClient().from("refund_requests").select("refund_id").eq("reservation_id", id).in("status", ["pending", "reviewed", "approved", "payout_submitted"]).limit(1);
  if (refunds.error) throw new Error("Unable to check open refunds. Please retry.");
  const lockedReason = loaded.lockedReason ?? (refunds.data?.length ? "Resolve the open refund before editing this booking." : null);
  const detail: GuestEditDetail = { reservation: loaded.reservation, services: loaded.services,
    units: loaded.units, catalogUnits: loaded.reservation.commercial_type === "room_accommodation" || loaded.reservation.room_pricing ? loaded.catalogUnits : undefined,
    canChangeAccommodation: false,
    additionalRooms: loaded.additionalRooms,
    canChangeRooms: !lockedReason && loaded.canChangeDetails && !loaded.reservation.room_pricing && ["private_swimming", "public_swimming"].includes(loaded.reservation.commercial_type ?? "private_swimming"),
    catalogServices: loaded.catalogServices.filter(service => service.is_active || loaded.services.some(old => old.service_id === service.service_id)),
    bill: loaded.bill, packageRates: loaded.packageRates, version: loaded.version, lockedReason,
    canChangeGuests: !lockedReason && loaded.canChangeDetails,
    canReduceServices: !lockedReason && loaded.canChangeDetails && loaded.bill.paid_amount < loaded.bill.total_amount };
  return { id, user, loaded, detail };
}

export async function GET(request: Request) {
  try {
    const result = await ownedDetail(request);
    if (result.error) return result.error;
    if (result.roomAccommodation) return getRoomEdit(request);
    return NextResponse.json(result.detail, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) { return NextResponse.json({ message: error instanceof Error ? error.message : "Unable to load this booking." }, { status: 503 }); }
}

export async function POST(request: Request) {
  const input = await request.json().catch(() => null);
  try {
    const result = await ownedDetail(request);
    if (result.error) return result.error;
    if (result.roomAccommodation) return postRoomEdit(new Request(request.url, { method: "POST", headers: request.headers, body: JSON.stringify(input) }));
    const edit = parseGuestBookingEdit(input);
    if (!edit) return NextResponse.json({ message: "Enter valid guest counts and service quantities, then review the total." }, { status: 400 });
    const { detail, loaded, user, id } = result;
    if (edit.version !== detail.version) return NextResponse.json({ message: "This booking changed. Reload it before saving." }, { status: 409 });
    const restriction = guestEditRestriction(detail, edit);
    if (restriction) return NextResponse.json({ message: restriction }, { status: 409 });
    const r = detail.reservation;
    const quantityError = serviceQuantityError(edit.services, detail.catalogServices, detail.services);
    if (quantityError) return NextResponse.json({ message: quantityError }, { status: 400 });
    const preview = previewReservationEdit(r, detail.bill, detail.services, detail.catalogServices,
      { ...edit, bookingMode: r.booking_mode, startDatetime: r.start_datetime, endDatetime: r.end_datetime }, detail.packageRates);
    let roomDelta = 0;
    const roomsChanged = edit.swimmingRooms !== undefined && swimmingRoomsChanged(detail.additionalRooms ?? [], edit.swimmingRooms);
    if (roomsChanged) {
      const { data: catalog, error } = await createAdminClient().rpc("swimming_room_edit_catalog", { p_reservation: id });
      if (error || !catalog) return NextResponse.json({ message: "Unable to check room availability. Apply swimming-guest-room-edit-migration.sql and retry." }, { status: 503 });
      try {
        const quote = swimmingRoomsQuote(catalog, edit.swimmingRooms!, r.start_datetime, r.end_datetime, r.commercial_type !== "public_swimming", edit.adultCount + edit.childCount, detail.additionalRooms);
        roomDelta = quote.total - (detail.additionalRooms ?? []).reduce((sum, room) => sum + Number(room.unitPrice ?? 0), 0);
      } catch (error) { return NextResponse.json({ message: error instanceof Error ? error.message : "Review your room choices." }, { status: 409 }); }
    }
    if (Math.abs(preview.total + roomDelta - edit.expectedTotal) > 0.001) return NextResponse.json({ message: "The bill changed. Reload and review the new total." }, { status: 409 });
    if (r.commercial_type !== "public_swimming" && edit.adultCount + edit.childCount === r.adult_count + r.child_count) { edit.adultCount = r.adult_count; edit.childCount = r.child_count; }
    const { data, error } = await createAdminClient().rpc(roomsChanged ? "edit_guest_swimming_rooms" : r.commercial_type === "public_swimming" ? "public_edit_booking" : preview.hasDiscount ? "edit_guest_reservation_bill_with_discount" : "edit_guest_reservation_bill", { p_reservation: id, p_guest: user.id,
      ...(roomsChanged ? { p_rooms: edit.swimmingRooms, p_expected_final: edit.expectedTotal } : {}),
      p_expected: loaded.snapshot, p_patch: { adultCount: edit.adultCount, childCount: edit.childCount, ...(edit.unitId !== undefined ? { unitId: edit.unitId } : {}), services: edit.services, packageDelta: preview.packageDelta, expectedTotal: preview.interimTotal } });
    if (error) {
      const missing = ["PGRST202", "42883"].includes(error.code);
      return NextResponse.json({ message: missing ? roomsChanged ? "Room editing needs swimming-guest-room-edit-migration.sql. Contact the resort administrator." : "Booking editing needs the guest-booking-edit migration. Contact the resort administrator." : error.message },
        { status: missing ? 503 : error.code === "42501" ? 403 : ["40001", "23505"].includes(error.code) ? 409 : error.code === "22023" ? 400 : 503 });
    }
    try {
      await createNotifications({ actorId: user.id, guestId: user.id, staffRoles: NOTIFICATION_AUDIENCES.reservation,
        title: "Booking updated", message: `Guest counts, rooms or services for ${r.reference_number} were updated. Remaining balance: PHP ${Number(data.remainingBalance).toFixed(2)}.`,
        entityType: "reservation", entityId: id, guestActionUrl: "/manage", staffActionUrl: "/admin/reservations" });
    } catch { /* The audited bill is committed; notification delivery must not prompt duplicate saves. */ }
    const originalUnit = detail.units?.length === 1 && detail.units[0].quantity === 1 ? detail.units[0].unit_id : null;
    const billChanged = (edit.unitId !== undefined && edit.unitId !== originalUnit) || r.adult_count !== edit.adultCount || r.child_count !== edit.childCount
      || roomsChanged || serviceSelectionsChanged(detail.services, edit.services) || Number(data.totalAmount) !== Number(detail.bill.total_amount);
    const billingEmail = billChanged ? await emailUpdatedBillingStatement(id, Number(data.totalAmount)) : undefined;
    const emailMessage = billingEmail ? (billingEmail.sent ? " Updated billing statement emailed." : ` Updated billing statement was not emailed. ${billingEmail.error ?? "Check email delivery settings."}`) : "";
    return NextResponse.json({ success: true, ...data, billingEmail,
      services: data.services?.map((service: { serviceId: string }) => ({ ...service, billingType: loaded.services.find(old => old.service_id === service.serviceId)?.billing_type ?? loaded.catalogServices.find(listed => listed.service_id === service.serviceId)?.billing_type ?? "quantity" })),
      message: `Booking updated. Your total and remaining balance have been recalculated.${emailMessage}` });
  } catch (error) { return NextResponse.json({ message: error instanceof Error ? error.message : "Unable to update this booking." }, { status: 503 }); }
}

import { calculateBookingDiscount, savedPromo, type DiscountState } from "./discounts";
import { serviceQuantityError } from "@/lib/booking/service-quantity";
import { DEFAULT_PACKAGE_TIMES, type PackageTimes } from "./package-times";
import { isValidGuestCounts } from "@/lib/booking/guest-count";
import { validateBookingWindow, type BookingMode } from "@/lib/booking/policy";
import { computeBookingPricing } from "@/lib/booking/pricing";
import type { PackageRates } from "@/lib/booking/package-rates";
import { manilaDateKey } from "@/lib/booking/manila-date";
import { rescheduleNoticeFee } from "@/lib/booking/reschedule-charge-policy";

export const uuidPattern = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;
export type ServiceChoice = { serviceId: string; quantity: number };
export type ReservationEdit = {
  bookingMode: BookingMode; startDatetime: string; endDatetime: string;
  adultCount: number; childCount: number; unitId: string | null;
  specialRequests: string; services: ServiceChoice[]; reason: string;
  version: string; expectedTotal: number;
  lateRescheduleAcknowledged?: boolean;
};
export type EditableReservation = {
  swimming_room_choices?: { classificationId: string; quantity: number; pricingVersion: number }[] | null;
  public_type_id?: string | null;
  public_pricing_snapshot?: { adult_rate: number; child_rate: number } | null;
  public_admission_amount?: number | null;
  room_pricing?: boolean;
  commercial_type?: "private_swimming" | "public_swimming" | "room_accommodation";
  reservation_id: string; reference_number: string; status: string; booking_mode: BookingMode;
  start_datetime: string; end_datetime: string; adult_count: number; child_count: number;
  special_requests: string | null; updated_at: string; payment_deadline_at: string | null;
  guest_id: string | null; walk_in_guest_id: string | null; booking_type: string;
  package_rate_version: number | null;
  checked_in_at?: string | null;
  checked_out_at?: string | null;
};
export type SelectedService = { service_id: string; quantity: number; price_at_time: number; billing_type?: "quantity" | "duration" | "person" | "fixed" };
export type SelectedUnit = { unit_id: string; quantity: number; price_per_night: number };
export type CatalogService = { max_quantity?: number; billing_type?: "quantity" | "duration" | "person" | "fixed"; service_id: string; name: string; price: number; is_active: boolean };
export type CatalogUnit = { unit_id: string; name: string; base_price: number; is_active: boolean; archived_at: string | null };
export type Bill = DiscountState & { total_amount: number; paid_amount: number; status: string };
export type EditDetail = {
  reservation: EditableReservation; guest: { first_name: string; last_name: string; email: string | null; phone_number: string | null } | null;
  services: SelectedService[]; units: SelectedUnit[]; catalogServices: CatalogService[]; catalogUnits: CatalogUnit[];
  bill: Bill; version: string; canEdit: boolean; canChangeDetails: boolean; lockedReason: string | null;
  packageRates: PackageRates | null; packageTimes?: PackageTimes;
  canManageDiscount?: boolean;
  canApproveLateReschedule?: boolean;
  canRescheduleException?: boolean;
  canReduceServices?: boolean;
  canChangeAccommodation?: boolean;
};
export const moneyRound = (n: number) => Math.round(n * 100) / 100;

export function serviceSelectionsChanged(before: SelectedService[], after: ServiceChoice[]) {
  const quantities = new Map(before.map(service => [service.service_id.toLowerCase(), Number(service.quantity)]));
  return before.length !== after.length || after.some(service => quantities.get(service.serviceId.toLowerCase()) !== service.quantity);
}

export function moveReservationToDate(reservation: Pick<EditableReservation, "start_datetime" | "end_datetime">, date: string) {
  const delta = Date.parse(`${date}T00:00:00Z`) - Date.parse(`${manilaDateKey(reservation.start_datetime)}T00:00:00Z`);
  return {
    startDatetime: new Date(Date.parse(reservation.start_datetime) + delta).toISOString(),
    endDatetime: new Date(Date.parse(reservation.end_datetime) + delta).toISOString(),
  };
}

export function bookedPackageChangeReason(reservation: EditableReservation, edit: Pick<ReservationEdit, "bookingMode" | "startDatetime" | "endDatetime">): string | null {
  if (edit.bookingMode !== (reservation.booking_mode ?? "day")) return "The booked package cannot be changed. Choose another available date for the same package.";
  const startShift = Date.parse(edit.startDatetime) - Date.parse(reservation.start_datetime);
  const endShift = Date.parse(edit.endDatetime) - Date.parse(reservation.end_datetime);
  if (startShift % 86_400_000 !== 0 || endShift !== startShift) {
    return "Keep the booked package's original start time and duration. Only the reservation date may change.";
  }
  return null;
}

export function parseReservationEdit(value: unknown): ReservationEdit | null {
  if (!value || typeof value !== "object") return null;
  const b = value as ReservationEdit;
  if (!["day", "night", "whole_day", "custom"].includes(b.bookingMode) ||
    typeof b.startDatetime !== "string" || typeof b.endDatetime !== "string" ||
    !Number.isFinite(Date.parse(b.startDatetime)) || !Number.isFinite(Date.parse(b.endDatetime)) ||
    !isValidGuestCounts(b.adultCount, b.childCount) ||
    (b.unitId !== null && (typeof b.unitId !== "string" || !uuidPattern.test(b.unitId))) ||
    typeof b.specialRequests !== "string" || b.specialRequests.length > 5000 ||
    typeof b.reason !== "string" || !b.reason.trim() || b.reason.length > 1000 ||
    typeof b.version !== "string" || !/^[a-f0-9]{64}$/.test(b.version) ||
    !Number.isFinite(b.expectedTotal) || b.expectedTotal < 0 ||
    !Array.isArray(b.services) || b.services.length > 100) return null;
  const seen = new Set<string>();
  for (const s of b.services) {
    if (!s || typeof s.serviceId !== "string" || !uuidPattern.test(s.serviceId) ||
      !Number.isSafeInteger(s.quantity) || s.quantity < 1 || s.quantity > 10000 || seen.has(s.serviceId.toLowerCase())) return null;
    seen.add(s.serviceId.toLowerCase());
  }
  return { bookingMode: b.bookingMode, adultCount: b.adultCount, childCount: b.childCount,
    version: b.version, expectedTotal: moneyRound(b.expectedTotal),
    startDatetime: new Date(b.startDatetime).toISOString(), endDatetime: new Date(b.endDatetime).toISOString(),
    unitId: b.unitId?.toLowerCase() ?? null, services: b.services.map(s => ({ serviceId: s.serviceId.toLowerCase(), quantity: s.quantity })),
    specialRequests: b.specialRequests.trim(), reason: b.reason.trim(), lateRescheduleAcknowledged: b.lateRescheduleAcknowledged === true };
}

export function reservationEditAccess(r: EditableReservation, pendingPayment: boolean, pendingReschedule: boolean, now = Date.now()) {
  let lockedReason: string | null = null;
  if (!["pending", "confirmed"].includes(r.status)) lockedReason = "Only pending or confirmed reservations can be edited.";
  else if (r.status === "pending" && r.payment_deadline_at && Date.parse(r.payment_deadline_at) <= now) lockedReason = "This reservation's payment hold has expired.";
  else if (Date.parse(r.end_datetime) <= now && (!r.checked_in_at || r.checked_out_at)) lockedReason = "This stay has ended. Reservation details are read-only.";
  else if (r.checked_out_at) lockedReason = "This stay has completed. Reservation details are read-only.";
  else if (pendingPayment) lockedReason = "Finish reviewing the pending payment before editing this reservation.";
  else if (pendingReschedule) lockedReason = "Resolve the pending reschedule request before editing this reservation.";
  return { lockedReason, canChangeDetails: !lockedReason && !r.checked_in_at && Date.parse(r.start_datetime) > now };
}

export function detailsChanged(r: EditableReservation, edit: ReservationEdit) {
  return r.booking_mode !== edit.bookingMode || Date.parse(r.start_datetime) !== Date.parse(edit.startDatetime) ||
    Date.parse(r.end_datetime) !== Date.parse(edit.endDatetime) || r.adult_count + r.child_count !== edit.adultCount + edit.childCount;
}

export function validateEditWindow(edit: ReservationEdit, times: PackageTimes = DEFAULT_PACKAGE_TIMES, original?: EditableReservation) {
  // Historical bookings retain their actual clocks, including older imported
  // windows that did not exactly match the catalog's original fixed times.
  if (original && !bookedPackageChangeReason(original, edit)) {
    const durationHours = (Date.parse(edit.endDatetime) - Date.parse(edit.startDatetime)) / 3600000;
    if (durationHours > 0 && durationHours <= 366 * 24) return { valid: true, durationHours };
  }
  const clock = (v: string) => new Date(Date.parse(v) + 8 * 3600000).toISOString().slice(11, 16);
  const inputs = { ...edit, customStartTime: clock(edit.startDatetime), customEndTime: clock(edit.endDatetime) };
  const first = validateBookingWindow({ ...inputs, wholeDayVariant: "day_to_night" }, times);
  return first.valid || edit.bookingMode !== "whole_day" ? first : validateBookingWindow({ ...inputs, wholeDayVariant: "night_to_day" }, times);
}

// Apply the package difference to the recorded bill. This retains historical
// discounts, reschedule fees and negotiated charges, including on service-only edits.
export function previewReservationEdit(r: EditableReservation, bill: Bill, existing: SelectedService[], catalog: CatalogService[], edit: Pick<ReservationEdit, "bookingMode" | "startDatetime" | "endDatetime" | "adultCount" | "childCount" | "services">, rates: PackageRates | null, now = Date.now()) {
  const quantityError = serviceQuantityError(edit.services, catalog, existing);
  if (quantityError) throw new Error(quantityError);
  if (r.commercial_type === "public_swimming" && !r.room_pricing) {
    if (!r.public_pricing_snapshot) throw new Error("The booked public admission rates are missing.");
    const admission = moneyRound(edit.adultCount * Number(r.public_pricing_snapshot.adult_rate) + edit.childCount * Number(r.public_pricing_snapshot.child_rate));
    const packageDelta = admission - Number(r.public_admission_amount ?? 0);
    const oldServices = existing.reduce((sum, s) => sum + s.quantity * Number(s.price_at_time), 0);
    const servicesTotal = moneyRound(edit.services.reduce((sum, s) => {
      const previous = existing.find(old => old.service_id === s.serviceId), listed = catalog.find(c => c.service_id === s.serviceId);
      if (!previous && (!listed || !listed.is_active)) throw new Error("A selected service is unavailable.");
      return sum + s.quantity * Number(previous?.price_at_time ?? listed!.price);
    }, 0));
    const discount = calculateBookingDiscount(admission, edit.adultCount + edit.childCount, Number(bill.discount_eligible_guests ?? 0), savedPromo(bill));
    const rescheduleFee = Date.parse(r.start_datetime) !== Date.parse(edit.startDatetime) ? rescheduleNoticeFee(r.start_datetime, now) : 0;
    const interimTotal = moneyRound(Number(bill.total_amount) + packageDelta + servicesTotal - oldServices + rescheduleFee);
    const total = moneyRound(interimTotal + Number(bill.discount_amount ?? 0) - discount.amount);
    return { interimTotal, hasDiscount: true, discountAmount: discount.amount, packageDelta, rescheduleFee, dateRateAdjustment: 0, servicesTotal, total,
      paid: Number(bill.paid_amount), balance: moneyRound(Math.max(0, total - Number(bill.paid_amount))), overpaid: moneyRound(Math.max(0, Number(bill.paid_amount) - total)) };
  }
  if (!rates) throw new Error("The booked private package rates are missing. Reload the reservation.");
  const priceInput = { bookingMode: r.booking_mode ?? "day", startDatetime: r.start_datetime, endDatetime: r.end_datetime, adultCount: r.adult_count, childCount: r.child_count };
  const changed = priceInput.bookingMode !== edit.bookingMode || Date.parse(priceInput.startDatetime) !== Date.parse(edit.startDatetime) ||
    Date.parse(priceInput.endDatetime) !== Date.parse(edit.endDatetime) || priceInput.adultCount !== edit.adultCount || priceInput.childCount !== edit.childCount;
  const rescheduled = Date.parse(r.start_datetime) !== Date.parse(edit.startDatetime) || Date.parse(r.end_datetime) !== Date.parse(edit.endDatetime);
  const countDelta = changed ? moneyRound(computeBookingPricing({ ...priceInput, adultCount: edit.adultCount, childCount: edit.childCount }, rates).total - computeBookingPricing(priceInput, rates).total) : 0;
  const dateDelta = rescheduled ? Math.max(0, moneyRound(computeBookingPricing({ ...edit, servicesTotal: 0 }, rates).total - computeBookingPricing({ ...priceInput, adultCount: edit.adultCount, childCount: edit.childCount }, rates).total)) : 0;
  const packageDelta = countDelta + dateDelta;
  const rescheduleFee = rescheduled ? rescheduleNoticeFee(r.start_datetime, now) : 0;
  const oldServices = existing.reduce((sum, s) => sum + s.quantity * Number(s.price_at_time), 0);
  const newServices = edit.services.reduce((sum, s) => {
    const old = existing.find(e => e.service_id === s.serviceId);
    const listed = catalog.find(e => e.service_id === s.serviceId);
    if (!old && (!listed || !listed.is_active)) throw new Error("A selected service is no longer available. Reload the reservation.");
    return sum + s.quantity * Number(old?.price_at_time ?? listed!.price);
  }, 0);
  const interimTotal = moneyRound(Number(bill.total_amount) + packageDelta + rescheduleFee + newServices - oldServices);
  const hasDiscount = Boolean(bill.discount_amount || bill.discount_eligible_guests || bill.discount_promo_code);
  const discount = hasDiscount ? calculateBookingDiscount(computeBookingPricing({ ...edit, servicesTotal: 0 }, rates).packageRate, edit.adultCount + edit.childCount, Number(bill.discount_eligible_guests ?? 0), savedPromo(bill)) : null;
  const total = moneyRound(interimTotal + (discount ? Number(bill.discount_amount ?? 0) - discount.amount : 0));
  return { interimTotal, hasDiscount, discountAmount: discount?.amount ?? 0, packageDelta, rescheduleFee, dateRateAdjustment: dateDelta, servicesTotal: moneyRound(newServices), total,
    paid: Number(bill.paid_amount), balance: moneyRound(Math.max(0, total - Number(bill.paid_amount))),
    overpaid: moneyRound(Math.max(0, Number(bill.paid_amount) - total)) };
}

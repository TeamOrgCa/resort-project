"use client";

import { lockBodyScroll } from "@/lib/ui/body-scroll-lock";
import PromoCodeInput from "@/components/booking/PromoCodeInput";
import PublicSwimmingForm from "@/components/booking/PublicSwimmingForm";
import CatalogDialog from "@/components/admin/catalog/CatalogDialog";
import RoomActionDialog from "@/components/admin/rooms/RoomActionDialog";
import type { RoomDashboard } from "@/lib/rooms/types";
import type { PromoQuote } from "@/lib/booking/discounts";
import { advanceBookingIssue } from "@/lib/booking/advance-window";

import { serviceQuantityError, serviceQuantityLimit } from "@/lib/booking/service-quantity";
import { serviceBilling } from "@/lib/booking/service-billing";

import { AdminCardsSkeleton } from "@/components/admin/AdminSkeletons";

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { usePortalTarget } from "@/lib/use-portal-target";
import { useReservationFormGuard } from "@/components/booking/use-reservation-form-guard";
import { createClient } from "@/lib/supabase/client";
import { DEFAULT_PACKAGE_TIMES, formatPackageTimeSlot, packageTimesLabel } from "@/lib/booking/package-times";
import { buildBookingWindow, toIsoLocalDay, type BookingMode, type WholeDayVariant } from "@/lib/booking/policy";
import { usePackageRates } from "@/lib/booking/use-package-rates";
import { useBookingAvailability } from "@/lib/booking/use-booking-availability";
import { computeBookingPricing } from "@/lib/booking/pricing";
import { MAX_GUESTS, isValidGuestCounts } from "@/lib/booking/guest-count";
import { maintenanceOverlaps } from "@/lib/booking/maintenance";
import { isWindowAvailable } from "@/lib/booking/availability";
import { isStaffBookingWindowAllowed, STAFF_BOOKING_WINDOW_MESSAGE } from "@/lib/booking/start-time";
import { formatManilaDateTime, manilaDateKey } from "@/lib/booking/manila-date";
import { useActionConfirmation } from "@/components/ui/use-action-confirmation";
import BookingDateCalendar from "@/components/booking/BookingDateCalendar";
import PhilippinePhoneInput from "@/components/ui/PhilippinePhoneInput";
import { normalizePhilippineMobile, PH_MOBILE_ERROR } from "@/lib/validation/phone";
import { normalizePersonName, sanitizePersonName, PERSON_NAME_ERROR } from "@/lib/validation/name";
import SwimmingRoomSelection, { useSwimmingRooms } from "@/components/booking/SwimmingRoomSelection";
import PrivatePackageDetails from "@/components/booking/PrivatePackageDetails";
import type { SwimmingRoomSelection as RoomSelection } from "@/lib/booking/swimming-rooms";
import { downPaymentAmount } from "@/lib/booking/payment-policy";

type Service = { max_quantity?: number; billing_type?: string; service_id: string; name: string; description: string | null; price: number };
type PackageMode = Exclude<BookingMode, "custom">;
type ManualBookingDialogProps = { isOpen: boolean; onClose: () => void; onCreated: (booking: { date: string; id?: string; reference?: string }) => void };
type BookingForm = { bookingDate: string; bookingMode: PackageMode; wholeDayVariant: WholeDayVariant; adultCount: string; childCount: string; specialRequests: string };
const money = (value: number) => new Intl.NumberFormat("en-PH", { style: "currency", currency: "PHP" }).format(value);
const fieldClass = "admin-field mt-1 w-full";
const validQuantity = (value: string) => Number.isSafeInteger(Number(value)) && Number(value) >= 1 && Number(value) <= 10000;

export default function ManualBookingDialog(props: ManualBookingDialogProps) {
  const portalTarget = usePortalTarget();
  const [type, setType] = useState("private_swimming");
  if (!props.isOpen || !portalTarget) return null;
  if (type === "public_swimming") return createPortal(<ManualPublicReservation {...props} onChooseType={setType} />, portalTarget);
  if (type === "room_accommodation") return createPortal(<ManualRoomReservation {...props} onChooseType={setType} />, portalTarget);
  return createPortal(<ManualBookingForm {...props} onChooseType={setType} />, portalTarget);
}

function ReservationTypeSelect({ value, disabled, onChange }: { value: string; disabled: boolean; onChange: (type: string) => void }) {
  return <label className="mt-5 block text-sm font-medium">Reservation type<select data-reservation-guard-ignore className="admin-field mt-2 w-full" value={value} disabled={disabled} onChange={event => onChange(event.currentTarget.value)}><option value="private_swimming">Private Swimming</option><option value="public_swimming">Public Swimming</option><option value="room_accommodation">Room Accommodation</option></select></label>;
}

function ManualPublicReservation({ onClose, onCreated, onChooseType }: ManualBookingDialogProps & { onChooseType: (type: string) => void }) {
  const [busy, setBusy] = useState(false);
  const { root, captureChange, captureClick, captureInitial, requestClose, reset, confirmation } = useReservationFormGuard(true, busy);
  return <CatalogDialog title="New Manual Reservation" description="Choose an available public swimming session and add any services requested by the guest." busy={busy} size="form" onClose={() => requestClose(onClose)}>{confirmation}<div ref={root} onChangeCapture={captureChange} onInputCapture={captureChange} onClickCapture={captureClick} onFocusCapture={captureInitial} onPointerDownCapture={captureInitial}>
    <ReservationTypeSelect value="public_swimming" disabled={busy} onChange={type => requestClose(() => onChooseType(type))} />
    <PublicSwimmingForm onBusyChange={setBusy} onSaved={(reference, date) => { reset(); onCreated({ date: manilaDateKey(date || new Date()), reference }); onClose(); }} />
  </div></CatalogDialog>;
}

function ManualRoomReservation({ onClose, onCreated, onChooseType }: ManualBookingDialogProps & { onChooseType: (type: string) => void }) {
  const [data, setData] = useState<(RoomDashboard & { canDiscount?: boolean }) | null>(null), [error, setError] = useState("");
  const [busy, setBusy] = useState(false), [revision, setRevision] = useState(0);
  const { root, captureChange, captureClick, captureInitial, requestClose, reset, confirmation } = useReservationFormGuard(true, busy);
  const [now] = useState(() => Date.now());
  useEffect(() => { const c = new AbortController(); setError(""); fetch("/api/admin/rooms", { signal: c.signal, cache: "no-store" }).then(async r => { const d = await r.json(); if (!r.ok) throw new Error(d.message || "Unable to load rooms."); if (!c.signal.aborted) setData(d); }).catch(e => { if (!c.signal.aborted) setError(e.message); }); return () => c.abort(); }, [revision]);
  return <CatalogDialog title="New Manual Reservation" description="Choose a room and stay duration, then review the guest details and room charges. Times are Philippine time." busy={busy} size="form" onClose={() => requestClose(onClose)}>{confirmation}<div ref={root} onChangeCapture={captureChange} onInputCapture={captureChange} onClickCapture={captureClick} onFocusCapture={captureInitial} onPointerDownCapture={captureInitial}>
    <ReservationTypeSelect value="room_accommodation" disabled={busy} onChange={type => requestClose(() => onChooseType(type))} />
    <div className="mt-5">{data ? <RoomActionDialog embedded action="reserve" rooms={data.rooms} classifications={data.classifications} initialRoomId={null} now={now} canDiscount={!!data.canDiscount} onBusyChange={setBusy} onClose={() => requestClose(onClose)} onSaved={(_message, reservation) => { if (!reservation) return; reset(); onCreated({ date: manilaDateKey(reservation.startsAt), reference: reservation.reference }); onClose(); }} /> : error ? <div role="alert" className="rounded-xl bg-red-50 p-3 text-sm text-red-800">{error}<button type="button" data-reservation-guard-ignore className="ml-2 min-h-11 underline" onClick={() => setRevision(value => value + 1)}>Reload room inventory</button></div> : <p role="status" className="text-sm text-neutral/65">Loading room inventory…</p>}</div>
  </div></CatalogDialog>;
}

function ManualBookingForm({ isOpen, onClose, onCreated, onChooseType }: ManualBookingDialogProps & { onChooseType: (type: string) => void }) {
  const { schedule: packageSchedule, error: packageRatesError } = usePackageRates(isOpen);
  const [services, setServices] = useState<Service[]>([]);
  const [serviceQuantities, setServiceQuantities] = useState<Record<string, string>>({});
  const [optionsError, setOptionsError] = useState<string | null>(null);
  const [optionsLoading, setOptionsLoading] = useState(true);
  const [optionsRevision, setOptionsRevision] = useState(0);
  const [walkIn, setWalkIn] = useState({ firstName: "", lastName: "", email: "", phoneNumber: "", address: "" });
  const [checkingPromo, setCheckingPromo] = useState(false);
  const [promo, setPromo] = useState<PromoQuote | null>(null);
  const [form, setForm] = useState<BookingForm>({ bookingDate: toIsoLocalDay(new Date()), bookingMode: "day", wholeDayVariant: "day_to_night", adultCount: "1", childCount: "0", specialRequests: "" });
  const [swimmingRooms, setSwimmingRooms] = useState<RoomSelection[]>([]);
  const previewWindow = buildBookingWindow({ packageTimes: packageSchedule?.times, bookingMode: form.bookingMode, date: form.bookingDate, wholeDayVariant: form.wholeDayVariant });
  const roomsState = useSwimmingRooms("error" in previewWindow ? "" : previewWindow.startDatetime, "error" in previewWindow ? "" : previewWindow.endDatetime, swimmingRooms, true);
  const roomsTotal = roomsState.quote?.total ?? 0;
  const [calendarMonth, setCalendarMonth] = useState(() => toIsoLocalDay(new Date()).slice(0, 7));
  const availability = useBookingAvailability([calendarMonth, form.bookingDate.slice(0, 7)], isOpen);
  const [isSaving, setIsSaving] = useState(false);
  const saving = useRef(false);
  const { confirm, confirmation: actionConfirmation } = useActionConfirmation();
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const { root: formRoot, requestClose, reset: resetForm, captureInitial, captureChange, captureClick, confirmation } = useReservationFormGuard(isOpen, isSaving);

  useEffect(() => {
    if (!isOpen) return;
    let active = true;
    const loadOptions = async () => {
      setOptionsLoading(true); setOptionsError(null);
      try {
        const supabase = createClient();
        const serviceResult = await supabase.from("services").select("service_id, name, description, price, max_quantity, billing_type").eq("is_active", true).order("name");
        if (serviceResult.error) throw new Error("Unable to load services. Please reload the booking options.");
        if (!active) return;
        setServices((serviceResult.data as Service[] | null) ?? []);
      } catch (cause) {
        if (active) setOptionsError(cause instanceof Error ? cause.message : "Unable to load booking options.");
      } finally { if (active) setOptionsLoading(false); }
    };
    void loadOptions();
    return () => { active = false; };
  }, [isOpen, optionsRevision]);

  useEffect(() => {
    if (!isOpen) return;
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const releaseScroll = lockBodyScroll();

    formRoot.current?.querySelector<HTMLInputElement>('input[type="text"]')?.focus();
    const keydown = (event: KeyboardEvent) => {
      if (document.querySelector('[role="alertdialog"]')) return;
      if (event.key === "Escape") { event.preventDefault(); return; }
      if (event.key !== "Tab") return;
      const fields = Array.from(formRoot.current?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), a[href]') ?? []).filter(field => !field.closest('fieldset:disabled'));
      const first = fields[0], last = fields.at(-1);
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
    };
    document.addEventListener("keydown", keydown);
    return () => { releaseScroll(); document.removeEventListener("keydown", keydown); previousFocus?.focus(); };
  }, [isOpen, formRoot]);

  if (!isOpen) return null;

  const packageIssue = (date: string, mode: PackageMode, variant: WholeDayVariant = "day_to_night"): string | null => {
    if (!date) return "Choose a booking date.";
    if (availability.maxBookingDate) { const issue = advanceBookingIssue(date, availability.maxBookingDate); if (issue) return issue; }
    if (!availability.ready) return availability.error ?? "Loading available dates...";
    const window = buildBookingWindow({ packageTimes: packageSchedule?.times, bookingMode: mode, date, wholeDayVariant: variant });
    if ("error" in window || !window.startDatetime || !window.endDatetime) return "Invalid booking schedule.";
    if (!isStaffBookingWindowAllowed(window.startDatetime, window.endDatetime, availability.now)) return STAFF_BOOKING_WINDOW_MESSAGE;
    if (!isWindowAvailable(window.startDatetime, window.endDatetime, availability.reservations)) return "Already reserved for this package.";
    if (availability.blockedDates.some(block => maintenanceOverlaps(window.startDatetime!, window.endDatetime!, block))) return "Closed for maintenance.";
    return null;
  };
  const dateIssue = (date: string) => {
    const issues = [packageIssue(date, "day"), packageIssue(date, "night"),
      packageIssue(date, "whole_day", "day_to_night"), packageIssue(date, "whole_day", "night_to_day")];
    return issues.some(issue => !issue) ? null : issues.every(issue => issue === issues[0]) ? issues[0] : "No available package start times.";
  };
  const chooseDate = (date: string) => {
    if (dateIssue(date)) return;
    setForm(current => {
      if (!packageIssue(date, current.bookingMode, current.wholeDayVariant)) return { ...current, bookingDate: date };
      if (!packageIssue(date, "day")) return { ...current, bookingDate: date, bookingMode: "day" };
      if (!packageIssue(date, "night")) return { ...current, bookingDate: date, bookingMode: "night" };
      return { ...current, bookingDate: date, bookingMode: "whole_day", wholeDayVariant: !packageIssue(date, "whole_day", "day_to_night") ? "day_to_night" : "night_to_day" };
    });
    setError(null);
  };
  const updateForm = (key: keyof BookingForm, value: string) => setForm(current => ({ ...current, [key]: value }));
  const selectedIssue = packageIssue(form.bookingDate, form.bookingMode, form.wholeDayVariant);
  const selectedServices = Object.entries(serviceQuantities).map(([serviceId, quantity]) => ({ serviceId, quantity: Number(quantity) }));
  const quantityError = serviceQuantityError(selectedServices, services);
  const quantitiesValid = Object.values(serviceQuantities).every(validQuantity) && !quantityError;
  const servicesTotal = services.reduce((total, service) => total + (validQuantity(serviceQuantities[service.service_id] ?? "") ? Number(service.price) * Number(serviceQuantities[service.service_id]) : 0), 0);
  const preview = packageSchedule && !("error" in previewWindow) && isValidGuestCounts(Number(form.adultCount), Number(form.childCount))
    ? computeBookingPricing({ bookingMode: form.bookingMode, startDatetime: previewWindow.startDatetime, endDatetime: previewWindow.endDatetime, adultCount: Number(form.adultCount), childCount: Number(form.childCount), servicesTotal, promo }, packageSchedule.rates) : null;
  const total = Math.round(((preview?.total ?? 0) + roomsTotal) * 100) / 100;

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (checkingPromo) return;
    if (saving.current) return;
    setError(null); setSuccess(null);
    if (!("error" in previewWindow) && !isStaffBookingWindowAllowed(previewWindow.startDatetime, previewWindow.endDatetime)) { setError(STAFF_BOOKING_WINDOW_MESSAGE); return; }
    if (selectedIssue) { setError(selectedIssue); return; }
    if (optionsLoading || optionsError) { setError(optionsError ?? "Please wait for booking options to load."); return; }
    if (roomsState.loading || roomsState.error || !roomsState.quote) { setError(roomsState.error || "Wait for room availability and review the room choices."); return; }
    if (!quantitiesValid) { setError(quantityError ?? "Enter a whole-number quantity within the service maximum per booking."); return; }
    if (!packageSchedule || packageRatesError) { setError(packageRatesError ?? "Please wait for booking prices to load."); return; }
    if ("error" in previewWindow) { setError(previewWindow.error ?? "Invalid booking window."); return; }
    const adults = Number(form.adultCount), children = Number(form.childCount);
    if (!isValidGuestCounts(adults, children)) { setError("Enter valid guest counts."); return; }
    if (Object.entries(walkIn).some(([key, value]) => key !== "email" && !value.trim())) { setError("Complete the required walk-in guest details. Email is optional."); return; }
    const firstName = normalizePersonName(walkIn.firstName), lastName = normalizePersonName(walkIn.lastName);
    if (!firstName || !lastName) { setError(PERSON_NAME_ERROR); return; }
    const phoneNumber = normalizePhilippineMobile(walkIn.phoneNumber);
    if (!phoneNumber) { setError(PH_MOBILE_ERROR); return; }
    if (!await confirm({ title: "Create manual reservation?", confirmText: "Confirm reservation", message:
      `Create a reservation for ${firstName} ${lastName}?\n\n${formatManilaDateTime(previewWindow.startDatetime)} to ${formatManilaDateTime(previewWindow.endDatetime)} (Philippine time)\nPackage: ${form.bookingMode === "whole_day" ? "Whole day" : form.bookingMode === "night" ? "Overnight" : "Day"}\nNumber of guests: ${adults + children}\nAll cottages and 2 Standard rooms included\nExtra rooms: ${money(roomsTotal)}\nTotal: ${money(total)}\n\nThis records the reservation. Payments are recorded separately.` })) return;
    if (checkingPromo) return;
    if (saving.current) return;
    if (!isStaffBookingWindowAllowed(previewWindow.startDatetime, previewWindow.endDatetime)) { setError(STAFF_BOOKING_WINDOW_MESSAGE); return; }
    saving.current = true; setIsSaving(true);
    try {
      const response = await fetch("/api/admin/reservations/create", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({
        packageRateVersion: packageSchedule.version, guestType: "walk_in", walkInGuest: { ...walkIn, firstName, lastName, phoneNumber }, bookingMode: form.bookingMode,
        wholeDayVariant: form.bookingMode === "whole_day" ? form.wholeDayVariant : null,
        startDatetime: previewWindow.startDatetime, endDatetime: previewWindow.endDatetime,
        promoCode: promo?.code ?? null, adultCount: adults, childCount: children, specialRequests: form.specialRequests, selectedServices, swimmingRooms: roomsState.quote.selections, expectedTotal: total,
      }) });
      const result = (await response.json().catch(() => null)) as { success?: boolean; message?: string; reservation?: { id?: string; referenceNumber?: string } } | null;
      if (!response.ok || !result?.success) {
        if (response.status === 409) availability.refresh();
        throw new Error(result?.message ?? "Failed to create manual reservation.");
      }
      setSuccess(`Manual reservation ${result.reservation?.referenceNumber ?? "created"}.`);
      resetForm();
      onCreated({ date: form.bookingDate, id: result.reservation?.id, reference: result.reservation?.referenceNumber });
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Failed to create manual reservation."); }
    finally { saving.current = false; setIsSaving(false); }
  };

  return <div className="admin-workspace fixed inset-0 z-[80] flex items-start justify-center overflow-y-auto bg-neutral/45 px-3 py-4 backdrop-blur-sm sm:items-center sm:px-4 sm:py-6" role="dialog" aria-modal="true" aria-labelledby="manual-booking-title">
    <div ref={formRoot} onFocusCapture={captureInitial} onPointerDownCapture={captureInitial} onClickCapture={captureClick} onChangeCapture={captureChange} onInputCapture={captureChange} className="max-h-[92dvh] w-full max-w-3xl overflow-y-auto rounded-2xl border border-neutral/10 bg-white p-4 shadow-2xl sm:p-6">
      <div className="flex flex-wrap items-start justify-between gap-4 border-b border-neutral/10 pb-5">
        <div className="min-w-0"><h2 id="manual-booking-title" className="text-xl font-semibold text-neutral">New Manual Reservation</h2><p className="mt-1 text-sm text-neutral/60">Choose an available package and add any services requested by the guest.</p></div>
        <button type="button" disabled={isSaving} onClick={() => requestClose(onClose)} aria-label="Close booking dialog" className="flex h-11 w-11 items-center justify-center rounded-full border border-neutral/20 text-neutral hover:bg-base"><svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="h-5 w-5"><path d="m6 6 12 12M6 18 18 6" /></svg></button>
      </div>
      <ReservationTypeSelect value="private_swimming" disabled={isSaving} onChange={type => requestClose(() => onChooseType(type))} />
      <form onSubmit={handleSubmit} className="mt-5">
        {error && <p role="alert" className="mb-4 rounded-xl bg-red-50 px-3 py-2 text-sm text-red-800">{error}</p>}
        {success && <p role="status" className="mb-4 rounded-xl bg-green-50 px-3 py-2 text-sm text-neutral">{success}</p>}
        {optionsError && <div role="alert" className="mb-4 rounded-xl bg-red-50 p-3 text-sm text-red-800">{optionsError}<button type="button" onClick={() => setOptionsRevision(value => value + 1)} className="ml-2 min-h-11 underline">Reload booking options</button></div>}
        <fieldset disabled={isSaving} className="min-w-0 space-y-5">
          <PrivatePackageDetails />
          <div className="grid gap-4 md:grid-cols-2">
            <p className="text-sm text-neutral/65 md:col-span-2">For guests without an account who book by phone, Messenger or walk-in. Registered guests should book through their own account.</p>
            {(Object.keys(walkIn) as Array<keyof typeof walkIn>).map(key => key === "phoneNumber"
              ? <div key={key}><label htmlFor="walk-in-phone" className="block text-sm text-neutral">Phone</label><PhilippinePhoneInput id="walk-in-phone" name="phoneNumber" value={walkIn.phoneNumber} onChange={phoneNumber => setWalkIn(current => ({ ...current, phoneNumber }))} /></div>
              : <Input key={key} label={({ firstName: "First name", lastName: "Last name", email: "Email (optional)", address: "Address" })[key]} type={key === "email" ? "email" : "text"} value={walkIn[key]} onChange={value => setWalkIn(current => ({ ...current, [key]: key === "firstName" || key === "lastName" ? sanitizePersonName(value) : value }))} />)}
          </div>
          <div className="grid min-w-0 gap-4 md:grid-cols-2">
            <div className="min-w-0 space-y-3">
              {!availability.ready && !availability.error && <p role="status" className="text-sm text-neutral/70">Loading available dates...</p>}
              {availability.error && <p role="alert" className="rounded-xl bg-red-50 p-3 text-sm text-red-800">{availability.error}<button type="button" onClick={availability.refresh} className="ml-2 min-h-11 underline">Retry availability</button></p>}
              <BookingDateCalendar value={form.bookingDate} onChange={chooseDate} onMonthChange={setCalendarMonth} minDate={manilaDateKey(new Date(availability.now))} minimumDateReason="Past date"
                getUnavailableReason={dateIssue} disabled={isSaving}
                getDateHint={date => !packageIssue(date, "day") && !packageIssue(date, "night") ? "Day / Night" : !packageIssue(date, "day") ? "Day only" : !packageIssue(date, "night") ? "Night only" : "Whole day only"}
                footnote="Swimming access modes, advance limits, booking cutoffs and preparation buffers apply. Times are Philippine time; availability is checked again before saving." />
            </div>
            <div className="min-w-0 space-y-4">
              <SelectField label="Booking package" value={form.bookingMode} onChange={value => {
                if (value === "whole_day" && packageIssue(form.bookingDate, "whole_day", form.wholeDayVariant)) {
                  setForm(current => ({ ...current, bookingMode: "whole_day", wholeDayVariant: current.wholeDayVariant === "day_to_night" ? "night_to_day" : "day_to_night" }));
                } else updateForm("bookingMode", value);
              }} options={[
                { value: "day", label: `Day - ${packageTimesLabel("day", packageSchedule?.times)}`, disabled: Boolean(packageIssue(form.bookingDate, "day")) },
                { value: "night", label: `Night - ${packageTimesLabel("night", packageSchedule?.times)}`, disabled: Boolean(packageIssue(form.bookingDate, "night")) },
                { value: "whole_day", label: "Whole Day - choose a time slot", disabled: Boolean(packageIssue(form.bookingDate, "whole_day", "day_to_night") && packageIssue(form.bookingDate, "whole_day", "night_to_day")) },
              ]} />
              {form.bookingMode === "whole_day" && <SelectField label="Whole-day variant" value={form.wholeDayVariant} onChange={value => updateForm("wholeDayVariant", value)} options={[
                { value: "day_to_night", label: `A - ${formatPackageTimeSlot((packageSchedule?.times ?? DEFAULT_PACKAGE_TIMES).whole_day.day_to_night)}`, disabled: Boolean(packageIssue(form.bookingDate, "whole_day", "day_to_night")) },
                { value: "night_to_day", label: `B - ${formatPackageTimeSlot((packageSchedule?.times ?? DEFAULT_PACKAGE_TIMES).whole_day.night_to_day)}`, disabled: Boolean(packageIssue(form.bookingDate, "whole_day", "night_to_day")) },
              ]} />}
              {availability.ready && selectedIssue && <p role="alert" className="rounded-xl bg-amber-50 p-3 text-sm text-amber-900">{selectedIssue} Choose another date or an available package.</p>}
              <p className="text-sm text-neutral/70">All cottages are included with private swimming.</p>
              <Input label="Number of guests" type="number" value={form.adultCount} onChange={value => updateForm("adultCount", value)} />
            </div>
          </div>
          {!("error" in previewWindow) && <SwimmingRoomSelection state={roomsState} value={swimmingRooms} onChange={setSwimmingRooms} start={previewWindow.startDatetime} end={previewWindow.endDatetime} privateSwimming />}
          <section aria-labelledby="manual-services-title" className="rounded-xl border border-neutral/10 p-4">
            <h3 id="manual-services-title" className="font-semibold text-neutral">Additional services</h3>
            <p className="mt-1 text-sm text-neutral/60">Optional. Select services and enter the quantities needed.</p>
            {optionsLoading ? <AdminCardsSkeleton label="Loading services..." count={2} /> : !optionsError && services.length === 0 ? <p className="mt-3 text-sm text-neutral/60">No active services are available.</p> : null}
            <div className="mt-3 space-y-3">{services.map(service => {
              const quantity = serviceQuantities[service.service_id], selected = quantity !== undefined;
              const billing = serviceBilling(service.billing_type, serviceQuantityLimit(service.max_quantity));
              return <div key={service.service_id} className="rounded-xl border border-neutral/10 p-3">
                <label className="flex cursor-pointer items-start gap-3 text-sm text-neutral">
                  <input type="checkbox" checked={selected} onChange={event => setServiceQuantities(current => { const next = { ...current }; if (event.target.checked) next[service.service_id] = "1"; else delete next[service.service_id]; return next; })} className="mt-0.5 h-5 w-5 shrink-0" />
                  <span className="min-w-0 flex-1"><span className="block font-medium">{service.name}</span>{service.description && <span className="mt-1 block break-words text-xs text-neutral/60">{service.description}</span>}<span className="mt-1 block text-xs">{billing.typeLabel} · {money(Number(service.price))} {billing.rateLabel}</span></span>
                </label>
                {selected && billing.hasQuantity && <><p className="mt-2 text-xs text-neutral/60">{billing.help}</p><div className="mt-3 flex flex-wrap items-end justify-between gap-3"><label className="w-28 text-sm text-neutral">{billing.inputLabel}<input aria-label={`${billing.inputLabel} for ${service.name}`} type="number" min="1" max={serviceQuantityLimit(service.max_quantity)} step="1" required value={quantity} onChange={event => setServiceQuantities(current => ({ ...current, [service.service_id]: event.target.value }))} className={fieldClass} /></label><p className="text-sm font-semibold text-neutral">{validQuantity(quantity) ? money(Number(service.price) * Number(quantity)) : `Enter valid ${billing.inputLabel.toLowerCase()}`}</p></div></>}
              </div>;
            })}</div>
          </section>
          <PromoCodeInput promo={promo} onChange={setPromo} onBusyChange={setCheckingPromo} />
          {preview && preview.discountAmount > 0 && <p className="text-sm">Promo discount: -{money(preview.discountAmount)}</p>}
          <label className="block text-sm text-neutral">Special requests<textarea value={form.specialRequests} onChange={event => updateForm("specialRequests", event.target.value)} rows={3} className={fieldClass} /></label>
          <div aria-label="Billing preview" className="rounded-xl bg-base p-4 text-sm text-neutral">{packageRatesError ? <p role="alert" className="text-red-700">{packageRatesError}</p> : preview ? <>
            <p className="font-semibold">{preview.rateTier === "weekend" ? "Weekend" : "Weekday"} package: {money(preview.packageRate)}</p>
            <p className="mt-1">Extra guests: {preview.extraGuests} x {money(preview.addOnPerHead)}</p>
            <p className="mt-1">Additional services: {money(preview.servicesTotal)}</p>
            <p className="mt-1">2 Standard rooms: included</p>
            <p className="mt-1">Extra rooms: {money(roomsTotal)}</p>
            {!quantitiesValid && <p role="alert" className="mt-2 text-red-700">{quantityError ?? "Enter a whole-number quantity within the service maximum per booking."}</p>}
            <p className="mt-2 font-semibold text-primary">Total: {money(total)}</p>
            <p className="mt-1 text-xs text-neutral/60">Minimum 20% downpayment: {money(downPaymentAmount(total))}</p>
          </> : <p>Choose a valid date and guest count to view the current package price.</p>}</div>
          <div className="flex flex-wrap justify-end gap-2"><button type="submit" disabled={checkingPromo || isSaving || roomsState.loading || !!roomsState.error || !roomsState.quote || !preview || Boolean(packageRatesError) || !quantitiesValid || Boolean(selectedIssue) || optionsLoading || Boolean(optionsError)} className="min-h-11 rounded-xl bg-primary px-4 py-2 text-sm font-semibold text-white disabled:opacity-50">{isSaving ? "Creating..." : "Create Manual Reservation"}</button></div>
        </fieldset>
      </form>
    </div>
    {confirmation}
    {actionConfirmation}
  </div>;
}

function Input({ label, value, onChange, type = "text" }: { label: string; value: string; onChange: (value: string) => void; type?: string }) {
  return <label className="block text-sm text-neutral">{label}<input type={type} min={type === "number" ? 1 : undefined} max={type === "number" ? MAX_GUESTS : undefined} step={type === "number" ? 1 : undefined} value={value} onChange={event => onChange(event.target.value)} className={fieldClass} /></label>;
}
function SelectField({ label, value, onChange, options }: { label: string; value: string; onChange: (value: string) => void; options: Array<{ value: string; label: string; disabled?: boolean }> }) {
  return <label className="block text-sm text-neutral">{label}<select value={value} onChange={event => onChange(event.target.value)} className={fieldClass}><option value="" disabled>Select {label.toLowerCase()}</option>{options.map(option => <option key={option.value} value={option.value} disabled={option.disabled}>{option.label}{option.disabled ? " (unavailable)" : ""}</option>)}</select></label>;
}

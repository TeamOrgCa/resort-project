import { BookingPromoError, loadBookingPromo } from "@/lib/server/booking-discounts";
import { parseSwimmingRooms, type SwimmingRoomSelection } from "@/lib/booking/swimming-rooms";
import { quoteSwimmingRooms, finalizeSwimmingRooms, SwimmingRoomsError } from "@/lib/server/swimming-rooms";
import { checkAdvanceBooking } from "@/lib/server/advance-booking";
import { serviceQuantityError } from "@/lib/booking/service-quantity";
import { NextResponse } from "next/server";
import { swimmingBookingConflict } from "@/lib/booking/swimming-sessions";
import { createAuditLog, requireActiveStaff } from "@/lib/server/admin-audit";
import { computeBookingPricing } from "@/lib/booking/pricing";
import { loadQuotedPackageRates, PackageRatesError } from "@/lib/server/package-rates";
import { validateBookingWindow, type BookingMode, type WholeDayVariant } from "@/lib/booking/policy";
import { isStaffBookingWindowAllowed, STAFF_BOOKING_WINDOW_MESSAGE } from "@/lib/booking/start-time";
import { normalizePhilippineMobile, PH_MOBILE_ERROR } from "@/lib/validation/phone";
import { checkReservationOverlap } from "@/lib/server/reservation-availability";
import { isValidGuestCounts } from "@/lib/booking/guest-count";
import { staffHasPermission } from "@/lib/server/role-permissions";
import { normalizePersonName, PERSON_NAME_ERROR } from "@/lib/validation/name";

type GuestType = "walk_in";

interface WalkInGuestPayload {
  firstName: string;
  lastName: string;
  middleName?: string;
  email: string | null;
  phoneNumber: string;
  address: string;
}

interface ServiceSelectionInput {
  serviceId: string;
  quantity?: number;
}

interface ManualReservationPayload {
  swimmingRooms?: SwimmingRoomSelection[];
  expectedTotal?: number;
  packageRateVersion: number;
  guestType?: GuestType;
  guestEmail?: string;
  guestId?: string;
  walkInGuest?: WalkInGuestPayload;
  bookingMode: BookingMode;
  startDatetime: string;
  endDatetime: string;
  wholeDayVariant?: WholeDayVariant | null;
  customStartTime?: string | null;
  customEndTime?: string | null;
  adultCount: number;
  childCount: number;
  promoCode?: string | null;
  specialRequests?: string;
  selectedServices?: ServiceSelectionInput[];
}

interface WalkInGuestRow {
  walk_in_guest_id: string;
}


interface ServiceRow {
  max_quantity?: number;
  billing_type?: "quantity" | "duration" | "person" | "fixed";
  name?: string;
  service_id: string;
  price: number;
  is_active: boolean;
}

const isValidDate = (value: string) => {
  const date = new Date(value);
  return !Number.isNaN(date.getTime());
};

const parseWalkInGuest = (value: unknown): WalkInGuestPayload | null => {
  if (!value || typeof value !== "object") {
    return null;
  }

  const payload = value as Partial<WalkInGuestPayload>;
  const firstName = normalizePersonName(payload.firstName);
  const lastName = normalizePersonName(payload.lastName);
  const middleName = payload.middleName === undefined || payload.middleName === "" ? "" : normalizePersonName(payload.middleName);
  const email = typeof payload.email === "string" ? payload.email.trim() : "";
  const phoneNumber = normalizePhilippineMobile(payload.phoneNumber);
  const address = typeof payload.address === "string" ? payload.address.trim() : "";

  if ((payload.email != null && typeof payload.email !== "string") || (email && (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)))) return null;

  if (!firstName || !lastName || middleName === null || !phoneNumber || !address) {
    return null;
  }

  return {
    firstName,
    lastName,
    middleName: middleName || undefined,
    email: email || null,
    phoneNumber,
    address,
  };
};

const parsePayload = (value: unknown): ManualReservationPayload | null => {
  if (!value || typeof value !== "object") {
    return null;
  }

  const payload = value as Partial<ManualReservationPayload>;
  const swimmingRooms = parseSwimmingRooms(payload.swimmingRooms);
  if (!swimmingRooms || payload.expectedTotal !== undefined && (typeof payload.expectedTotal !== "number" || !Number.isFinite(payload.expectedTotal) || payload.expectedTotal < 0)) return null;
  if (payload.promoCode !== undefined && payload.promoCode !== null && (typeof payload.promoCode !== "string" || payload.promoCode.length > 40)) return null;

  if (
    (payload.bookingMode !== "day" && payload.bookingMode !== "night" && payload.bookingMode !== "whole_day" && payload.bookingMode !== "custom") ||
    typeof payload.startDatetime !== "string" ||
    typeof payload.endDatetime !== "string" ||
    typeof payload.adultCount !== "number" ||
    typeof payload.childCount !== "number" ||
    !Number.isSafeInteger(payload.packageRateVersion) || Number(payload.packageRateVersion) < 1
  ) {
    return null;
  }

  const walkInGuest = parseWalkInGuest(payload.walkInGuest);
  const guestType: GuestType = "walk_in";
  if ((payload.guestType && payload.guestType !== "walk_in") || payload.guestId || payload.guestEmail || !walkInGuest) return null;

  if (!isValidDate(payload.startDatetime) || !isValidDate(payload.endDatetime)) {
    return null;
  }

  if (!isValidGuestCounts(payload.adultCount, payload.childCount)) {
    return null;
  }

  const selectedServices: ServiceSelectionInput[] = [];
  if (payload.selectedServices !== undefined) {
    if (!Array.isArray(payload.selectedServices) || payload.selectedServices.length > 100) return null;
    const seen = new Set<string>();
    for (const item of payload.selectedServices) {
      if (!item || typeof item.serviceId !== "string" || !item.serviceId.trim()) return null;
      const serviceId = item.serviceId.trim();
      const quantity = item.quantity === undefined ? 1 : item.quantity;
      if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > 10000 || seen.has(serviceId)) return null;
      seen.add(serviceId); selectedServices.push({ serviceId, quantity });
    }
  }

  return {
    guestType,
    swimmingRooms,
    expectedTotal: payload.expectedTotal,
    packageRateVersion: Number(payload.packageRateVersion),
    guestEmail: typeof payload.guestEmail === "string" ? payload.guestEmail.trim() : undefined,
    guestId: typeof payload.guestId === "string" ? payload.guestId.trim() : undefined,
    walkInGuest: walkInGuest ?? undefined,
    bookingMode: payload.bookingMode,
    startDatetime: payload.startDatetime,
    endDatetime: payload.endDatetime,
    wholeDayVariant:
      payload.wholeDayVariant === "day_to_night" || payload.wholeDayVariant === "night_to_day"
        ? payload.wholeDayVariant
        : null,
    customStartTime: typeof payload.customStartTime === "string" ? payload.customStartTime : null,
    customEndTime: typeof payload.customEndTime === "string" ? payload.customEndTime : null,
    adultCount: payload.adultCount,
    childCount: payload.childCount,
    promoCode: payload.promoCode,
    specialRequests: typeof payload.specialRequests === "string" ? payload.specialRequests.trim() : "",
    selectedServices,
  };
};

type StaffContext = NonNullable<Awaited<ReturnType<typeof requireActiveStaff>>>;

const generateReferenceNumber = async (supabase: StaffContext["supabase"]) => {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const candidate = `MB-${Math.random().toString(36).substring(2, 10).toUpperCase()}`;

    const { data } = await supabase
      .from("reservations")
      .select("reservation_id")
      .eq("reference_number", candidate)
      .maybeSingle();

    if (!data) {
      return candidate;
    }
  }

  return null;
};

export async function POST(request: Request) {
  try {
    const staffContext = await requireActiveStaff();

    if (!staffContext) {
      return NextResponse.json({ success: false, message: "Unauthorized." }, { status: 401 });
    }
    if (!await staffHasPermission(staffContext.supabase, staffContext.staffUser.role, "create_reservation")) {
      return NextResponse.json({ success: false, message: "You cannot create manual reservations." }, { status: 403 });
    }

    const body = await request.json();
    if (body && typeof body === "object" && (body.guestType === "existing" || body.guestId || body.guestEmail)) {
      return NextResponse.json({ success: false, message: "Registered guests must create bookings through their own account. Manual entry is for guests without an account." }, { status: 400 });
    }
    if (!normalizePhilippineMobile(body?.walkInGuest?.phoneNumber)) {
      return NextResponse.json({ success: false, message: PH_MOBILE_ERROR }, { status: 400 });
    }
    const guest = body?.walkInGuest;
    if (!normalizePersonName(guest?.firstName) || !normalizePersonName(guest?.lastName)
      || (guest?.middleName !== undefined && guest.middleName !== "" && !normalizePersonName(guest.middleName))) {
      return NextResponse.json({ success: false, message: PERSON_NAME_ERROR }, { status: 400 });
    }
    const payload = parsePayload(body);

    if (!payload) {
      return NextResponse.json({ success: false, message: "Invalid request payload." }, { status: 400 });
    }
    if (!isStaffBookingWindowAllowed(payload.startDatetime, payload.endDatetime)) {
      return NextResponse.json({ success: false, message: STAFF_BOOKING_WINDOW_MESSAGE }, { status: 400 });
    }

    const advanceIssue = await checkAdvanceBooking(payload.startDatetime);
    if (advanceIssue) return NextResponse.json({ success: false, message: advanceIssue }, { status: 400 });
    const email = payload.walkInGuest!.email;
    if (email) {
      const { data: registeredGuest, error: guestLookupError } = await staffContext.supabase.from("guests")
        .select("id").ilike("email", email.replace(/[\\%_]/g, "\\$&")).limit(1);
      if (guestLookupError) return NextResponse.json({ success: false, message: "Unable to check guest account. Please retry." }, { status: 500 });
      if (registeredGuest?.length) return NextResponse.json({ success: false, message: "This email already has a guest account. Please ask the guest to book using their account." }, { status: 409 });
    }

    const packageSchedule = await loadQuotedPackageRates(staffContext.supabase, payload.packageRateVersion);
    const bookingValidation = validateBookingWindow({
      bookingMode: payload.bookingMode,
      startDatetime: payload.startDatetime,
      endDatetime: payload.endDatetime,
      wholeDayVariant: payload.wholeDayVariant,
      customStartTime: payload.customStartTime,
      customEndTime: payload.customEndTime,
    }, packageSchedule.times);

    if (!bookingValidation.valid) {
      return NextResponse.json(
        {
          success: false,
          message: bookingValidation.message || "Invalid booking window.",
        },
        { status: 400 }
      );
    }



    const uniqueServiceIds = [...new Set(payload.selectedServices?.map((item) => item.serviceId) ?? [])];

    const { data: servicesData, error: servicesError } = uniqueServiceIds.length
      ? await staffContext.supabase
          .from("services")
          .select("service_id, name, price, max_quantity, billing_type, is_active")
          .in("service_id", uniqueServiceIds)
      : { data: [], error: null };

    if (servicesError) {
      return NextResponse.json(
        {
          success: false,
          message: "Unable to validate selected services.",
        },
        { status: 400 }
      );
    }

    const servicesById = new Map<string, ServiceRow>();
    (servicesData ?? []).forEach((service) => {
      servicesById.set(service.service_id, service as ServiceRow);
    });

    const selectedServices = payload.selectedServices ?? [];
    const hasInvalidService = selectedServices.some((service) => {
      const matched = servicesById.get(service.serviceId);
      return !matched || !matched.is_active;
    });

    if (hasInvalidService) {
      return NextResponse.json(
        {
          success: false,
          message: "One or more selected services are not available.",
        },
        { status: 400 }
      );
    }

    const quantityError = serviceQuantityError(selectedServices, [...servicesById.values()]);
    if (quantityError) return NextResponse.json({ success: false, message: quantityError }, { status: 400 });

    const promo = await loadBookingPromo(payload.promoCode);
    const roomQuote = await quoteSwimmingRooms(payload.swimmingRooms ?? [], payload.startDatetime, payload.endDatetime);
    const servicesTotal = selectedServices.reduce((sum, service) => sum + Number(servicesById.get(service.serviceId)!.price) * (service.quantity ?? 1), 0);
    const pricing = computeBookingPricing({
      bookingMode: payload.bookingMode, startDatetime: payload.startDatetime, endDatetime: payload.endDatetime,
      adultCount: payload.adultCount, childCount: payload.childCount, servicesTotal, promo,
    }, packageSchedule.rates);
    const totalAmount = Math.round((pricing.total + roomQuote.total) * 100) / 100;
    if (payload.expectedTotal !== undefined && Math.abs(payload.expectedTotal - totalAmount) > 0.001) {
      return NextResponse.json({ success: false, message: "Prices changed. Refresh the room and package choices, then review the total." }, { status: 409 });
    }
    const guestId: string | null = null;
    let walkInGuestId: string | null = null;

    if (payload.guestType === "walk_in" && payload.walkInGuest) {
      const { data: walkInGuest, error: walkInGuestError } = await staffContext.supabase
        .from("walk_in_guests")
        .insert({
          first_name: payload.walkInGuest.firstName,
          last_name: payload.walkInGuest.lastName,
          middle_name: payload.walkInGuest.middleName || null,
          email: payload.walkInGuest.email,
          phone_number: payload.walkInGuest.phoneNumber,
          address: payload.walkInGuest.address,
        })
        .select("walk_in_guest_id")
        .single<WalkInGuestRow>();

      if (walkInGuestError || !walkInGuest) {
        return NextResponse.json(
          {
            success: false,
            message: "Failed to create walk-in guest profile.",
          },
          { status: 500 }
        );
      }

      walkInGuestId = walkInGuest.walk_in_guest_id;
    }

    const { conflict, error: overlapError } = await checkReservationOverlap(
      payload.startDatetime, payload.endDatetime, guestId
    );
    if (overlapError) {
      return NextResponse.json({ success: false, message: "Unable to validate reservation overlaps." }, { status: 500 });
    }
    if (conflict) {
      return NextResponse.json({ success: false, message: "This booking date has already been reserved." }, { status: 409 });
    }

    const reservationReference = await generateReferenceNumber(staffContext.supabase);

    if (!reservationReference) {
      return NextResponse.json(
        { success: false, message: "Unable to generate reservation reference number." },
        { status: 500 }
      );
    }

    const { data: reservation, error: reservationError } = await staffContext.supabase
      .from("reservations")
      .insert({
        guest_id: guestId,
        walk_in_guest_id: walkInGuestId,
        reference_number: reservationReference,
        booking_mode: payload.bookingMode,
        package_rate_version: packageSchedule.version,
        start_datetime: payload.startDatetime,
        end_datetime: payload.endDatetime,
        adult_count: payload.adultCount,
        child_count: payload.childCount,
        special_requests: payload.specialRequests || null,
        booking_type: "walk_in",
        status: "pending",
      })
      .select("reservation_id, reference_number, status")
      .single();

    if (reservationError || !reservation) {
      if (walkInGuestId) {
        await staffContext.supabase.from("walk_in_guests").delete().eq("walk_in_guest_id", walkInGuestId);
      }
      if (reservationError?.code === "40001") return NextResponse.json({ success: false, message: swimmingBookingConflict(reservationError.message) ?? (/room/i.test(reservationError.message ?? "") ? reservationError.message : "Package rates changed. Reload the booking prices before saving.") }, { status: 409 });
      if (reservationError?.code === "22023") return NextResponse.json({ success: false, message: "The selected package has already started. Choose a future start time (Philippine time)." }, { status: 400 });
      if (reservationError?.code === "23P01") {
        return NextResponse.json({ success: false, code: "DATE_UNAVAILABLE", message: "This booking date has already been reserved." }, { status: 409 });
      }
      return NextResponse.json(
        { success: false, message: "Failed to create manual reservation." },
        { status: 500 }
      );
    }


    if (selectedServices.length > 0) {
      const reservationServicesPayload = selectedServices.map((service) => {
        const matchedService = servicesById.get(service.serviceId)!;
        return {
          reservation_id: reservation.reservation_id,
          service_id: service.serviceId,
          quantity: service.quantity ?? 1,
          price_at_time: matchedService.price,
        };
      });

      const { error: reservationServicesError } = await staffContext.supabase
        .from("reservation_services")
        .insert(reservationServicesPayload);

      if (reservationServicesError) {
        await staffContext.supabase.from("reservations").delete().eq("reservation_id", reservation.reservation_id);
        if (walkInGuestId) {
          await staffContext.supabase.from("walk_in_guests").delete().eq("walk_in_guest_id", walkInGuestId);
        }
        return NextResponse.json(
          { success: false, message: "Failed to attach selected services." },
          { status: 500 }
        );
      }
    }

    const { error: seedTransactionError } = await staffContext.supabase.from("transactions").upsert(
      {
        reservation_id: reservation.reservation_id,
        total_amount: pricing.grossTotal,
        status: "unpaid",
      },
      {
        onConflict: "reservation_id",
      }
    );

    if (seedTransactionError) {
      await staffContext.supabase.from("reservations").delete().eq("reservation_id", reservation.reservation_id);
      if (walkInGuestId) {
        await staffContext.supabase.from("walk_in_guests").delete().eq("walk_in_guest_id", walkInGuestId);
      }
      return NextResponse.json(
        { success: false, message: "Failed to initialize transaction total." },
        { status: 500 }
      );
    }

    try { await finalizeSwimmingRooms(reservation.reservation_id, staffContext.staffUser.id, payload.swimmingRooms ?? [], promo?.code ?? null, Math.round((pricing.grossTotal + roomQuote.total) * 100) / 100, totalAmount); }
    catch (error) { await staffContext.supabase.from("reservations").delete().eq("reservation_id", reservation.reservation_id); if (walkInGuestId) await staffContext.supabase.from("walk_in_guests").delete().eq("walk_in_guest_id", walkInGuestId); throw error; }
    const auditSuccess = await createAuditLog(staffContext, {
      action: "Created manual reservation",
      entityType: "reservation",
      entityId: reservation.reservation_id,
    });

    if (!auditSuccess) {
      return NextResponse.json(
        { success: false, message: "Manual reservation created but audit logging failed." },
        { status: 500 }
      );
    }

    return NextResponse.json(
      {
        success: true,
        reservation: {
          id: reservation.reservation_id,
          referenceNumber: reservation.reference_number,
          status: totalAmount === 0 ? "confirmed" : reservation.status,
          totalAmount,
          bookingType: "walk_in",
        },
      },
      { status: 201 }
    );
  } catch (error) {
    if (error instanceof BookingPromoError) return NextResponse.json({ success: false, message: error.message }, { status: error.status });
    if (error instanceof SwimmingRoomsError) return NextResponse.json({ success: false, message: error.message }, { status: error.status });
    if (error instanceof PackageRatesError) return NextResponse.json({ success: false, message: error.message }, { status: error.status });
    return NextResponse.json(
      {
        success: false,
        message:
          error instanceof Error
            ? `Unexpected error while creating manual reservation. ${error.message}`
            : "Unexpected error while creating manual reservation.",
      },
      { status: 500 }
    );
  }
}

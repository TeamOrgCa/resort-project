"use client";

import { SWIMMING_MODE_LABELS, type PrivateSwimmingCalendarSession } from "@/lib/booking/swimming-sessions";
import ConfirmationDialog from "@/components/ui/ConfirmationDialog";
import FormErrorToast from "@/components/ui/FormErrorToast";
import { createClient } from "@/lib/supabase/client";
import { customerAccountUser } from "@/lib/auth/customer-access";
import { DEFAULT_ADVANCE_BOOKING_DAYS, maximumBookingDate, advanceBookingIssue } from "@/lib/booking/advance-window";
import BookingGuide from "@/components/booking/BookingGuide";
import PublicSwimmingSelection from "@/components/booking/PublicSwimmingSelection";
import Image from "next/image";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import Navigation from "@/components/Navigation";
import Footer from "@/components/Footer";
import { useBookingStore } from "@/lib/stores/booking-store";
import { DEFAULT_PACKAGE_TIMES, PACKAGE_TIME_KEYS, packageTimeSlot, formatPackageTimeSlot, packageTimesLabel } from "@/lib/booking/package-times";
import { buildBookingWindow, validateBookingWindow, type BookingMode, type WholeDayVariant } from "@/lib/booking/policy";
import PrivatePackageDetails from "@/components/booking/PrivatePackageDetails";
import type { CustomerRoomInventory } from "@/lib/booking/customer-rooms";
import { buildRoomStayWindow, isRoomBookingStartAllowed, ROOM_BOOKING_LEAD_MESSAGE, ROOM_CHECK_IN_TIMES, type RoomDurationHours } from "@/lib/booking/room-stay";
import { BOOKING_LEAD_MESSAGE, isBookingStartAllowed, isOcularSlotStartAllowed } from "@/lib/booking/start-time";
import { ENABLE_CUSTOM_BOOKING } from "@/lib/booking/flags";
import { computeBookingPricing } from "@/lib/booking/pricing";
import { usePackageRates } from "@/lib/booking/use-package-rates";
import { maintenanceOverlaps, type MaintenanceWindow } from "@/lib/booking/maintenance";
import { isWindowAvailable, type ReservedWindow } from "@/lib/booking/availability";
import { formatManilaDate, formatManilaTime, isValidManilaDate, manilaCalendarDate, manilaDateKey, manilaMonthDate } from "@/lib/booking/manila-date";



const formatDateForStore = manilaDateKey;
const toDateKey = manilaDateKey;
const parseLocalDateValue = (value: string) => isValidManilaDate(value) ? manilaCalendarDate(value) : null;

const BOOKING_OPTIONS = [
  { id: "private", label: "Private Swimming", description: "Plan a pool day or celebration with your group.", icon: "M3 18c1.5-1 3-1 4.5 0s3 1 4.5 0 3-1 4.5 0 3 1 4.5 0M3 22c1.5-1 3-1 4.5 0s3 1 4.5 0 3-1 4.5 0 3 1 4.5 0M7 14V5a3 3 0 0 1 6 0m0 9V5a3 3 0 0 1 6 0M7 8h6M7 12h6" },
  { id: "public", label: "Public Swimming", description: "Choose a date to enjoy a refreshing swim.", icon: "M3 20c1.5-1 3-1 4.5 0s3 1 4.5 0 3-1 4.5 0 3 1 4.5 0M4 15l5-5 4 4 3-2 4 4M14 5a2 2 0 1 0 4 0 2 2 0 0 0-4 0" },
  { id: "ocular", label: "Ocular Visit", description: "Tour the resort and explore the facilities before booking.", icon: "M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Zm13 0a3 3 0 1 1-6 0 3 3 0 0 1 6 0" },
  { id: "room", label: "Room Accommodation", description: "Pick your dates for a relaxing resort stay.", icon: "M3 18v3m18-3v3M3 10V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v5M3 18h18v-6a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v6Zm4-8V7h4v3m2 0V7h4v3" },
] as const;
type BookingOption = typeof BOOKING_OPTIONS[number]["id"];

export default function Booking() {
  const { schedule: packageSchedule, error: packageRatesError } = usePackageRates();
  const router = useRouter();
  const setBookingWindow = useBookingStore((state) => state.setBookingWindow);
  const setBookingDraft = useBookingStore((state) => state.setBookingDraft);
  const resetBookingDraft = useBookingStore((state) => state.resetBookingDraft);
  const [selectedBookingOption, setSelectedBookingOption] = useState<BookingOption | null>(null);
  const bookingType = selectedBookingOption === "ocular" ? "ocular" : "stay";
  const isRoomBooking = selectedBookingOption === "room";
  const selectedOption = BOOKING_OPTIONS.find(option => option.id === selectedBookingOption);
  const calendarHeading = useRef<HTMLHeadingElement>(null);
  const optionButtons = useRef<Partial<Record<BookingOption, HTMLButtonElement>>>({});
  const previousBookingOption = useRef<BookingOption | null>(null);
  useEffect(() => {
    if (selectedBookingOption) {
      previousBookingOption.current = selectedBookingOption;
      calendarHeading.current?.focus({ preventScroll: true });
    } else if (previousBookingOption.current) {
      optionButtons.current[previousBookingOption.current]?.focus({ preventScroll: true });
    }
  }, [selectedBookingOption]);
  useEffect(() => {
    if (window.location.hash !== "#ocular") return;
    const timer = window.setTimeout(() => setSelectedBookingOption("ocular"), 0);
    return () => window.clearTimeout(timer);
  }, []);
  const [bookingMode, setBookingMode] = useState<BookingMode>("day");
  const [roomDurationHours, setRoomDurationHours] = useState<RoomDurationHours | null>(null);
  const [wholeDayVariant, setWholeDayVariant] = useState<WholeDayVariant>("day_to_night");
  const [selectedStayDate, setSelectedStayDate] = useState<Date | null>(null);
  const [customStartTime, setCustomStartTime] = useState("08:00");
  const [customEndTime, setCustomEndTime] = useState("11:00");
  const [customEndDate, setCustomEndDate] = useState("");
  const [stayError, setStayError] = useState<string | null>(null);
  const [selectedDate, setSelectedDate] = useState<Date | null>(null);
  const [selectedTime, setSelectedTime] = useState("");
  const [now, setNow] = useState(() => Date.now());
  const [bookingRef, setBookingRef] = useState("");
  const [currentMonth, setCurrentMonth] = useState(() => manilaCalendarDate(manilaDateKey(new Date())));
  const [visitScheduled, setVisitScheduled] = useState(false);
  const ocularSaving = useRef(false);
  const [confirmOcular, setConfirmOcular] = useState(false);
  const [maxBookingDate, setMaxBookingDate] = useState(() => maximumBookingDate(DEFAULT_ADVANCE_BOOKING_DAYS));
  const [ocularSubmitting, setOcularSubmitting] = useState(false);
  const [ocularError, setOcularError] = useState<string | null>(null);
  const [ocularAuthChecking, setOcularAuthChecking] = useState(false);
  const ocularAuthCheckingRef = useRef(false);
  const [ocularToast, setOcularToast] = useState<{ message: string } | null>(null);
  const [roomInventory, setRoomInventory] = useState<CustomerRoomInventory[]>([]);
  const [swimmingSessions, setSwimmingSessions] = useState<PrivateSwimmingCalendarSession[]>([]);
  const [reservedWindows, setReservedWindows] = useState<ReservedWindow[]>([]);
  const [blockedDateRanges, setBlockedDateRanges] = useState<MaintenanceWindow[]>([]);
  const [availabilityLoading, setAvailabilityLoading] = useState(true);
  const [availabilityError, setAvailabilityError] = useState(false);
  const [bookedOcularSlotsByDate, setBookedOcularSlotsByDate] = useState<Record<string, string[]>>({});
  const [availableTimes, setAvailableTimes] = useState<string[]>([]);

  useEffect(() => {
    const refreshClock = () => setNow(Date.now());
    const timer = window.setInterval(refreshClock, 15_000);
    window.addEventListener("focus", refreshClock);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", refreshClock);
    };
  }, []);

  useEffect(() => {
    let isMounted = true;

    const loadAvailability = async () => {
      try {
        const response = await fetch(`/api/ocular-time-slots?month=${manilaDateKey(currentMonth).slice(0, 7)}`, { cache: "no-store" });
        const result = await response.json();
        if (!response.ok || result.success === false) throw new Error("Unable to load ocular availability.");
        if (!isMounted) return;
        setAvailableTimes((result.slots ?? []).map((slot: { start_time: string; end_time: string }) => `${slot.start_time.slice(0, 5)}-${slot.end_time.slice(0, 5)}`));
        setBookedOcularSlotsByDate(result.unavailableByDate ?? {});
        setOcularError(null);
      } catch {
        if (isMounted) { setAvailableTimes([]); setOcularError("Unable to load ocular availability. Please refresh."); }
      }
    };

    void loadAvailability();
    const refresh = window.setInterval(loadAvailability, 15000);
    return () => { isMounted = false; window.clearInterval(refresh); };
  }, [currentMonth]);

  useEffect(() => {
    let active = true;
    let requestId = 0;
    const month = manilaDateKey(currentMonth).slice(0, 7);
    const loadAvailability = async () => {
      const currentRequest = ++requestId;
      try {
        const response = await fetch(isRoomBooking ? `/api/booking/rooms?month=${month}` : `/api/booking/availability?month=${month}`, { cache: "no-store" });
        if (!response.ok) throw new Error("Availability request failed.");
        const result = (await response.json()) as { reservations?: ReservedWindow[]; blockedDates?: MaintenanceWindow[]; rooms?: CustomerRoomInventory[]; maxBookingDate?: string; swimmingSessions?: PrivateSwimmingCalendarSession[] };
        if (!active || currentRequest !== requestId) return;
        setMaxBookingDate(result.maxBookingDate ?? maximumBookingDate(DEFAULT_ADVANCE_BOOKING_DAYS));
        setReservedWindows(result.reservations ?? []);
        setSwimmingSessions(result.swimmingSessions ?? []);
        setBlockedDateRanges(result.blockedDates ?? []);
        setRoomInventory(result.rooms ?? []);
        setAvailabilityError(false);
      } catch {
        if (active && currentRequest === requestId) setAvailabilityError(true);
      } finally {
        if (active && currentRequest === requestId) setAvailabilityLoading(false);
      }
    };
    setAvailabilityLoading(true);
    void loadAvailability();
    const refresh = setInterval(() => void loadAvailability(), 15_000);
    window.addEventListener("focus", loadAvailability);
    return () => {
      active = false;
      clearInterval(refresh);
      window.removeEventListener("focus", loadAvailability);
    };
  }, [currentMonth, isRoomBooking]);

  const handleContinueToReservation = () => {
    if (availabilityLoading || availabilityError) {
      setStayError("Booking availability is loading. Please try again shortly.");
      return;
    }
    if (!selectedStayDate) {
      setStayError("Please select a booking date.");
      return;
    }
    if (isRoomBooking && !selectedRoomSlot) {
      setStayError("Please select a 3-hour or 12-hour room stay and an available check-in time.");
      return;
    }
    const advanceIssue = advanceBookingIssue(toDateKey(selectedStayDate), maxBookingDate);
    if (advanceIssue) { setStayError(advanceIssue); return; }
    if (isRoomBooking && selectedRoomSlot) {
      if (!isRoomBookingStartAllowed(selectedRoomSlot.startDatetime)) {
        setNow(Date.now()); setStayError(ROOM_BOOKING_LEAD_MESSAGE); return;
      }
      resetBookingDraft();
      setBookingWindow("custom", selectedRoomSlot.startDatetime, selectedRoomSlot.endDatetime, { customStartTime: selectedRoomSlot.startTime, customEndTime: selectedRoomSlot.endTime, customEndDate: selectedRoomSlot.customEndDate, customDurationHours: roomDurationHours! });
      setBookingDraft({ commercialType: "room_accommodation", packageRateVersion: null, packageRates: null });
      setStayError(null); router.push("/booking/form"); return;
    }
    const selectedCustomEndDate =
      bookingMode === "custom"
        ? parseLocalDateValue(customEndDate || formatDateForStore(selectedStayDate))
        : null;

    if (bookingMode === "custom" && !selectedCustomEndDate) {
      setStayError("Please select a valid custom end date.");
      return;
    }

    if (!packageSchedule) { setStayError(packageRatesError ?? "Please wait while package prices load."); return; }
    const generatedWindow = buildBookingWindow({ packageTimes: packageSchedule?.times,
      bookingMode,
      date: toDateKey(selectedStayDate),
      wholeDayVariant,
      customStartTime,
      customEndTime,
      customEndDate: selectedCustomEndDate ? toDateKey(selectedCustomEndDate) : undefined,
    });

    if ("error" in generatedWindow) {
      setStayError(generatedWindow.error || "Invalid booking window.");
      return;
    }

    const validation = validateBookingWindow({
      bookingMode,
      startDatetime: generatedWindow.startDatetime,
      endDatetime: generatedWindow.endDatetime,
      wholeDayVariant,
      customStartTime,
      customEndTime,
    }, packageSchedule?.times);

    if (!validation.valid) {
      setStayError(validation.message || "Invalid booking window.");
      return;
    }

    if (!isBookingStartAllowed(generatedWindow.startDatetime)) {
      setStayError(BOOKING_LEAD_MESSAGE);
      return;
    }

    if (!isBookingWindowAvailable(generatedWindow.startDatetime, generatedWindow.endDatetime)) {
      setStayError("This time is already reserved or blocked for maintenance. Choose another time or package.");
      return;
    }

    setStayError(null);
    resetBookingDraft();
    setBookingWindow(bookingMode, generatedWindow.startDatetime, generatedWindow.endDatetime, {
      wholeDayVariant,
      customStartTime,
      customEndTime,
      customEndDate:
        bookingMode === "custom"
          ? formatDateForStore(selectedCustomEndDate ?? selectedStayDate)
          : "",
      customDurationHours: generatedWindow.customDurationHours,
    });
    setBookingDraft({ packageRateVersion: packageSchedule.version, packageRates: packageSchedule.rates });
    router.push("/booking/form");
  };

  const formatTimeSlot = (slot: string) => {
    if (!slot.includes("-")) return slot;

    const [start, end] = slot.split("-");

    const toLabel = (time: string) => {
      const [hourRaw, minute] = time.split(":");
      const hour = Number(hourRaw);
      if (Number.isNaN(hour) || !minute) return time;

      const period = hour >= 12 ? "PM" : "AM";
      const normalizedHour = hour % 12 === 0 ? 12 : hour % 12;
      return `${normalizedHour}:${minute} ${period}`;
    };

    return `${toLabel(start)} - ${toLabel(end)}`;
  };

  const getDaysInMonth = (date: Date) => {
    const days = manilaMonthDate(date, 1, 0).getUTCDate();
    const firstDay = manilaMonthDate(date).getUTCDay();
    return { days, firstDay };
  };

  const isBookingWindowAvailable = (start: string, end: string) => {
    if (isRoomBooking) return roomInventory.some(r => !r.private_swimming_only && !r.unavailable && isWindowAvailable(start, end, r.blocks));
    if (!isWindowAvailable(start, end, reservedWindows)) return false;
    if (blockedDateRanges.some(block => maintenanceOverlaps(start, end, block))) return false;
    return true;
  };

  const roomSlotAvailable = (slot: NonNullable<ReturnType<typeof buildRoomStayWindow>>) =>
    isRoomBookingStartAllowed(slot.startDatetime, now) && isBookingWindowAvailable(slot.startDatetime, slot.endDatetime);
  const firstRoomTimeSlot = (date: Date, duration: RoomDurationHours) => {
    const dateKey = toDateKey(date);
    if ((!isRoomBooking && !packageSchedule) || dateKey < manilaDateKey(new Date(now)) || advanceBookingIssue(dateKey, maxBookingDate)) return null;
    if (blockedDateRanges.some(block => !block.start_datetime && !block.end_datetime && block.start_date <= dateKey && block.end_date >= dateKey)) return null;
    for (const startTime of ROOM_CHECK_IN_TIMES) {
      const slot = buildRoomStayWindow(dateKey, startTime, duration)!;
      if (roomSlotAvailable(slot)) return slot;
    }
    return null;
  };
  const availableRoomSlots = isRoomBooking && selectedStayDate
    ? { 3: firstRoomTimeSlot(selectedStayDate, 3), 12: firstRoomTimeSlot(selectedStayDate, 12) }
    : null;
  const roomWindow = isRoomBooking && selectedStayDate && roomDurationHours
    ? buildRoomStayWindow(toDateKey(selectedStayDate), customStartTime, roomDurationHours) : null;
  const selectedRoomSlot = roomWindow && roomSlotAvailable(roomWindow) ? roomWindow : null;
  const selectRoomTimeSlot = (duration: RoomDurationHours, slot: NonNullable<ReturnType<typeof buildRoomStayWindow>>) => {
    setRoomDurationHours(duration);
    setCustomStartTime(slot.startTime);
    setCustomEndTime(slot.endTime);
    setCustomEndDate(slot.customEndDate);
    setStayError(null);
  };

  const packageAvailable = (date: Date, mode: BookingMode, variant: WholeDayVariant = "day_to_night") => {
    if (!packageSchedule || advanceBookingIssue(toDateKey(date), maxBookingDate)) return false;
    const window = buildBookingWindow({ packageTimes: packageSchedule?.times, bookingMode: mode, date: toDateKey(date), wholeDayVariant: variant });
    return typeof window.startDatetime === "string" && typeof window.endDatetime === "string" &&
      isBookingStartAllowed(window.startDatetime, now) &&
      isBookingWindowAvailable(window.startDatetime, window.endDatetime);
  };

  const dateAvailability = (date: Date) => ({
    day: packageAvailable(date, "day"),
    night: packageAvailable(date, "night"),
    whole: packageAvailable(date, "whole_day", "day_to_night") || packageAvailable(date, "whole_day", "night_to_day"),
  });

  const isDateBooked = (date: Date) => {
    if (advanceBookingIssue(toDateKey(date), maxBookingDate)) return true;
    if (isRoomBooking) return !firstRoomTimeSlot(date, 3);
    if (bookingMode !== "custom") return !packageAvailable(date, bookingMode, wholeDayVariant);
    const { day, night, whole } = dateAvailability(date);
    return !day && !night && !whole;
  };

  const selectedModeLabel = bookingMode === "whole_day" ? wholeDayVariant === "day_to_night" ? "Whole Day – Daytime" : "Whole Day – Overnight" : bookingMode === "night" ? "Night" : bookingMode === "custom" ? "Custom" : "Day";

  const isDateSelected = (date: Date) => {
    if (!selectedStayDate) return false;
    return toDateKey(date) === toDateKey(selectedStayDate);
  };

  const handleDateClick = (date: Date) => {
    if (bookingType === "ocular") {
      const isPast = toDateKey(date) < manilaDateKey(new Date());
      if (!isPast) {
        setSelectedDate(date);
        setSelectedTime("");
      }
    } else {
      if (availabilityLoading || availabilityError || isDateBooked(date)) return;

      const isPast = toDateKey(date) < manilaDateKey(new Date());
      if (isPast) return;

      setSelectedStayDate(date);
      if (isRoomBooking) {
        setRoomDurationHours(null);
        setCustomEndDate(toDateKey(date));
        setStayError(null);
        return;
      }
      if (bookingMode === "custom") {
        if (!customEndDate) {
          setCustomEndDate(formatDateForStore(date));
        } else {
          const parsedEnd = parseLocalDateValue(customEndDate);
          if (!parsedEnd || parsedEnd < date) {
            setCustomEndDate(formatDateForStore(date));
          }
        }
      }
      setStayError(null);
    }
  };

  const handleOcularSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (ocularAuthCheckingRef.current || ocularSaving.current) return;

    if (!selectedDate || !selectedTime) {
      setOcularError("Please select both date and time for your ocular visit.");
      return;
    }

    if (!isOcularSlotStartAllowed(toDateKey(selectedDate), selectedTime.split("-")[0])) {
      setOcularError(BOOKING_LEAD_MESSAGE);
      return;
    }

    ocularAuthCheckingRef.current = true;
    setOcularAuthChecking(true);
    try {
      const supabase = createClient();
      const { data: { user }, error } = await supabase.auth.getUser();
      if (error || !await customerAccountUser(supabase, user)) {
        setOcularToast({ message: "Please log in first to schedule an ocular visit." });
        return;
      }
      setOcularToast(null);
      setConfirmOcular(true);
    } catch {
      setOcularToast({ message: "Unable to verify your account. Please try again." });
    } finally {
      ocularAuthCheckingRef.current = false;
      setOcularAuthChecking(false);
    }
  };

  const submitOcular = async () => {
    if (ocularSaving.current || !selectedDate || !selectedTime) return;
    if (!isOcularSlotStartAllowed(toDateKey(selectedDate), selectedTime.split("-")[0])) { setConfirmOcular(false); setOcularError(BOOKING_LEAD_MESSAGE); return; }
    ocularSaving.current = true;
    setOcularSubmitting(true);
    setOcularError(null);

    try {
      const formattedDate = formatDateForStore(selectedDate);

      const response = await fetch("/api/ocular-visits", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          scheduledDate: formattedDate,
          timeSlot: selectedTime,
        }),
      });

      const json = (await response.json()) as {
        success?: boolean;
        message?: string;
        ocularVisit?: { reference?: string };
      };

      if (!response.ok || !json.success) {
        if (response.status === 401) {
          setOcularToast({ message: "Please log in first to schedule an ocular visit." });
          return;
        }
        setOcularError(json.message || "Failed to schedule ocular visit.");
        setOcularSubmitting(false);
        return;
      }

      setBookingRef(json.ocularVisit?.reference || "");
      setVisitScheduled(true);
    } catch {
      setOcularError("Unable to schedule ocular visit right now. Please try again.");
    } finally {
      ocularSaving.current = false; setOcularSubmitting(false); setConfirmOcular(false);
    }
  };

  const nextMonth = () => {
    if (isRoomBooking && toDateKey(currentMonth).slice(0, 7) >= maxBookingDate.slice(0, 7)) return;
    setSelectedStayDate(null);
    setCurrentMonth(manilaMonthDate(currentMonth, 1));
  };

  const prevMonth = () => {
    setSelectedStayDate(null);
    setCurrentMonth(manilaMonthDate(currentMonth, -1));
  };

  const { days, firstDay } = getDaysInMonth(currentMonth);
  const monthNames = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
  const selectedOcularDateKey = selectedDate ? toDateKey(selectedDate) : "";
  const bookedSlotsForSelectedDate = selectedOcularDateKey
    ? bookedOcularSlotsByDate[selectedOcularDateKey] ?? []
    : [];
  const selectedOcularTimeAllowed = selectedOcularDateKey && selectedTime
    ? !bookedSlotsForSelectedDate.includes(selectedTime) && isOcularSlotStartAllowed(selectedOcularDateKey, selectedTime.split("-")[0], now)
    : false;
  const earliestCustomStart = new Date(Math.ceil((now + 30 * 60_000) / 60_000) * 60_000);
  const earliestCustomClock = earliestCustomStart.toLocaleTimeString("en-GB", { timeZone: "Asia/Manila", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const customStartMinimum = selectedStayDate && toDateKey(selectedStayDate) === manilaDateKey(new Date(now))
    ? manilaDateKey(earliestCustomStart) === toDateKey(selectedStayDate)
      ? earliestCustomClock > "08:00" ? earliestCustomClock : "08:00"
      : "22:01"
    : "08:00";

  // Success screen for ocular visit
  if (visitScheduled) {
    return (
      <div className="min-h-screen bg-base flex items-center justify-center px-4">
        <BookingGuide page="visit-scheduled" />
        <div className="max-w-2xl w-full bg-white rounded-3xl shadow-2xl p-5 sm:p-12 text-center">
          <div className="w-20 h-20 bg-accent/20 rounded-full flex items-center justify-center mx-auto mb-6">
            <svg className="w-12 h-12 text-accent" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 7V3m8 4V3m-9 8h10M5 21h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z" />
            </svg>
          </div>
          <h1 className="text-4xl font-bold text-neutral mb-4">Visit Scheduled!</h1>
          <p className="text-xl text-neutral/70 mb-8">We look forward to showing you around</p>

          <div data-booking-guide="visit-confirmation" className="booking-summary bg-base p-4 sm:p-8 rounded-2xl mb-8">
            <h2 className="text-2xl font-bold text-neutral mb-6">Visit Details</h2>
            <div className="space-y-4 text-left">
              <div className="flex justify-between">
                <span className="text-neutral/70">Booking Reference</span>
                <span className="font-bold text-primary">{bookingRef}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-neutral/70">Visit Date</span>
                <span className="font-semibold text-neutral">{formatManilaDate(selectedDate)}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-neutral/70">Time</span>
                <span className="font-semibold text-neutral">{formatTimeSlot(selectedTime)}</span>
              </div>
            </div>
          </div>

          <div className="bg-accent/10 p-6 rounded-2xl mb-8 text-left">
            <h3 className="font-bold text-neutral mb-3">What to Expect</h3>
            <ul className="space-y-2 text-sm text-neutral/80">
              <li className="flex items-start gap-2">
                <svg className="w-5 h-5 text-accent mt-0.5 shrink-0" fill="currentColor" viewBox="0 0 20 20">
                  <path fillRule="evenodd" d="M10 18a8 8 0 100-16 8 8 0 000 16zm3.707-9.293a1 1 0 00-1.414-1.414L9 10.586 7.707 9.293a1 1 0 00-1.414 1.414l2 2a1 1 0 001.414 0l4-4z" clipRule="evenodd" />
                </svg>
                Guided tour of our facilities and amenities
              </li>
              <li className="flex items-start gap-2">
                <svg className="w-5 h-5 text-accent mt-0.5 shrink-0" fill="currentColor" viewBox="0 0 20 20">
                  <path fillRule="evenodd" d="M10 18a8 8 0 100-16 8 8 0 000 16zm3.707-9.293a1 1 0 00-1.414-1.414L9 10.586 7.707 9.293a1 1 0 00-1.414 1.414l2 2a1 1 0 001.414 0l4-4z" clipRule="evenodd" />
                </svg>
                View of available room types
              </li>
              <li className="flex items-start gap-2">
                <svg className="w-5 h-5 text-accent mt-0.5 shrink-0" fill="currentColor" viewBox="0 0 20 20">
                  <path fillRule="evenodd" d="M10 18a8 8 0 100-16 8 8 0 000 16zm3.707-9.293a1 1 0 00-1.414-1.414L9 10.586 7.707 9.293a1 1 0 00-1.414 1.414l2 2a1 1 0 001.414 0l4-4z" clipRule="evenodd" />
                </svg>
                Complimentary refreshments
              </li>
              <li className="flex items-start gap-2">
                <svg className="w-5 h-5 text-accent mt-0.5 shrink-0" fill="currentColor" viewBox="0 0 20 20">
                  <path fillRule="evenodd" d="M10 18a8 8 0 100-16 8 8 0 000 16zm3.707-9.293a1 1 0 00-1.414-1.414L9 10.586 7.707 9.293a1 1 0 00-1.414 1.414l2 2a1 1 0 001.414 0l4-4z" clipRule="evenodd" />
                </svg>
                Opportunity to ask questions
              </li>
            </ul>
          </div>

          <div className="flex flex-col sm:flex-row gap-4">
            <Link href="/" className="flex-1">
              <button className="w-full bg-neutral/10 text-neutral px-6 py-4 rounded-full font-semibold hover:bg-neutral/20 transition-colors">
                Return Home
              </button>
            </Link>
            <Link href="/manage" className="flex-1">
              <button className="w-full bg-primary text-base px-6 py-4 rounded-full font-semibold hover:bg-primary/90 transition-all transform hover:scale-105">
                Manage Booking
              </button>
            </Link>
          </div>
        </div>
      </div>
    );
  }

  const summaryWindow = selectedStayDate && (!isRoomBooking || selectedRoomSlot) ? buildBookingWindow({ packageTimes: packageSchedule?.times,
    bookingMode,
    date: toDateKey(selectedStayDate),
    wholeDayVariant,
    customStartTime,
    customEndTime,
    customEndDate: bookingMode === "custom"
      ? customEndDate || toDateKey(selectedStayDate)
      : undefined,
  }) : null;
  const validSummaryWindow = summaryWindow && "startDatetime" in summaryWindow
    && typeof summaryWindow.startDatetime === "string"
    && typeof summaryWindow.endDatetime === "string"
    && validateBookingWindow({
      bookingMode,
      startDatetime: summaryWindow.startDatetime,
      endDatetime: summaryWindow.endDatetime,
      wholeDayVariant,
      customStartTime,
      customEndTime,
    }, packageSchedule?.times).valid ? { startDatetime: summaryWindow.startDatetime, endDatetime: summaryWindow.endDatetime } : null;
  const summaryPricing = !isRoomBooking && validSummaryWindow && packageSchedule ? computeBookingPricing({
    bookingMode,
    startDatetime: validSummaryWindow.startDatetime,
    endDatetime: validSummaryWindow.endDatetime,
    adultCount: 1,
    childCount: 0,
  }, packageSchedule.rates) : null;
  const formatSummaryDate = (value: string) => new Date(value).toLocaleString("en-PH", {
    timeZone: "Asia/Manila", month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit",
  });

  return (
    <div className="min-h-screen bg-base">
      <Navigation />
      <BookingGuide page={!selectedBookingOption ? "selection" : isRoomBooking ? "room" : bookingType === "stay" ? "dates" : "ocular"} publicSwimming={selectedBookingOption === "public"} disabled={ocularSubmitting} />

      {/* Hero Section */}
      <section className="relative h-80 flex items-center justify-center overflow-hidden mt-20">
        <Image 
          src={bookingType === "stay" ? "/website_cover.jpg" : "/website_photo.jpg"}
          alt={bookingType === "stay" ? "Book Resort" : "Ocular Visit"}
          fill 
          className="object-cover brightness-75" 
          priority
        />
        <div className="absolute inset-0 bg-neutral/40"></div>
        <div className="relative z-10 text-center px-4">
          <h1 ref={calendarHeading} tabIndex={-1} className="text-4xl sm:text-6xl font-bold text-base mb-4 focus:outline-none">
            {!selectedBookingOption ? "Plan Your Resort Visit" : selectedOption?.label}
          </h1>
          <p className="text-xl text-base/90">
            {!selectedBookingOption ? "Choose how you want to enjoy the resort" : bookingType === "stay" ? "Select your dates and reserve paradise" : "See the resort before your stay"}
          </p>
        </div>
      </section>

      {/* Booking Type Selector */}
      {!selectedBookingOption ? (
      <section data-booking-guide="booking-type" aria-labelledby="booking-options-heading" className="py-12 sm:py-16 px-4">
        <div className="max-w-6xl mx-auto">
          <div className="text-center mb-8">
            <h2 id="booking-options-heading" className="text-2xl sm:text-3xl font-bold text-neutral mb-3">What would you like to book?</h2>
            <p className="text-neutral/70">Select an option to view the calendar and choose your dates.</p>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-5">
            {BOOKING_OPTIONS.map(option => (
              <button
                key={option.id}
                ref={element => { if (element) optionButtons.current[option.id] = element; }}
                type="button"
                aria-labelledby={`booking-option-${option.id}`}
                onClick={() => {
                  if (previousBookingOption.current !== option.id) {
                    setSelectedStayDate(null);
                    setSelectedDate(null);
                    setSelectedTime("");
                    setRoomDurationHours(null);
                    if (option.id === "room") setBookingMode("custom");
                    else if (previousBookingOption.current === "room") setBookingMode("day");
                  }
                  setBookingRef("");
                  setStayError(null);
                  setSelectedBookingOption(option.id);
                }}
                className="group flex flex-col items-start rounded-3xl border border-neutral/10 bg-white p-6 text-left shadow-sm transition-all hover:border-primary hover:shadow-lg focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-primary"
              >
                <span className={`mb-6 flex h-14 w-14 items-center justify-center rounded-2xl ${option.id === "ocular" ? "bg-accent/15 text-accent" : "bg-primary/15 text-primary"}`}>
                  <svg aria-hidden="true" className="h-7 w-7" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24"><path d={option.icon} /></svg>
                </span>
                <span id={`booking-option-${option.id}`} className="mb-3 text-xl font-bold text-neutral">{option.label}</span>
                <span className="mb-6 text-base text-neutral/70">{option.description}</span>
                <span className="mt-auto text-sm font-semibold text-neutral group-hover:text-primary">Select dates</span>
              </button>
            ))}
          </div>
        </div>
      </section>
      ) : (
      <>
      {/* Booking Section */}
      <section className="py-10 sm:py-16 px-4">
        <div className="max-w-6xl mx-auto">
          <div data-booking-guide="booking-type" className="mb-4">
            <button
              type="button"
              aria-label="Back to booking options"
              title="Back to booking options"
              disabled={ocularSubmitting || ocularAuthChecking}
              onClick={() => {
                setSelectedBookingOption(null);
                if (window.location.hash === "#ocular") window.history.replaceState(null, "", window.location.pathname + window.location.search);
              }}
              className="inline-flex h-12 w-12 shrink-0 items-center justify-center rounded-full border border-neutral/20 bg-white text-neutral transition-colors hover:bg-neutral/5 focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-primary disabled:opacity-50"
            >
              <svg aria-hidden="true" className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24"><path d="M19 12H5m7 7-7-7 7-7" /></svg>
            </button>
          </div>
          {bookingType === "ocular" && (
            <div className="bg-accent/10 p-6 rounded-2xl mb-8">
              <div className="flex items-start gap-3">
              <svg className="w-6 h-6 text-accent mt-0.5 shrink-0" fill="currentColor" viewBox="0 0 20 20">
                  <path fillRule="evenodd" d="M18 10a8 8 0 11-16 0 8 8 0 0116 0zm-7-4a1 1 0 11-2 0 1 1 0 012 0zM9 9a1 1 0 000 2v3a1 1 0 001 1h1a1 1 0 100-2v-3a1 1 0 00-1-1H9z" clipRule="evenodd" />
                </svg>
                <div>
                  <h3 className="font-bold text-neutral mb-2">For First-Time Guests</h3>
                  <p className="text-neutral/80">Schedule an ocular visit to tour our facilities before your reservation. This optional service helps you familiarize yourself with the resort and plan your stay better.</p>
                </div>
              </div>
            </div>
          )}

          {selectedBookingOption === "public" && <PublicSwimmingSelection onChoose={(type, slot) => {
            resetBookingDraft(); setBookingWindow(type.mode, slot.startDatetime, slot.endDatetime);
            setBookingDraft({ commercialType: "public_swimming", publicSwimmingType: type, packageRates: null, packageRateVersion: null });
            router.push("/booking/form");
          }} />}
          {bookingType === "stay" && !isRoomBooking && selectedBookingOption !== "public" && (
            <div data-booking-guide="booking-mode" className="bg-primary/5 p-4 sm:p-5 rounded-2xl mb-6">
              <PrivatePackageDetails />
              <h3 className="font-bold text-neutral mb-3">Select Booking Mode</h3>
              <div className={`grid gap-3 ${ENABLE_CUSTOM_BOOKING ? "sm:grid-cols-2 lg:grid-cols-4" : "sm:grid-cols-3"}`}>
                {(() => {
                  const modes: { value: BookingMode; label: string; subtitle: string }[] = [
                    { value: "day", label: "Day", subtitle: packageTimesLabel("day", packageSchedule?.times) },
                    { value: "night", label: "Night", subtitle: packageTimesLabel("night", packageSchedule?.times) },
                    { value: "whole_day", label: "Whole-Day", subtitle: "Choose a time slot below" },
                  ];

                  if (ENABLE_CUSTOM_BOOKING) {
                    modes.push({ value: "custom", label: "Custom", subtitle: "8:00 AM - 10:00 PM" });
                  }

                  return modes.map((mode) => (
                    <button
                      key={mode.value}
                      type="button"
                      aria-pressed={bookingMode === mode.value}
                      onClick={() => {
                        setBookingMode(mode.value as BookingMode);
                        if (selectedStayDate && mode.value !== "custom" && !packageAvailable(selectedStayDate, mode.value, wholeDayVariant)) setSelectedStayDate(null);
                        if (mode.value === "custom" && selectedStayDate && !customEndDate) {
                          setCustomEndDate(formatDateForStore(selectedStayDate));
                        }
                        setStayError(null);
                      }}
                      className={`rounded-xl border px-4 py-3 text-left transition-colors ${
                        bookingMode === mode.value
                          ? "border-primary bg-white"
                          : "border-neutral/20 bg-white/60 hover:border-primary/40"
                      } disabled:cursor-not-allowed disabled:opacity-40`}
                    >
                      <p className="font-semibold text-neutral">{mode.label}</p>
                      <p className="text-xs text-neutral/70">{mode.subtitle}</p>
                    </button>
                  ));
                })()}
              </div>

              {bookingMode === "whole_day" && (
                <div className="mt-3 grid md:grid-cols-2 gap-3">
                  <button
                    type="button"
                    aria-pressed={wholeDayVariant === "day_to_night"}
                    onClick={() => { setWholeDayVariant("day_to_night"); setStayError(null); if (selectedStayDate && !packageAvailable(selectedStayDate, "whole_day", "day_to_night")) setSelectedStayDate(null); }}
                    className={`rounded-lg border px-4 py-3 text-sm text-left disabled:cursor-not-allowed disabled:opacity-40 ${wholeDayVariant === "day_to_night" ? "border-primary bg-white" : "border-neutral/20 bg-white/60"}`}
                  >
                    <p className="font-semibold text-neutral">Whole Day – Daytime</p>
                    <p className="text-neutral/70">{formatPackageTimeSlot((packageSchedule?.times ?? DEFAULT_PACKAGE_TIMES).whole_day.day_to_night)}</p>
                  </button>
                  <button
                    type="button"
                    aria-pressed={wholeDayVariant === "night_to_day"}
                    onClick={() => { setWholeDayVariant("night_to_day"); setStayError(null); if (selectedStayDate && !packageAvailable(selectedStayDate, "whole_day", "night_to_day")) setSelectedStayDate(null); }}
                    className={`rounded-lg border px-4 py-3 text-sm text-left disabled:cursor-not-allowed disabled:opacity-40 ${wholeDayVariant === "night_to_day" ? "border-primary bg-white" : "border-neutral/20 bg-white/60"}`}
                  >
                    <p className="font-semibold text-neutral">Whole Day – Overnight</p>
                    <p className="text-neutral/70">{formatPackageTimeSlot((packageSchedule?.times ?? DEFAULT_PACKAGE_TIMES).whole_day.night_to_day)}</p>
                  </button>
                </div>
              )}

              {bookingMode === "custom" && (
                <div className="mt-3 grid sm:grid-cols-2 gap-3">
                  <div className="sm:col-span-2">
                    <label className="block text-xs font-semibold text-neutral/70 mb-1">Custom End Date</label>
                    <input
                      type="date"
                      value={customEndDate}
                      min={selectedStayDate ? formatDateForStore(selectedStayDate) : undefined}
                      onChange={(event) => {
                        setCustomEndDate(event.target.value);
                        setStayError(null);
                      }}
                      disabled={!selectedStayDate || availabilityLoading || availabilityError}
                      className="w-full rounded-lg border border-neutral/20 px-3 py-2 disabled:bg-neutral/10"
                    />
                    <p className="mt-1 text-xs text-neutral/60">Start date comes from the calendar selection.</p>
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-neutral/70 mb-1">Custom Start Time</label>
                    <input
                      type="time"
                      value={customStartTime}
                      min={customStartMinimum}
                      max="22:00"
                      onChange={(event) => {
                        setCustomStartTime(event.target.value);
                        setStayError(null);
                      }}
                      className="w-full rounded-lg border border-neutral/20 px-3 py-2"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-neutral/70 mb-1">Custom End Time</label>
                    <input
                      type="time"
                      value={customEndTime}
                      min="08:00"
                      max="22:00"
                      onChange={(event) => {
                        setCustomEndTime(event.target.value);
                        setStayError(null);
                      }}
                      className="w-full rounded-lg border border-neutral/20 px-3 py-2"
                    />
                  </div>
                </div>
              )}

              {ENABLE_CUSTOM_BOOKING && bookingMode === "custom" && <p className="text-xs text-neutral/70 mt-3">
                Custom bookings must stay within 8:00 AM to 10:00 PM and be at least 3 hours.
              </p>}
            </div>
          )}
          

          {selectedBookingOption !== "public" && <form
            onSubmit={(e) => {
              if (bookingType === "ocular") {
                handleOcularSubmit(e);
                return;
              }
              e.preventDefault();
            }}
          >
            <div className="grid lg:grid-cols-3 gap-8">
            {/* Calendar */}
            <div className="lg:col-span-2">
              <div className="bg-white rounded-3xl shadow-xl p-4 sm:p-8">
                <div className="flex flex-wrap items-center justify-between gap-3 mb-6 sm:mb-8">
                  <h2 className="text-xl sm:text-3xl font-bold text-neutral">
                    {bookingType === "stay" ? "Select Booking Date" : "Select Visit Date"}
                  </h2>
                  <div className="flex gap-2">
                    <button type="button" onClick={prevMonth} aria-label="Previous month" className="p-2 hover:bg-neutral/5 rounded-lg transition-colors">
                      <svg className="w-6 h-6 text-neutral" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" />
                      </svg>
                    </button>
                    <button type="button" onClick={nextMonth} disabled={isRoomBooking && toDateKey(currentMonth).slice(0, 7) >= maxBookingDate.slice(0, 7)} aria-label="Next month" className="p-2 hover:bg-neutral/5 rounded-lg transition-colors">
                      <svg className="w-6 h-6 text-neutral" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
                      </svg>
                    </button>
                  </div>
                </div>

                {selectedBookingOption === "private" && <div className="mb-4 rounded-xl bg-primary/5 p-3 text-sm">
                  <p className="mb-2 font-semibold">Private swimming session availability</p>
                  <div className="max-h-64 space-y-2 overflow-y-auto">{swimmingSessions.filter(s => s.booking_date.startsWith(toDateKey(currentMonth).slice(0, 7))).map(s => <p key={`${s.booking_date}-${s.period}`}>
                    {s.booking_date} · {s.period === "day" ? "Day" : "Night / Overnight"}: {s.reason ?? "Available"} · {SWIMMING_MODE_LABELS[s.access_mode]}
                  </p>)}</div>
                </div>}
                {bookingType === "stay" && <p className="mb-4 text-sm text-neutral/70" aria-live="polite">{isRoomBooking ? "Select a date to see 3-hour and 12-hour room stays" : `Showing dates available for ${selectedModeLabel}`}, through {maxBookingDate}. Unavailable dates are disabled.</p>}
                <div className="mb-6">
                  <h3 className="text-lg sm:text-2xl font-semibold text-neutral text-center mb-2">
                    {monthNames[currentMonth.getUTCMonth()]} {currentMonth.getUTCFullYear()}
                  </h3>
                  {bookingType === "stay" && availabilityLoading && <p className="text-center text-sm text-neutral/60">Loading available dates...</p>}
                  {bookingType === "stay" && availabilityError && <p role="alert" className="text-center text-sm text-red-700">Unable to load available dates. Retrying automatically.</p>}
                </div>

                {/* Calendar Grid */}
                <div className="grid grid-cols-7 gap-1 sm:gap-2 mb-4">
                  {["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].map((day) => (
                    <div key={day} className="text-center text-[10px] font-semibold text-neutral/70 py-2 sm:text-sm">
                      {day}
                    </div>
                  ))}
                </div>

                <div data-booking-guide="dates-calendar" className="grid grid-cols-7 gap-1 sm:gap-2">
                  {Array.from({ length: firstDay }).map((_, index) => (
                    <div key={`empty-${index}`} className="aspect-square"></div>
                  ))}
                  {Array.from({ length: days }).map((_, index) => {
                    const date = manilaMonthDate(currentMonth, 0, index + 1);
                    const isPast = toDateKey(date) < manilaDateKey(new Date(now));

                    if (bookingType === "ocular") {
                      const isSelected = selectedDate ? toDateKey(selectedDate) === toDateKey(date) : false;
                      return (
                        <button
                          key={index}
                          type="button"
                          onClick={() => handleDateClick(date)}
                          disabled={isPast}
                          className={`min-h-11 aspect-square rounded-lg flex items-center justify-center font-medium transition-all
                            ${isPast ? "text-neutral/30 cursor-not-allowed" : ""}
                            ${isSelected ? "bg-accent text-base" : ""}
                            ${!isPast && !isSelected ? "hover:bg-accent/10 text-neutral" : ""}
                          `}
                        >
                          {index + 1}
                        </button>
                      );
                    } else if (isRoomBooking) {
                      const isBooked = !firstRoomTimeSlot(date, 3);
                      const isMaintenance = blockedDateRanges.some(block => !block.start_datetime && !block.end_datetime && block.start_date <= toDateKey(date) && block.end_date >= toDateKey(date));
                      const label = isPast ? "Past date" : advanceBookingIssue(toDateKey(date), maxBookingDate)
                        ?? (isMaintenance ? "Closed for maintenance" : isBooked ? "No available room check-in times" : "Room check-in available");
                      return (
                        <button
                          key={index}
                          type="button"
                          onClick={() => handleDateClick(date)}
                          disabled={availabilityLoading || availabilityError || isBooked || isPast}
                          aria-label={`${toDateKey(date)}: ${label}`}
                          title={label}
                          style={isMaintenance ? { backgroundColor: "#6A7282", color: "#FFFFFF" } : undefined}
                          className={`min-h-11 aspect-square rounded-lg flex items-center justify-center font-medium transition-colors ${isBooked || isPast ? "bg-neutral/20 text-neutral/40 cursor-not-allowed" : isDateSelected(date) ? "bg-primary text-base" : "text-neutral hover:bg-primary/10"}`}
                        >
                          {index + 1}
                        </button>
                      );
                    } else {
                    const { day, night, whole } = dateAvailability(date);
                    const selectedWindow = bookingMode === "custom" ? null : buildBookingWindow({ packageTimes: packageSchedule?.times, bookingMode, date: toDateKey(date), wholeDayVariant });
                    const isMaintenance = selectedWindow && typeof selectedWindow.startDatetime === "string" && typeof selectedWindow.endDatetime === "string"
                      ? blockedDateRanges.some(block => maintenanceOverlaps(selectedWindow.startDatetime!, selectedWindow.endDatetime!, block))
                      : blockedDateRanges.some(block => block.start_date <= toDateKey(date) && block.end_date >= toDateKey(date));
                    const isBooked = isDateBooked(date);
                    const noRemainingStarts = PACKAGE_TIME_KEYS.every(key => !isBookingStartAllowed(
                      `${toDateKey(date)}T${packageTimeSlot(packageSchedule?.times ?? DEFAULT_PACKAGE_TIMES,key).start}:00+08:00`,now));
                    const advanceIssue = advanceBookingIssue(toDateKey(date), maxBookingDate);
                    const sessionDetails = swimmingSessions.filter(s => s.booking_date === toDateKey(date));
                    const sessionDescription = sessionDetails.map(s => `${s.period === "day" ? "Day" : "Night / Overnight"}: ${s.reason ?? "Available"} (${SWIMMING_MODE_LABELS[s.access_mode]})`).join("; ");
                    const policyReason = sessionDetails.find(s => s.period === bookingMode)?.reason;
                    const unavailableLabel = policyReason ?? advanceIssue ?? (isMaintenance ? "Closed for maintenance" : noRemainingStarts ? "No remaining start times" : !day && !night && !whole ? "Fully booked" : `Unavailable for ${selectedModeLabel}`);
                    const isSelected = isDateSelected(date);

                      return (
                        <button
                          key={index}
                          type="button"
                          onClick={() => handleDateClick(date)}
                          disabled={availabilityLoading || availabilityError || isBooked || isPast}
                          aria-label={`${toDateKey(date)}: ${isBooked ? unavailableLabel : `${day ? "day available" : "day unavailable"}, ${night ? "night available" : "night unavailable"}, ${whole ? "whole day available" : "whole day unavailable"}`}`}
                          title={sessionDescription || (isBooked ? unavailableLabel : `${day ? "Day available" : "Day unavailable"} · ${night ? "Night available" : "Night unavailable"} · ${whole ? "Whole day available" : "Whole day unavailable"}`)}
                          style={isMaintenance ? { backgroundColor: "#6A7282", border: "1px solid #6A7282", color: "#FFFFFF" } : undefined}
                          className={`min-h-11 aspect-square rounded-lg flex flex-col items-center justify-center font-medium transition-all
                            ${isMaintenance ? "border border-gray-500 bg-gray-500 text-white cursor-not-allowed" : isBooked ? "bg-neutral/20 text-neutral/40 cursor-not-allowed" : ""}
                            ${isPast && !isBooked ? "text-neutral/30 cursor-not-allowed" : ""}
                            ${isSelected && !isBooked ? "bg-primary text-base" : ""}
                            ${!isBooked && !isPast && !isSelected ? (day && night ? "hover:bg-primary/10 text-neutral" : "bg-amber-50 text-amber-900 hover:bg-amber-100") : ""}
                          `}
                        >
                          <span>{index + 1}</span>
                          {!isBooked && !isPast && <span className="text-[9px] leading-tight">{day && night ? "Day · Night" : day ? "Day only" : night ? "Night only" : "Whole day only"}</span>}
                        </button>
                      );
                    }
                  })}
                </div>

                {/* Legend */}
                <div className="flex flex-wrap gap-6 mt-8 pt-6 border-t border-neutral/10">
                  {bookingType === "stay" ? (
                    <>
                      <div className="flex items-center gap-2">
                        <div className="w-4 h-4 bg-primary rounded"></div>
                        <span className="text-sm text-neutral/70">Selected</span>
                      </div>
                      <div className="flex items-center gap-2">
                        <div className="w-4 h-4 bg-neutral/20 rounded"></div>
                        <span className="text-sm text-neutral/70">Fully booked / Unavailable</span>
                      </div>
                      <div className="flex items-center gap-2"><div className="h-4 w-4 rounded bg-gray-500" style={{ backgroundColor: "#6A7282" }} /><span className="text-sm text-neutral/70">Closed for maintenance</span></div>
                      {!isRoomBooking && <div className="flex items-center gap-2">
                        <div className="w-4 h-4 bg-amber-50 rounded"></div>
                        <span className="text-sm text-neutral/70">Day or night available</span>
                      </div>}
                      <div className="flex items-center gap-2">
                        <div className="w-4 h-4 border-2 border-neutral/30 rounded"></div>
                        <span className="text-sm text-neutral/70">Available</span>
                      </div>
                    </>
                  ) : (
                    <>
                      <div className="flex items-center gap-2">
                        <div className="w-4 h-4 bg-accent rounded"></div>
                        <span className="text-sm text-neutral/70">Selected</span>
                      </div>
                      <div className="flex items-center gap-2">
                        <div className="w-4 h-4 border-2 border-neutral/30 rounded"></div>
                        <span className="text-sm text-neutral/70">Available</span>
                      </div>
                    </>
                  )}
                </div>

                {isRoomBooking && selectedStayDate && availableRoomSlots && (
                  <div data-booking-guide="room-times" className="mt-8 pt-8 border-t border-neutral/10">
                    <h3 className="text-xl font-semibold text-neutral mb-2">Select Check-in Time Slot</h3>
                    <p className="text-sm text-neutral/70 mb-4">Choose your stay duration for {formatManilaDate(selectedStayDate)}.</p>
                    <div className="grid grid-cols-2 gap-3">
                      {([3, 12] as const).map(duration => (
                        <button
                          key={duration}
                          type="button"
                          aria-pressed={roomDurationHours === duration}
                          disabled={availabilityLoading || availabilityError || !availableRoomSlots[duration]}
                          onClick={() => {
                            const slot = (roomWindow && buildRoomStayWindow(toDateKey(selectedStayDate), customStartTime, duration)) ?? availableRoomSlots[duration];
                            if (slot && roomSlotAvailable(slot)) selectRoomTimeSlot(duration, slot);
                            else if (availableRoomSlots[duration]) selectRoomTimeSlot(duration, availableRoomSlots[duration]);
                          }}
                          className={`rounded-xl border px-4 py-4 text-left transition-colors focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-primary disabled:cursor-not-allowed disabled:opacity-40 ${roomDurationHours === duration ? "border-primary bg-primary/10" : "border-neutral/20 hover:border-primary"}`}
                        >
                          <span className="block text-lg font-semibold text-neutral">{duration} hours</span>
                          <span className="text-sm text-neutral/70">{availableRoomSlots[duration] ? "Choose check-in time" : "Unavailable on this date"}</span>
                        </button>
                      ))}
                    </div>
                    {roomDurationHours && (
                      <div className="mt-5">
                        <label htmlFor="room-check-in-time" className="block text-sm font-semibold text-neutral mb-2">Check-in time</label>
                        <select
                          id="room-check-in-time"
                          value={customStartTime}
                          disabled={availabilityLoading || availabilityError}
                          aria-invalid={!selectedRoomSlot}
                          aria-describedby="room-check-in-help"
                          onChange={event => {
                            setCustomStartTime(event.target.value);
                            setStayError(null);
                            const slot = buildRoomStayWindow(toDateKey(selectedStayDate), event.target.value, roomDurationHours);
                            if (slot) selectRoomTimeSlot(roomDurationHours, slot);
                          }}
                          className="w-full rounded-xl border border-neutral/20 bg-white px-4 py-3 text-neutral"
                        >
                          <option value="" disabled>Choose check-in time</option>
                          {ROOM_CHECK_IN_TIMES.map(time => {
                            const slot = buildRoomStayWindow(toDateKey(selectedStayDate), time, roomDurationHours)!;
                            return <option key={time} value={time} disabled={!roomSlotAvailable(slot)}>{formatManilaTime(slot.startDatetime, { hour: "numeric", minute: "2-digit", hour12: true })}</option>;
                          })}
                        </select>
                        {roomWindow && <p className="mt-3 text-sm text-neutral/70" aria-live="polite">Check-out: {formatSummaryDate(roomWindow.endDatetime)}</p>}
                        {!availabilityLoading && !availabilityError && !selectedRoomSlot && <p role="alert" className="mt-2 text-sm text-amber-800">{!roomWindow ? "Choose a check-in time." : !isRoomBookingStartAllowed(roomWindow.startDatetime, now) ? ROOM_BOOKING_LEAD_MESSAGE : "This stay overlaps a reservation or maintenance. Choose another check-in time."}</p>}
                      </div>
                    )}
                    <p id="room-check-in-help" className="mt-3 text-sm text-neutral/60">Choose check-in in 30-minute intervals, at least one hour in advance, subject to availability. Check-out is 3 or 12 hours later and may fall on the next day. Times are in Philippine time.</p>
                  </div>
                )}

                {/* Time Slots for Ocular Visit */}
                {bookingType === "ocular" && selectedDate && (
                  <div data-booking-guide="ocular-times" className="mt-8 pt-8 border-t border-neutral/10">
                    <h3 className="text-xl font-semibold text-neutral mb-4">Available Times</h3>
                    <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                      {availableTimes.map((time) => (
                        (() => {
                          const isBookedSlot = bookedSlotsForSelectedDate.includes(time);
                          const isTooSoon = !isOcularSlotStartAllowed(selectedOcularDateKey, time.split("-")[0], now);
                          return (
                        <button
                          key={time}
                          type="button"
                          onClick={() => setSelectedTime(time)}
                          disabled={isBookedSlot || isTooSoon}
                          className={`py-3 rounded-lg font-medium transition-all
                            ${isBookedSlot || isTooSoon ? "bg-neutral/20 text-neutral/40 cursor-not-allowed" : ""}
                            ${selectedTime === time && !isBookedSlot && !isTooSoon ? "bg-accent text-base" : ""}
                            ${!isBookedSlot && !isTooSoon && selectedTime !== time ? "bg-neutral/5 text-neutral hover:bg-accent/10" : ""}
                          `}
                        >
                          {formatTimeSlot(time)}
                        </button>
                          );
                        })()
                      ))}
                    </div>
                    {bookedSlotsForSelectedDate.length > 0 ? (
                      <p className="mt-3 text-xs text-neutral/60">
                        Unavailable slots may already be reserved for this date.
                      </p>
                    ) : null}
                    <p className="mt-3 text-xs text-neutral/60">Times are in Manila time. Slots starting in less than 30 minutes are unavailable.</p>
                  </div>
                )}
              </div>
            </div>

            {/* Booking Summary / Visit Details */}
            <div className="lg:col-span-1">
              <div data-booking-guide="date-summary" className="bg-white rounded-3xl shadow-xl booking-summary p-4 sm:p-8 lg:sticky lg:top-28">
                <h3 className="text-2xl font-bold text-neutral mb-6">
                  {bookingType === "stay" ? "Booking Summary" : "Visit Details"}
                </h3>
                
                {bookingType === "stay" ? (
                  <>
                    <div className="space-y-4 mb-6">
                      <div>
                        <label className="text-sm text-neutral/70">Check-in</label>
                        <p className="text-lg font-semibold text-neutral">
                          {validSummaryWindow ? formatSummaryDate(validSummaryWindow.startDatetime) : "Select date and time"}
                        </p>
                      </div>
                      <div>
                        <label className="text-sm text-neutral/70">Check-out</label>
                        <p className="text-lg font-semibold text-neutral">
                          {validSummaryWindow ? formatSummaryDate(validSummaryWindow.endDatetime) : "Select date and time"}
                        </p>
                      </div>
                      {selectedStayDate && (
                        <div>
                          <label className="text-sm text-neutral/70">{isRoomBooking ? "Stay duration" : "Mode"}</label>
                          <p className="text-lg font-semibold text-neutral">
                            {isRoomBooking ? roomDurationHours ? `${roomDurationHours} hours` : "Select 3 or 12 hours" : bookingMode === "whole_day"
                              ? wholeDayVariant === "day_to_night" ? "Whole Day – Daytime" : "Whole Day – Overnight"
                              : bookingMode.charAt(0).toUpperCase() + bookingMode.slice(1)}
                          </p>
                          {validSummaryWindow && !isBookingStartAllowed(validSummaryWindow.startDatetime, now) && (
                            <p className="mt-1 text-sm text-amber-800">{BOOKING_LEAD_MESSAGE}</p>
                          )}
                          {validSummaryWindow && !availabilityLoading && !availabilityError && !isBookingWindowAvailable(validSummaryWindow.startDatetime, validSummaryWindow.endDatetime) && (
                            <p className="mt-1 text-sm text-amber-800">This package is booked at the selected time. Choose an available package or date.</p>
                          )}
                        </div>
                      )}
                    </div>

                    {!isRoomBooking && <div className="border-t border-neutral/10 pt-6 mb-6">
                      <h4 className="font-semibold text-neutral mb-3">Rate Information</h4>
                      {summaryPricing ? (
                        <>
                          <p className="text-sm text-neutral/70 mb-2">{summaryPricing.rateTier === "weekend" ? "Weekend" : "Weekday"} base package, up to {summaryPricing.includedGuests} guests</p>
                          <p className="text-3xl font-bold text-primary">₱{summaryPricing.packageRate.toLocaleString("en-PH", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</p>
                          <p className="text-xs text-neutral/60 mt-2">Extra guests and selected services are added in the next step.</p>
                        </>
                      ) : <p className="text-sm text-neutral/70">Select a valid date and time to see the package rate.</p>}
                    </div>}

                    {!isRoomBooking && packageRatesError && <p role="alert" className="mb-3 text-sm text-red-700">{packageRatesError}</p>}
                    {stayError ? (
                      <div role="alert" className="mb-4 rounded-lg border border-primary/30 bg-primary/5 px-4 py-3 text-sm text-neutral/80">
                        {stayError}
                      </div>
                    ) : null}

                    <button
                      type="button"
                      data-booking-guide="dates-continue"
                      onClick={handleContinueToReservation}
                      className="w-full bg-primary text-base px-6 py-4 rounded-full font-semibold hover:bg-primary/90 transition-all transform hover:scale-105 disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:scale-100"
                      disabled={(!isRoomBooking && (!packageSchedule || Boolean(packageRatesError))) || !selectedStayDate || (isRoomBooking && (!selectedRoomSlot || availabilityLoading || availabilityError)) || Boolean(validSummaryWindow && !isBookingStartAllowed(validSummaryWindow.startDatetime, now))}
                    >
                      Continue to Reservation
                    </button>
                    
                    <p className="text-xs text-neutral/60 text-center mt-4">
                      {isRoomBooking ? "Your selected rooms are held for 30 minutes after saving. Submit full payment proof before the deadline or the rooms become available again." : "Your date is held for 30 minutes after you save the booking. Submit your down payment proof before the deadline or the date becomes available again."}
                    </p>
                  </>
                ) : (
                  <>
                    {ocularError ? (
                      <div role="alert" className="mb-4 rounded-lg border border-primary/30 bg-primary/5 px-4 py-3 text-sm text-neutral/80">
                        {ocularError}
                      </div>
                    ) : null}

                    <div className="space-y-6 mb-8">

                      <div>
                        <label className="text-sm font-medium text-neutral/70">Selected Date</label>
                        <p className="text-lg font-semibold text-neutral mt-1">
                          {selectedDate ? formatManilaDate(selectedDate) : "Not selected"}
                        </p>
                      </div>

                      <div>
                        <label className="text-sm font-medium text-neutral/70">Selected Time</label>
                        <p className="text-lg font-semibold text-neutral mt-1">
                          {selectedTime || "Not selected"}
                        </p>
                      </div>
                    </div>

                    <button
                      type="submit"
                      data-booking-guide="ocular-submit"
                      disabled={!selectedDate || !selectedTime || !selectedOcularTimeAllowed || ocularSubmitting || ocularAuthChecking}
                      className="w-full bg-accent text-base px-6 py-4 rounded-full font-semibold hover:bg-accent/90 transition-all transform hover:scale-105 disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:scale-100"
                    >
                      {ocularSubmitting ? "Scheduling..." : ocularAuthChecking ? "Checking account..." : "Schedule Visit"}
                    </button>

                    <p className="text-xs text-neutral/60 text-center mt-4">
                      This is free of charge
                    </p>
                  </>
                )}
              </div>
            </div>
          </div>
          </form>}
        </div>
      </section>

      {/* Info Section */}
      <section className="py-20 px-4 bg-neutral/5">
        <div className="max-w-6xl mx-auto">
                  <h2 className="text-xl sm:text-3xl font-bold text-neutral mb-12 text-center">
            {bookingType === "stay" ? "Booking Information" : "Why Schedule an Ocular Visit?"}
          </h2>
          <div className="grid md:grid-cols-3 gap-8">
            {bookingType === "stay" ? (
              <>
                <div className="bg-base p-6 rounded-2xl">
                  <div className="w-12 h-12 bg-primary/20 rounded-full flex items-center justify-center mb-4">
                    <svg className="w-6 h-6 text-primary" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z" />
                    </svg>
                  </div>
                  <h3 className="text-xl font-bold text-neutral mb-2">Reschedule-Friendly</h3>
                  <p className="text-neutral/70">Cancellation and refund terms are shown before you save your booking. Rescheduling is available within policy windows.</p>
                </div>

                <div className="bg-base p-6 rounded-2xl">
                  <div className="w-12 h-12 bg-secondary/20 rounded-full flex items-center justify-center mb-4">
                    <svg className="w-6 h-6 text-secondary" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8c-1.657 0-3 .895-3 2s1.343 2 3 2 3 .895 3 2-1.343 2-3 2m0-8c1.11 0 2.08.402 2.599 1M12 8V7m0 1v8m0 0v1m0-1c-1.11 0-2.08-.402-2.599-1M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
                    </svg>
                  </div>
                  <h3 className="text-xl font-bold text-neutral mb-2">Best Price Guarantee</h3>
                  <p className="text-neutral/70">Book directly for the lowest rates available</p>
                </div>

                <div className="bg-base p-6 rounded-2xl">
                  <div className="w-12 h-12 bg-accent/20 rounded-full flex items-center justify-center mb-4">
                    <svg className="w-6 h-6 text-accent" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M18.364 5.636l-3.536 3.536m0 5.656l3.536 3.536M9.172 9.172L5.636 5.636m3.536 9.192l-3.536 3.536M21 12a9 9 0 11-18 0 9 9 0 0118 0zm-5 0a4 4 0 11-8 0 4 4 0 018 0z" />
                    </svg>
                  </div>
                  <h3 className="text-xl font-bold text-neutral mb-2">24/7 Support</h3>
                  <p className="text-neutral/70">Our team is always here to assist you</p>
                </div>
              </>
            ) : (
              <>
                <div className="bg-base p-6 rounded-2xl">
                  <div className="w-12 h-12 bg-accent/20 rounded-full flex items-center justify-center mb-4">
                    <svg className="w-6 h-6 text-accent" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z" />
                    </svg>
                  </div>
                  <h3 className="text-xl font-bold text-neutral mb-2">See Before You Stay</h3>
                  <p className="text-neutral/70">Get a firsthand look at our facilities, rooms, and amenities</p>
                </div>

                <div className="bg-base p-6 rounded-2xl">
                  <div className="w-12 h-12 bg-primary/20 rounded-full flex items-center justify-center mb-4">
                    <svg className="w-6 h-6 text-primary" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 12h.01M12 12h.01M16 12h.01M21 12c0 4.418-4.03 8-9 8a9.863 9.863 0 01-4.255-.949L3 20l1.395-3.72C3.512 15.042 3 13.574 3 12c0-4.418 4.03-8 9-8s9 3.582 9 8z" />
                    </svg>
                  </div>
                  <h3 className="text-xl font-bold text-neutral mb-2">Ask Questions</h3>
                  <p className="text-neutral/70">Speak with our staff and get all your questions answered</p>
                </div>

                <div className="bg-base p-6 rounded-2xl">
                  <div className="w-12 h-12 bg-secondary/20 rounded-full flex items-center justify-center mb-4">
                    <svg className="w-6 h-6 text-secondary" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2m-6 9l2 2 4-4" />
                    </svg>
                  </div>
                  <h3 className="text-xl font-bold text-neutral mb-2">Plan Better</h3>
                  <p className="text-neutral/70">Make informed decisions about room types and activities</p>
                </div>
              </>
            )}
          </div>
        </div>
      </section>

      </>
      )}
      <ConfirmationDialog isOpen={confirmOcular} title="Confirm ocular visit" message={`Schedule your visit on ${selectedDate ? formatManilaDate(selectedDate) : ""} at ${formatTimeSlot(selectedTime)} (Philippine time)? The available slot will be confirmed immediately.`} confirmText="Confirm schedule" isConfirming={ocularSubmitting} onConfirm={() => void submitOcular()} onCancel={() => setConfirmOcular(false)} />
      {ocularToast && <FormErrorToast error={ocularToast} onDismiss={() => setOcularToast(null)} dismissLabel="Dismiss ocular visit notification" />}
      <Footer />
    </div>
  );
}

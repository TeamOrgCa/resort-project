import { availableRoomCount, type CustomerRoomCatalog, type CustomerRoomSelection } from "./customer-rooms";
import { calculateBookingDiscount, savedPromo } from "./discounts";
import type { Bill, EditableReservation, SelectedService, CatalogService } from "./reservation-edit";
import { roomDurationPrice } from "@/lib/rooms/stay-price";
import { serviceQuantityError } from "./service-quantity";

export type GuestRoomSelection = CustomerRoomSelection & { assignmentId?: string; extensionCharge: number; additionalGuestRate: number };
export type GuestRoomEditDetail = {
  roomAccommodation: true; reservation: EditableReservation; bill: Bill & { discount_package_price: number };
  rooms: GuestRoomSelection[]; catalog: CustomerRoomCatalog; services: SelectedService[]; catalogServices: CatalogService[];
  lockedReason: string | null; canReduceServices: boolean; version: string;
};
export type GuestRoomEditInput = { rooms: Pick<GuestRoomSelection, "assignmentId" | "classificationId" | "occupants" | "pricingVersion">[];
  services: { serviceId: string; quantity: number }[]; version: string; expectedTotal: number };
const uuid = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;
const round = (amount: number) => Math.round(amount * 100) / 100;

export function parseGuestRoomEdit(value: unknown): GuestRoomEditInput | null {
  if (!value || typeof value !== "object") return null;
  const input = value as GuestRoomEditInput;
  if (!Array.isArray(input.rooms) || input.rooms.length < 1 || input.rooms.length > 20 || !Array.isArray(input.services) || input.services.length > 100
    || typeof input.version !== "string" || !/^[a-f0-9]{64}$/.test(input.version) || !Number.isFinite(input.expectedTotal) || input.expectedTotal < 0 || input.expectedTotal > 99999999.99) return null;
  const ids = new Set<string>(), services = new Set<string>();
  for (const room of input.rooms) {
    if (!room || !uuid.test(room.classificationId) || !Number.isSafeInteger(room.occupants) || room.occupants < 1 || room.occupants > 100
      || !Number.isSafeInteger(room.pricingVersion) || room.pricingVersion < 1 || (room.assignmentId !== undefined && (!uuid.test(room.assignmentId) || ids.has(room.assignmentId.toLowerCase())))) return null;
    if (room.assignmentId) ids.add(room.assignmentId.toLowerCase());
  }
  for (const service of input.services) {
    if (!service || !uuid.test(service.serviceId) || services.has(service.serviceId.toLowerCase()) || !Number.isSafeInteger(service.quantity) || service.quantity < 1 || service.quantity > 10000) return null;
    services.add(service.serviceId.toLowerCase());
  }
  return { version: input.version, expectedTotal: input.expectedTotal, rooms: input.rooms.map(room => ({
    ...(room.assignmentId ? { assignmentId: room.assignmentId.toLowerCase() } : {}), classificationId: room.classificationId.toLowerCase(), occupants: room.occupants, pricingVersion: room.pricingVersion,
  })), services: input.services.map(service => ({ serviceId: service.serviceId.toLowerCase(), quantity: service.quantity })) };
}

export function guestRoomEditPreview(detail: GuestRoomEditDetail, rooms: GuestRoomEditInput["rooms"], services: GuestRoomEditInput["services"]) {
  if (!rooms.length || rooms.length > 20) throw new Error("Keep at least one room and choose up to 20 rooms.");
  const serviceError = serviceQuantityError(services, detail.catalogServices, detail.services);
  if (serviceError) throw new Error(serviceError);
  if (!detail.canReduceServices && detail.services.some(old => (services.find(service => service.serviceId === old.service_id)?.quantity ?? 0) < old.quantity)) throw new Error("Services cannot be reduced after full payment. Contact resort staff.");
  const duration = (Date.parse(detail.reservation.end_datetime) - Date.parse(detail.reservation.start_datetime)) / 3600000;
  const used = new Map<string, number>(), seen = new Set<string>();
  const selections = rooms.map(room => {
    if (room.assignmentId && seen.has(room.assignmentId)) throw new Error("Choose each booked room once.");
    if (room.assignmentId) seen.add(room.assignmentId);
    const previous = room.assignmentId ? detail.rooms.find(old => old.assignmentId === room.assignmentId) : undefined;
    if (room.assignmentId && !previous) throw new Error("This room does not belong to your booking. Reload it.");
    const c = detail.catalog.classifications.find(c => c.classification_id === room.classificationId);
    if (!c || !Number.isSafeInteger(room.occupants) || room.occupants < 1 || room.occupants > c.maximum_capacity) throw new Error("Keep each room's guests within its capacity.");
    const count = (used.get(room.classificationId) ?? 0) + 1; used.set(room.classificationId, count);
    if (count > availableRoomCount(detail.catalog, room.classificationId, detail.reservation.start_datetime, detail.reservation.end_datetime)) throw new Error(`Not enough ${c.name} are available for your booked stay.`);
    const sameType = previous?.classificationId === room.classificationId;
    if (!sameType && room.pricingVersion !== c.pricing_version) throw new Error("Room rates changed. Reload the room choices.");
    if (sameType && previous.occupants === room.occupants) return { ...previous, ...room };
    const stay = sameType ? { baseRate: Number(previous.accommodation), extensionCharge: previous.extensionCharge } : roomDurationPrice(c, duration);
    const extraGuests = Math.max(0, room.occupants - c.included_capacity), extraRate = Number(sameType ? previous.additionalGuestRate : c.additional_guest_rate);
    if (extraGuests > 0 && (!Number.isFinite(extraRate) || extraRate <= 0)) throw new Error("Additional guest pricing is not configured. Choose fewer guests or another room.");
    return { ...room, name: c.name, accommodation: stay.baseRate, extensionCharge: stay.extensionCharge, additionalGuestRate: extraRate,
      additionalGuestCharge: round(extraGuests * extraRate), includedCapacity: c.included_capacity };
  });
  const headCount = selections.reduce((sum, room) => sum + room.occupants, 0);
  if (headCount > 30) throw new Error("A booking can include up to 30 guests.");
  const sumRooms = (items: readonly Pick<GuestRoomSelection, "accommodation" | "extensionCharge" | "additionalGuestCharge">[]) => items.reduce((sum, room) => sum + Number(room.accommodation ?? 0) + Number(room.extensionCharge ?? 0) + Number(room.additionalGuestCharge ?? 0), 0);
  const oldServices = detail.services.reduce((sum, service) => sum + service.quantity * Number(service.price_at_time), 0);
  const servicesTotal = services.reduce((sum, service) => {
    const old = detail.services.find(old => old.service_id === service.serviceId), listed = detail.catalogServices.find(c => c.service_id === service.serviceId);
    if (!old && (!listed || !listed.is_active)) throw new Error("A selected service is unavailable.");
    return sum + service.quantity * Number(old?.price_at_time ?? listed!.price);
  }, 0);
  const basis = round(Number(detail.bill.discount_package_price) + selections.reduce((sum, room) => sum + Number(room.accommodation), 0) - detail.rooms.reduce((sum, room) => sum + Number(room.accommodation), 0));
  const discount = calculateBookingDiscount(basis, headCount, Number(detail.bill.discount_eligible_guests ?? 0), savedPromo(detail.bill));
  const gross = round(Number(detail.bill.total_amount) + Number(detail.bill.discount_amount ?? 0) + sumRooms(selections) - sumRooms(detail.rooms) + servicesTotal - oldServices);
  if (!Number.isFinite(gross) || gross < 0) throw new Error("Contact resort staff to review the existing bill before changing these rooms.");
  const total = round(gross - Math.min(gross, discount.amount)), paid = Number(detail.bill.paid_amount);
  return { selections, headCount, servicesTotal, discountAmount: Math.min(gross, discount.amount), total, paid, balance: round(Math.max(0, total - paid)), overpaid: round(Math.max(0, paid - total)) };
}

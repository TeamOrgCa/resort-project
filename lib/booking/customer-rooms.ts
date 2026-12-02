import type { RoomClass } from "@/lib/rooms/types";
import { calculateBookingDiscount, type PromoQuote } from "./discounts";
import { isWindowAvailable, type ReservedWindow } from "./availability";
import { DEFAULT_ROOM_DURATIONS, isRoomDuration } from "./room-durations";
import { roomDurationPrice } from "@/lib/rooms/stay-price";

export type CustomerRoomSelection = {
  classificationId: string; occupants: number; pricingVersion: number; name?: string;
  accommodation?: number; additionalGuestCharge?: number; extensionCharge?: number;
  includedCapacity?: number;
};
export type CustomerRoomInventory = { room_id: string; classification_id: string; private_swimming_only?: boolean; unavailable: boolean; blocks: ReservedWindow[] };
export type CustomerRoomService = { service_id: string; name: string; price: number; description: string | null; image_url: string | null; max_quantity: number; billing_type: "quantity" | "duration" | "person" | "fixed" };
export type CustomerRoomCatalog = { classifications: RoomClass[]; rooms: CustomerRoomInventory[]; services: CustomerRoomService[]; maxBookingDate?: string; durationOptions?: number[] };
export const availableRoomCount = (catalog: CustomerRoomCatalog, classificationId: string, start: string, end: string, privatePackageOnly = false) =>
  catalog.rooms.filter(r => r.classification_id === classificationId && Boolean(r.private_swimming_only) === privatePackageOnly && !r.unavailable && isWindowAvailable(start, end, r.blocks)).length;

export function customerRoomQuote(classes: RoomClass[], rooms: CustomerRoomSelection[], duration: number, eligible: number, promo: PromoQuote | null, servicesTotal: number, durationOptions = DEFAULT_ROOM_DURATIONS) {
  if (!isRoomDuration(duration) || !durationOptions.includes(duration) || !rooms.length || rooms.length > 20) throw new Error("Select an available room duration and at least one room. Return to dates if the duration is no longer offered.");
  let accommodation = 0, extensions = 0, additionalGuests = 0, headCount = 0;
  const selections = rooms.map(room => {
    const c = classes.find(c => c.classification_id === room.classificationId);
    if (!c || c.pricing_version !== room.pricingVersion) throw new Error("Refresh room availability to review the current prices.");
    if (!Number.isSafeInteger(room.occupants) || room.occupants < 1 || room.occupants > c.maximum_capacity) throw new Error("Check the number of guests in each room.");
    if (room.occupants > c.included_capacity && Number(c.additional_guest_rate) <= 0) throw new Error("Additional guest pricing is not configured for this room. Choose fewer guests or another room.");
    const stay = roomDurationPrice(c, duration), extra = Math.max(0, room.occupants - c.included_capacity) * Number(c.additional_guest_rate);
    accommodation += stay.baseRate; extensions += stay.extensionCharge; additionalGuests += extra; headCount += room.occupants;
    return { ...room, name: c.name, accommodation: stay.baseRate, extensionCharge: stay.extensionCharge, additionalGuestCharge: extra, includedCapacity: c.included_capacity };
  });
  if (headCount > 30) throw new Error("A booking can include up to 30 guests. Please contact the resort for a larger group.");
  const discount = calculateBookingDiscount(accommodation, headCount, eligible, promo);
  const gross = Math.round((accommodation + extensions + additionalGuests + servicesTotal) * 100) / 100;
  return { selections, headCount, accommodation, extensions, additionalGuests, servicesTotal, discount, gross, total: Math.round((gross - discount.amount) * 100) / 100 };
}

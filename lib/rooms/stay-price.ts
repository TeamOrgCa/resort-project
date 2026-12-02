import type { RoomClass } from "./types";
import { isRoomDuration } from "@/lib/booking/room-durations";

export function roomDurationPrice(c: RoomClass, hours: number) {
  if (!isRoomDuration(hours)) throw new Error("Choose whole room hours from 3 to 24.");
  const baseHours = hours >= 12 ? 12 : hours >= 8 ? 8 : 3;
  const rate = c[baseHours === 3 ? "rate_3_hours" : baseHours === 8 ? "rate_8_hours" : "rate_12_hours"];
  if (rate == null || !Number.isFinite(Number(rate)) || Number(rate) <= 0) throw new Error(`The ${baseHours}-hour room rate is not configured. Please contact the resort.`);
  const baseRate = Number(rate), extensionHours = hours - baseHours, extensionHourlyRate = Number(c.extension_hourly_rate);
  if (extensionHours > 0 && (!Number.isFinite(extensionHourlyRate) || extensionHourlyRate <= 0)) throw new Error("The hourly room extension rate is not configured. Please contact the resort.");
  const extensionCharge = Math.round(extensionHours * (extensionHours > 0 ? extensionHourlyRate : 0) * 100) / 100;
  return { baseHours, baseRate, extensionHours, extensionHourlyRate, extensionCharge, accommodation: Math.round((baseRate + extensionCharge) * 100) / 100 };
}

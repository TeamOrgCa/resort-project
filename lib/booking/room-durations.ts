export const DEFAULT_ROOM_DURATIONS = [3, 12];
export const ROOM_DURATION_CHOICES = Array.from({ length: 22 }, (_, index) => index + 3);

export function isRoomDuration(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 3 && value <= 24;
}

export function parseRoomDurations(value: unknown): number[] | null {
  if (!Array.isArray(value) || !value.length || value.length > ROOM_DURATION_CHOICES.length || !value.every(isRoomDuration)
    || new Set(value).size !== value.length) return null;
  return [...value].sort((a, b) => a - b);
}

// Older catalogs only support the original two durations. Invalid published
// settings fail closed rather than offering durations the server may reject.
export function catalogRoomDurations(value: unknown): number[] {
  return value === undefined ? [...DEFAULT_ROOM_DURATIONS] : parseRoomDurations(value) ?? [];
}

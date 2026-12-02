export const roomId = "33333333-3333-4333-8333-333333333333";
export const standardId = "11111111-1111-4111-8111-111111111111";
export const familyId = "22222222-2222-4222-8222-222222222222";
export const assignmentId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
export const serviceId = "44444444-4444-4444-8444-444444444444";
export const roomDetail = {
  roomAccommodation: true,
  reservation: { reservation_id: roomId, reference_number: "RM-TEST", commercial_type: "room_accommodation", room_pricing: true, status: "confirmed",
    start_datetime: "2030-06-01T23:30:00+08:00", end_datetime: "2030-06-02T04:30:00+08:00", adult_count: 2, child_count: 0 },
  bill: { total_amount: 570, paid_amount: 0, discount_amount: 30, discount_package_price: 300, discount_eligible_guests: 1, discount_kind: "pwd_senior" },
  rooms: [{ assignmentId, classificationId: standardId, pricingVersion: 1, occupants: 2, accommodation: 300, extensionCharge: 300, additionalGuestCharge: 0, additionalGuestRate: 100, includedCapacity: 2, name: "Standard" }],
  services: [], catalogServices: [{ service_id: serviceId, name: "Extra table", price: 100, max_quantity: 3, billing_type: "quantity", is_active: true }],
  catalog: { classifications: [
    { classification_id: standardId, code: "standard", name: "Standard", pricing_version: 1, included_capacity: 2, maximum_capacity: 3, rate_3_hours: 300, rate_8_hours: 900, rate_12_hours: 1200, extension_hourly_rate: 150, additional_guest_rate: 100 },
    { classification_id: familyId, code: "family", name: "Family", pricing_version: 1, included_capacity: 4, maximum_capacity: 6, rate_3_hours: 500, rate_8_hours: 1200, rate_12_hours: 1600, extension_hourly_rate: 150, additional_guest_rate: 200 },
  ], rooms: [
    { room_id: "S01", classification_id: standardId, unavailable: false, blocks: [] }, { room_id: "S02", classification_id: standardId, unavailable: false, blocks: [] },
    { room_id: "F01", classification_id: familyId, unavailable: false, blocks: [] },
  ], services: [] }, lockedReason: null, canReduceServices: true, version: "a".repeat(64),
};

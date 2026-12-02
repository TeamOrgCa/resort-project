import test from "node:test";
import assert from "node:assert/strict";
import { loadTsModule } from "./helpers/load-ts-module.mjs";
const id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
function harness({ user = { id: "guest" }, owned = true, rpcError = null, catalog = { classifications: [], rooms: [] }, advanceError = false } = {}) {
  const calls = [], filters = [], advanceCalls = [];
  const { GET } = loadTsModule("app/api/booking/rooms/route.ts", {
    "@/lib/supabase/server": { createClient: async () => ({ auth: { getUser: async () => ({ data: { user } }) }, from: () => {
      const q = { select: () => q, eq: (...args) => { filters.push(args); return q; }, maybeSingle: async () => ({ data: owned ? { reservation_id: id } : null, error: null }) }; return q;
    } }) },
    "@/lib/supabase/admin": { createAdminClient: () => ({ rpc: async (name, args) => { calls.push({ name, args }); return { data: catalog, error: rpcError }; } }) },
    "@/lib/server/advance-booking": { loadAdvanceBookingWindow: async () => { advanceCalls.push(true); if (advanceError) throw new Error("Unavailable settings"); return { maxBookingDate: "2030-12-31" }; } },
  });
  return { calls, filters, advanceCalls, get: (editing = true) => GET(new Request(`http://localhost/api/booking/rooms?startDatetime=2030-06-01T08:00:00%2B08:00&endDatetime=2030-06-01T16:00:00%2B08:00${editing ? `&excludeReservationId=${id}` : ""}`)) };
}
test("only the owner can exclude their existing rooms from edit availability", async () => {
  for (const [options, status] of [[{ user: null }, 401], [{ owned: false }, 403]]) {
    const h = harness(options); assert.equal((await h.get()).status, status); assert.equal(h.calls.length, 0);
  }
  const h = harness(), response = await h.get();
  assert.equal(response.status, 200); assert.equal(response.headers.get("cache-control"), "private, no-store");
  assert.deepEqual(h.calls, [{ name: "swimming_room_edit_catalog", args: { p_reservation: id } }]);
  assert.ok(h.filters.some(([column, value]) => column === "guest_id" && value === "guest"));
});

test("editing existing room dates does not depend on new-booking advance settings", async () => {
  const h = harness({ advanceError: true });
  assert.equal((await h.get()).status, 200); assert.equal(h.advanceCalls.length, 0);
  const booking = harness(), response = await booking.get(false);
  assert.equal(response.status, 200); assert.equal((await response.json()).maxBookingDate, "2030-12-31");
  assert.equal(booking.calls[0].name, "room_guest_catalog"); assert.equal(booking.advanceCalls.length, 1);
});

test("missing room-edit functions identify the required migration while other failures remain closed", async () => {
  for (const code of ["PGRST202", "42883"]) {
    const response = await harness({ rpcError: { code } }).get();
    assert.equal(response.status, 503); assert.match((await response.json()).message, /swimming-guest-room-edit-migration.sql/);
  }
  for (const options of [{ rpcError: { code: "XX000", message: "internal details" } }, { catalog: null }]) {
    const response = await harness(options).get();
    assert.equal(response.status, 503); assert.equal((await response.json()).message, "Room availability is unavailable. Please retry or contact the resort.");
  }
});

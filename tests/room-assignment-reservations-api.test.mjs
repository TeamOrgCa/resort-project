import test from "node:test";
import assert from "node:assert/strict";
import { loadTsModule } from "./helpers/load-ts-module.mjs";
const roomId = "11111111-1111-4111-8111-111111111111";
const booking = (id, patch = {}) => ({ reservation_id: String(id), reference_number: `MV-${id}`, guest_id: "guest", walk_in_guest_id: null, commercial_type: "private_swimming", room_pricing: false, status: "confirmed", checked_out_at: null, start_datetime: "2099-01-01T08:00:00Z", end_datetime: "2099-01-01T16:00:00Z", ...patch });
function harness({ authenticated = true, permissions = ["rooms", "room_operations", "create_reservation"], dedicated = false, active = true, reservations = [booking(1)], assignments = [], errorTable = null } = {}) {
  const reads = [], nameLookups = [];
  const { GET } = loadTsModule("app/api/admin/rooms/reservations/route.ts", {
    "@/lib/server/admin-audit": { requireActiveStaff: async () => authenticated ? { staffUser: { role: "staff" }, supabase: {} } : null },
    "@/lib/server/role-permissions": { staffHasPermission: async (_db, _role, permission) => permissions.includes(permission) },
    "@/lib/booking/reservation-guest-names": { loadReservationGuestNames: async (_db, rows) => { nameLookups.push(rows); return Object.fromEntries(rows.map(row => [row.reservation_id, row.walk_in_guest_id ? "Walk-in Guest" : "Online Guest"])); } },
    "@/lib/supabase/admin": { createAdminClient: () => ({ from(table) {
      const filters = [], read = { table, filters }; reads.push(read);
      let range = [0, Infinity];
      const result = () => ({ error: table === errorTable ? { message: "Read failed" } : null, data: (table === "physical_rooms" ? [{ room_id: roomId, is_active: active, private_swimming_only: dedicated }] : table === "reservations" ? reservations : assignments).filter(row => filters.every(([op, key, value]) => {
        if (op === "or") return row.status !== "pending" || !row.payment_deadline_at || row.payment_deadline_at > new Date().toISOString();
        if (op === "eq" || op === "is") return row[key] === value;
        if (op === "gt") return row[key] > value;
        return value.includes(row[key]);
      })).slice(range[0], range[1] + 1) });
      const q = { select: () => q, eq: (k, v) => { filters.push(["eq", k, v]); return q; }, in: (k, v) => { filters.push(["in", k, v]); return q; }, is: (k, v) => { filters.push(["is", k, v]); return q; }, gt: (k, v) => { filters.push(["gt", k, v]); return q; }, or: v => { filters.push(["or", v]); return q; }, order: () => q, range: (from, to) => { range = [from, to]; return q; }, maybeSingle: async () => { const r = result(); return { ...r, data: r.data[0] }; }, then: resolve => Promise.resolve(result()).then(resolve) };
      return q;
    } }) },
  });
  return { reads, nameLookups, get: (id = roomId) => GET(new Request(`http://localhost/api/admin/rooms/reservations?roomId=${id}`)) };
}

test("assignment options require all room-operation and reservation permissions before reading guest records", async () => {
  const anonymous = harness({ authenticated: false }); assert.equal((await anonymous.get()).status, 401); assert.equal(anonymous.reads.length, 0);
  for (const missing of ["rooms", "room_operations", "create_reservation"]) {
    const h = harness({ permissions: ["rooms", "room_operations", "create_reservation"].filter(p => p !== missing) });
    assert.equal((await h.get()).status, 403); assert.equal(h.reads.length, 0);
  }
});

test("only current eligible reservations not already assigned to the selected room appear", async () => {
  const h = harness({ reservations: [booking(1), booking(2, { status: "cancelled" }), booking(3, { end_datetime: "2000-01-01T00:00:00Z" }), booking(4, { checked_out_at: "2026-01-01T00:00:00Z" }), booking(5, { status: "pending", payment_deadline_at: "2000-01-01T00:00:00Z" }), booking(6), booking(7, { guest_id: null, walk_in_guest_id: "walkin" })], assignments: [{ assignment_id: "claim", reservation_id: "6", room_id: roomId, state: "reserved" }] });
  const response = await h.get(), body = await response.json();
  assert.equal(response.status, 200); assert.equal(response.headers.get("cache-control"), "private, no-store");
  assert.deepEqual(body.reservations.map(row => row.reference_number), ["MV-1", "MV-7"]);
  assert.deepEqual(body.reservations.map(row => row.guest_name), ["Online Guest", "Walk-in Guest"]);
  assert.ok(body.reservations.every(row => !Object.hasOwn(row, "guest_id")));
});

test("dedicated rooms list private packages and exclude public swimming and room-only pricing", async () => {
  const h = harness({ dedicated: true, reservations: [booking(1), booking(2, { commercial_type: "public_swimming" }), booking(3, { commercial_type: "room_accommodation", room_pricing: true }), booking(4, { room_pricing: true })] });
  assert.deepEqual((await (await h.get()).json()).reservations.map(row => row.reference_number), ["MV-1"]);
});

test("options include bookings beyond the first database page", async () => {
  const h = harness({ reservations: Array.from({ length: 1005 }, (_, index) => booking(index)) });
  assert.equal((await (await h.get()).json()).reservations.length, 1005);
});

test("invalid rooms and load errors fail clearly", async () => {
  assert.equal((await harness().get("bad")).status, 400);
  assert.equal((await harness({ active: false }).get()).status, 404);
  for (const errorTable of ["physical_rooms", "reservations", "room_assignments"]) assert.equal((await harness({ errorTable }).get()).status, 503);
});

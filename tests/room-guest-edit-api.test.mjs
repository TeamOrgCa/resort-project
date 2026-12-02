import test from "node:test";
import assert from "node:assert/strict";
import { loadTsModule } from "./helpers/load-ts-module.mjs";
import { roomDetail, roomId, serviceId } from "./helpers/guest-room-edit.mjs";
const { guestRoomEditPreview } = loadTsModule("lib/booking/guest-room-edit.ts");
function harness({ auth = true, owned = true, error = null, lockedReason = null, emailFails = false } = {}) {
  const calls = [], emails = [];
  const snapshot = { fixture: "authoritative snapshot" };
  const route = loadTsModule("app/api/reservations/rooms/edit/route.ts", {
    "@/lib/supabase/server": { createClient: async () => ({ auth: { getUser: async () => ({ data: { user: auth ? { id: "owner" } : null } }) }, from: () => {
      const q = { select: () => q, eq: () => q, maybeSingle: async () => ({ data: owned ? { reservation_id: roomId } : null }) }; return q;
    } }) },
    "@/lib/supabase/admin": { createAdminClient: () => ({ rpc: async (name, args) => { calls.push({ name, args });
      if (name === "room_guest_edit_detail") return { data: { ...roomDetail, lockedReason, snapshot } };
      return { data: { totalAmount: args.p_expected_total, paidAmount: 0, remainingBalance: args.p_expected_total, adultCount: 3, childCount: 0, services: [] }, error };
    } }) },
    "@/lib/server/billing-email": { emailUpdatedBillingStatement: async (...args) => { emails.push(args); if (emailFails) throw new Error("Offline"); return { sent: true }; } },
    "@/lib/notifications": { NOTIFICATION_AUDIENCES: { reservation: [] }, createNotifications: async () => ({}) },
  });
  const url = `http://localhost/api/reservations/rooms/edit?reservationId=${roomId}`;
  return { calls, emails, get: () => route.GET(new Request(url)), post: body => route.POST(new Request(url, { method: "POST", body: JSON.stringify(body) })) };
}
async function input(h, patch = {}) {
  const detail = await (await h.get()).json();
  const rooms = detail.rooms.map(room => ({ ...room, occupants: 3 }));
  return { rooms, services: [], version: detail.version, expectedTotal: guestRoomEditPreview(detail, rooms, []).total, ...patch };
}

test("room edit detail and saving require ownership before privileged data is read", async () => {
  for (const [options, status] of [[{ auth: false }, 401], [{ owned: false }, 403]]) {
    const h = harness(options); assert.equal((await h.get()).status, status);
    assert.equal((await h.post({ rooms: roomDetail.rooms, services: [], version: "a".repeat(64), expectedTotal: 570 })).status, status);
    assert.equal(h.calls.length, 0);
  }
  const h = harness(), response = await h.get(), d = await response.json();
  assert.equal(response.headers.get("cache-control"), "private, no-store"); assert.equal(d.snapshot, undefined); assert.match(d.version, /^[a-f0-9]{64}$/);
});

test("guest room changes use server snapshots and ignore forged dates, rates, bill amounts and guest identities", async () => {
  const h = harness(), body = await input(h);
  body.rooms[0].accommodation = 1;
  const response = await h.post({ ...body, guestId: "forged", paidAmount: 0, startDatetime: "2000-01-01" });
  assert.equal(response.status, 200); assert.equal((await response.json()).totalAmount, 680);
  const write = h.calls.find(call => call.name === "edit_guest_room_accommodation");
  assert.equal(write.args.p_guest, "owner"); assert.deepEqual(write.args.p_expected, { fixture: "authoritative snapshot" });
  assert.equal(write.args.p_rooms[0].accommodation, undefined); assert.equal(write.args.p_expected_total, 680); assert.equal(write.args.startDatetime, undefined);
  assert.deepEqual(h.emails, [[roomId, 680]]);
});

test("stale versions, stale totals, invalid counts and pending reviews never save room changes", async () => {
  for (const patch of [{ version: "b".repeat(64) }, { expectedTotal: 1 }, { rooms: [] }, { rooms: [{ ...roomDetail.rooms[0], occupants: 4 }] }, { services: [{ serviceId, quantity: 4 }] }]) {
    const h = harness(), response = await h.post(await input(h, patch)); assert.ok([400, 409].includes(response.status));
    assert.equal(h.calls.filter(call => call.name === "edit_guest_room_accommodation").length, 0); assert.equal(h.emails.length, 0);
  }
  const h = harness({ lockedReason: "Pending payment review" }), body = await input(h);
  assert.equal((await h.post(body)).status, 409); assert.equal(h.emails.length, 0);
});

test("database conflicts remain reviewable and email failures do not undo an already committed edit", async () => {
  for (const [code, status] of [["40001", 409], ["42501", 403], ["22023", 400], ["PGRST202", 503]]) {
    const h = harness({ error: { code, message: "Reload rooms" } }), response = await h.post(await input(h)); assert.equal(response.status, status);
    if (code === "PGRST202") assert.match((await response.json()).message, /room-guest-edit-migration.sql/);
    assert.equal(h.emails.length, 0);
  }
  const h = harness({ emailFails: true }), response = await h.post(await input(h));
  assert.equal(response.status, 200); assert.equal((await response.json()).billingEmail.sent, false);
});

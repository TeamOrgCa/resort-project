import test from "node:test";
import assert from "node:assert/strict";
import { loadTsModule } from "./helpers/load-ts-module.mjs";
import { legacyRates } from "./helpers/package-rates.mjs";
import { swimmingRoomCatalog, standardId, familyId } from "./helpers/swimming-rooms.mjs";
const id = "33333333-3333-4333-8333-333333333333", guest = "guest", service = "44444444-4444-4444-8444-444444444444";
const version = "a".repeat(64);
const reservation = { reservation_id: id, guest_id: guest, reference_number: "MV-TEST", status: "confirmed", booking_mode: "day",
  start_datetime: "2027-06-14T08:00:00+08:00", end_datetime: "2027-06-14T16:00:00+08:00", adult_count: 22, child_count: 0 };

test("the existing guest edit route dispatches room accommodation to the owner-checked room editor", async () => {
  const delegated = [], loads = [];
  const route = loadTsModule("app/api/reservations/edit/route.ts", {
    "@/lib/supabase/server": { createClient: async () => ({ auth: { getUser: async () => ({ data: { user: { id: guest } } }) }, from: () => {
      const q = { select: () => q, eq: () => q, maybeSingle: async () => ({ data: { reservation_id: id, commercial_type: "room_accommodation", room_pricing: true } }) }; return q;
    } }) },
    "@/lib/server/reservation-editor": { loadReservationEditor: async () => { loads.push(true); throw new Error("Staff-only loader must not handle guest room edits"); } },
    "@/app/api/reservations/rooms/edit/route": {
      GET: async () => { delegated.push("get"); return Response.json({ roomAccommodation: true }); },
      POST: async request => { delegated.push(await request.json()); return Response.json({ success: true }); },
    },
  });
  const url = `http://localhost/api/reservations/edit?reservationId=${id}`;
  assert.equal((await route.GET(new Request(url))).status, 200);
  const input = { rooms: [{ occupants: 2 }], services: [], version, expectedTotal: 300 };
  assert.equal((await route.POST(new Request(url, { method: "POST", body: JSON.stringify(input) }))).status, 200);
  assert.deepEqual(delegated, ["get", input]); assert.equal(loads.length, 0);
});
function harness({ authenticated = true, owned = true, full = false, locked = null, refunds = [], rpcError = null, notifyFails = false, emailSent = true, committedTotal = 8150, maxQuantity = 10000, units = [], catalogUnits = [], canChangeDetails = true, additionalRooms = [], catalogError = null } = {}) {
  const calls = [], reads = [], emails = [];
  const loaded = { reservation, additionalRooms, units, catalogUnits, services: [{ service_id: service, quantity: 2, price_at_time: 100 }], catalogServices: [{ service_id: service, name: "Table", is_active: false, price: 999, max_quantity:maxQuantity }],
    bill: { total_amount: 8600, paid_amount: full ? 8600 : 1720, status: full ? "paid" : "partial" }, lockedReason: locked, canChangeDetails,
    version, snapshot: { fixture: "server snapshot" }, packageRates: legacyRates };
  const routes = loadTsModule("app/api/reservations/edit/route.ts", {
    "@/lib/supabase/server": { createClient: async () => ({ auth: { getUser: async () => ({ data: { user: authenticated ? { id: guest } : null }, error: null }) },
      from: () => { const q = { select: () => q, eq: () => q, maybeSingle: async () => ({ error: null, data: owned ? { reservation_id: id } : null }) }; return q; } }) },
    "@/lib/server/reservation-editor": { loadReservationEditor: async value => { reads.push(value); return loaded; } },
    "@/lib/supabase/admin": { createAdminClient: () => ({ from: () => { const q = { select: () => q, eq: () => q, in: () => q, limit: async () => ({ data: refunds, error: null }) }; return q; },
      rpc: async (name, args) => { calls.push({ name, args }); if(name==="swimming_room_edit_catalog") return {data:swimmingRoomCatalog,error:catalogError}; return { data: { totalAmount: committedTotal, paidAmount: 1720, remainingBalance: 6430, overpaidAmount: 0, adultCount: 20, childCount: 0, services: [] }, error: rpcError }; } }) },
    "@/lib/server/billing-email": { emailUpdatedBillingStatement: async (...args) => { emails.push(args); return { sent: emailSent, ...(emailSent ? {} : { error: "Email unavailable." }) }; } },
    "@/lib/notifications": { NOTIFICATION_AUDIENCES: { reservation: [] }, createNotifications: async () => { if (notifyFails) throw Error("Unavailable"); return { error: null }; } },
  });
  const url = "http://localhost/api/reservations/edit?reservationId=" + id;
  return { calls, reads, emails, get: () => routes.GET(new Request(url)), post: (body = {}) => routes.POST(new Request(url, { method: "POST", body: JSON.stringify({ adultCount: 20, childCount: 0, services: [], version, expectedTotal: 8150, ...body }) })) };
}

test("guests must own the booking before privileged editor data is loaded", async () => {
  for (const [options, status] of [[{ authenticated: false }, 401], [{ owned: false }, 403]]) {
    const h = harness(options); assert.equal((await h.get()).status, status); assert.equal((await h.post()).status, status); assert.equal(h.reads.length, 0); assert.equal(h.calls.length, 0);
  }
  const response = await harness().get(); assert.equal(response.headers.get("cache-control"), "private, no-store");
  const detail = await response.json(); assert.equal(detail.canReduceServices, true); assert.equal(detail.canChangeGuests, true); assert.equal(detail.snapshot, undefined);
});

test("guest edits use historical rates and server snapshots, ignore forged prices/dates and allow zero services", async () => {
  const h = harness(); const response = await h.post({ packageDelta: -999999, startDatetime: "2020-01-01", bookingMode: "night", paidAmount: 0 });
  assert.equal(response.status, 200); assert.equal((await response.json()).remainingBalance, 6430);
  assert.equal(h.calls[0].name, "edit_guest_reservation_bill");
  assert.deepEqual(h.calls[0].args.p_expected, { fixture: "server snapshot" });
  assert.deepEqual(h.calls[0].args.p_patch, { adultCount: 20, childCount: 0, services: [], packageDelta: -250, expectedTotal: 8150 });
});

test("fully paid reductions, open reviews, stale versions and totals cannot be saved", async () => {
  for (const [options, body] of [[{ full: true }, {}], [{ locked: "Pending payment review" }, {}], [{ refunds: [{ refund_id: "open" }] }, {}],
    [{}, { version: "b".repeat(64) }], [{}, { expectedTotal: 1 }]]) {
    const h = harness(options); assert.equal((await h.post(body)).status, 409); assert.equal(h.calls.length, 0);
  }
  const bad = harness(); assert.equal((await bad.post({ adultCount: 31 })).status, 400); assert.equal(bad.calls.length, 0);
});

test("missing migrations and database races remain actionable; notification failures cannot undo saved edits", async () => {
  for (const [code, status] of [["PGRST202", 503], ["42501", 403], ["40001", 409], ["22023", 400]]) {
    const h = harness({ rpcError: { code, message: "Reload booking" } }); const response = await h.post(); assert.equal(response.status, status);
    if (code === "PGRST202") assert.match((await response.json()).message, /guest-booking-edit migration/);
  }
  assert.equal((await harness({ notifyFails: true }).post()).status, 200);
});

test("saved guest service changes email a revised statement while failed and unchanged saves do not",async()=>{
  const h=harness();const body=await (await h.post()).json();assert.deepEqual(h.emails,[[id,8150]]);assert.equal(body.billingEmail.sent,true);assert.match(body.message,/statement emailed/);
  const failed=harness({rpcError:{code:"40001",message:"Reload"}});await failed.post();assert.equal(failed.emails.length,0);
  const unchanged=harness({committedTotal:8600});await unchanged.post({adultCount:22,services:[{serviceId:service,quantity:2}],expectedTotal:8600});assert.equal(unchanged.calls.length,1);assert.equal(unchanged.emails.length,0);
  const unavailable=harness({emailSent:false});const response=await unavailable.post();assert.equal(response.status,200);assert.equal((await response.json()).billingEmail.sent,false);assert.equal(unavailable.calls.length,1);
});

test("guest service edits reject exceeding a lowered cap before the bill RPC or any email",async()=>{
  const h=harness({maxQuantity:1});const response=await h.post({adultCount:22,services:[{serviceId:service,quantity:3}],expectedTotal:8700});assert.equal(response.status,400);assert.match((await response.json()).message,/maximum quantity of 2/);assert.equal(h.calls.length,0);assert.equal(h.emails.length,0);
});

test("private swimming rejects forged accommodation changes without changing its bill or historical unit records",async()=>{
  const unit="66666666-6666-4666-8666-666666666666", next="77777777-7777-4777-8777-777777777777";
  const options={units:[{unit_id:unit,quantity:1,price_per_night:999}],catalogUnits:[{unit_id:unit,is_active:true,archived_at:null},{unit_id:next,is_active:true,archived_at:null}]};
  const h=harness(options);const response=await h.post({adultCount:22,services:[{serviceId:service,quantity:2}],unitId:next,expectedTotal:8600});
  assert.equal(response.status,409);assert.match((await response.json()).message,/All cottages are included/);assert.equal(h.calls.length,0);assert.equal(h.emails.length,0);
  const during=harness({...options,canChangeDetails:false});assert.equal((await during.post({unitId:next})).status,409);assert.equal(during.calls.length,0);
  const unavailable=harness({...options,catalogUnits:[{unit_id:next,is_active:false,archived_at:null}]});assert.equal((await unavailable.post({unitId:next})).status,409);assert.equal(unavailable.calls.length,0);
});


test('room edits check authoritative inventory and commit rooms, guest/service changes and the final bill once',async()=>{
 const original={assignmentId:"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",classificationId:standardId,quantity:1,pricingVersion:7,occupants:2,durationHours:3,unitPrice:250};
 const added={classificationId:familyId,quantity:1,pricingVersion:1,occupants:4,durationHours:3};
 const h=harness({additionalRooms:[original],committedTotal:8900});
 const response=await h.post({adultCount:22,services:[{serviceId:service,quantity:2}],swimmingRooms:[{...original,unitPrice:1},added],expectedTotal:8900});
 assert.equal(response.status,200);assert.equal(h.calls.length,2);assert.equal(h.calls[0].name,"swimming_room_edit_catalog");assert.equal(h.calls[1].name,"edit_guest_swimming_rooms");
 assert.equal(h.calls[1].args.p_expected_final,8900);assert.equal(h.calls[1].args.p_patch.expectedTotal,8600);
 assert.equal(h.calls[1].args.p_rooms[0].unitPrice,undefined);assert.equal(h.calls[1].args.p_rooms[0].assignmentId,original.assignmentId);
 assert.deepEqual(h.emails,[[id,8900]]);
});

test('room edits reject duplicate assignments, invalid durations, forbidden edits and changed quotes before saving',async()=>{
 const row={assignmentId:"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",classificationId:standardId,quantity:1,pricingVersion:1,occupants:2,durationHours:3};
 for(const swimmingRooms of [[row,row],[{...row,durationHours:2}],[{...row,durationHours:3.5}]]){
  const h=harness();assert.equal((await h.post({swimmingRooms})).status,400);assert.equal(h.calls.length,0);
 }
 const locked=harness({canChangeDetails:false});assert.equal((await locked.post({swimmingRooms:[]})).status,409);
 const stale=harness();assert.equal((await stale.post({swimmingRooms:[{...row,assignmentId:undefined}],expectedTotal:1})).status,409);
 assert.ok(!stale.calls.some(c=>c.name==="edit_guest_swimming_rooms"));assert.equal(stale.emails.length,0);
});

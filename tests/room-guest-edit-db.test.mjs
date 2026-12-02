import test, { before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRoomDatabase } from "./helpers/room-database.mjs";
import { loadTsModule } from "./helpers/load-ts-module.mjs";
const { guestRoomEditPreview } = loadTsModule("lib/booking/guest-room-edit.ts");
const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const migration = readFileSync("docs/room-guest-edit-migration.sql", "utf8");
let db;
const one = async (sql, args = []) => (await db.query(sql, args)).rows[0];
const code = expected => error => error.code === expected;
function fn(path, name) { const text = readFileSync(path, "utf8"), start = text.indexOf(`create or replace function public.${name}(`); return text.slice(start, text.indexOf("$$;", start) + 3); }
before(async () => {
  db = await createRoomDatabase();
  await db.exec("alter table room_classifications add column rate_8_hours numeric default 900; alter table physical_rooms add column private_swimming_only boolean not null default false");
  await db.exec(readFileSync("docs/room-booking-durations-migration.sql", "utf8"));
  // Install the credit and self-excluding catalog prerequisites. The complete
  // swimming regression suite separately exercises the actual swimming scope.
  await db.exec("create function public.swimming_guest_change_allowed(uuid) returns boolean language sql as $$select false$$; alter table room_charges drop constraint room_charges_kind_check; alter table room_charges add constraint room_charges_kind_check check(kind in ('accommodation','additional_guest','extension','additional_service','room_adjustment')); alter table room_charges drop constraint room_charges_amount_check; alter table room_charges add constraint room_charges_amount_check check((kind='room_adjustment' and amount<0) or (kind<>'room_adjustment' and amount>=0))");
  for (const name of ["guard_swimming_room_credit", "swimming_room_edit_catalog"]) await db.exec(fn("docs/swimming-guest-room-edit-migration.sql", name));
  await db.exec("create trigger guard_swimming_room_credit before insert on room_charges for each row execute function guard_swimming_room_credit()");
  await db.exec(migration); await db.exec(migration);
});
after(async () => db?.close());
beforeEach(async () => {
  await db.exec("reset role; truncate guests,room_rate_versions,room_extensions,room_charges,room_activity,room_assignments,room_maintenance,room_catalog_links,room_occupancy_alerts,units,services,reservation_units,reservation_services,reservations,walk_in_guests,transactions,payments,refund_requests,reservation_reschedules,invoices,audit_logs,notifications,maintenance_blocks,staff_users cascade; update physical_rooms set status='vacant',is_active=true,private_swimming_only=false; update room_classifications set pricing_version=1,rate_3_hours=300,rate_8_hours=900,rate_12_hours=1200,additional_guest_rate=200,extension_hourly_rate=150,cleaning_buffer_minutes=60; update room_guest_durations set hours=array[3,5,8,12],version=1");
  await db.query("insert into staff_users values($1,'Admin','admin',true)", [id(1)]);
  await db.query("insert into guests(id,first_name,last_name) values($1,'Room','Guest'),($2,'Other','Guest')", [id(100), id(101)]);
});
async function reserve({ eligible = 0, duration = 5, family = false, occupants = 2 } = {}) {
  const c = await one("select * from room_classifications where code=$1", [family ? "family" : "standard"]);
  const start = new Date(Math.ceil((Date.now() + 86400000) / 1800000) * 1800000).toISOString();
  const base = duration === 3 ? 300 : 600, extra = Math.max(0, occupants - c.included_capacity) * 200;
  const input = { startDatetime: start, endDatetime: new Date(Date.parse(start) + duration * 3600000).toISOString(), durationHours: duration,
    firstName: "Room", lastName: "Guest", phone: "+639171234567", address: "Street, City, Province, 1234", rooms: [{ classificationId: c.classification_id, occupants, pricingVersion: 1 }],
    eligibleGuests: eligible, promoCode: null, selectedServices: [], specialRequests: "", expectedTotal: base + extra - Math.round(300 / occupants * .2 * eligible * 100) / 100, bookingPolicyVersion: 1, termsPolicyId: id(200), privacyPolicyId: id(201) };
  return (await one("select room_guest_reserve($1,$2,$3::jsonb) result", [id(100), id(150), JSON.stringify(input)])).result.id;
}
const detail = async (reservation, guest = id(100)) => (await one("select room_guest_edit_detail($1,$2) result", [reservation, guest])).result;
const edit = async (reservation, before, rooms = before.rooms, services = [], total = undefined, guest = id(100)) => {
  const quoted = total ?? guestRoomEditPreview(before, rooms, services).total;
  return (await one("select edit_guest_room_accommodation($1,$2,$3::jsonb,$4::jsonb,$5::jsonb,$6) result", [reservation, guest, JSON.stringify(before.snapshot), JSON.stringify(rooms), JSON.stringify(services), quoted])).result;
};

test("room-only editing does not require private package prices and excludes the owner's own holds", async () => {
  const reservation = await reserve(), d = await detail(reservation);
  assert.equal(d.roomAccommodation, true); assert.equal(d.lockedReason, null); assert.equal(d.rooms.length, 1);
  assert.equal(Date.parse(d.reservation.start_datetime), Number((await one("select extract(epoch from start_datetime)*1000 ms from reservations where reservation_id=$1", [reservation])).ms));
  await db.exec("update physical_rooms set is_active=false where room_number<>'S01'");
  const own = await detail(reservation);
  const room = own.catalog.rooms.find(room => room.room_id === own.snapshot.rooms[0].room_id);
  assert.deepEqual(room.blocks, []);
});

test("guests add and remove rooms with immutable credits and a correct accommodation-only discount basis", async () => {
  const reservation = await reserve({ eligible: 1 }), d = await detail(reservation);
  const family = d.catalog.classifications.find(c => c.code === "family");
  const next = [...d.rooms, { classificationId: family.classification_id, pricingVersion: 1, occupants: 4 }];
  const result = await edit(reservation, d, next);
  assert.equal(Number(result.totalAmount), 1180); // Two 300 bases, two 300 extensions, 20 discount.
  const added = await detail(reservation);
  assert.equal(added.rooms.length, 2); assert.equal(Number(added.bill.discount_package_price), 600);
  await edit(reservation, added, [added.rooms.find(room => room.classificationId === family.classification_id)]);
  const after = await detail(reservation);
  assert.equal(Number(after.bill.total_amount), 585); assert.equal(Number(after.bill.discount_package_price), 300);
  assert.equal((await one("select count(*)::int n from room_charges where kind='room_adjustment'")).n, 1);
  assert.equal((await one("select count(*)::int n from room_charges where kind='accommodation'")).n, 2);
  assert.equal((await one("select count(*)::int n from room_assignments where state='cancelled'")).n, 1);
});

test("occupant changes use saved room rates, recalculate extras and retain verified payments", async () => {
  const reservation = await reserve({ family: true, occupants: 4, eligible: 1 }), d = await detail(reservation);
  await db.exec("update room_classifications set rate_3_hours=500,extension_hourly_rate=300,additional_guest_rate=400,pricing_version=2");
  await db.query("insert into payments(reservation_id,amount,status) values($1,585,'verified')", [reservation]);
  await db.query("select refresh_reservation_payment_totals($1)", [reservation]);
  const paid = await detail(reservation);
  const result = await edit(reservation, paid, paid.rooms.map(room => ({ ...room, occupants: 5 })));
  assert.equal(Number(result.totalAmount), 788); assert.equal(Number(result.paidAmount), 585); assert.equal(Number(result.remainingBalance), 203);
  const after = await detail(reservation);
  assert.equal(after.rooms[0].accommodation, 300); assert.equal(after.rooms[0].extensionCharge, 300); assert.equal(after.rooms[0].additionalGuestRate, 200);
  assert.equal(after.rooms[0].additionalGuestCharge, 200); assert.equal(Number(after.bill.discount_package_price), 300);
  assert.equal((await one("select count(*)::int n from payments")).n, 1);
  assert.equal(d.snapshot.rooms[0].pricing_snapshot.accommodation, 300);
});

test("services retain their booked prices while new services use current prices and fully paid reductions remain blocked", async () => {
  const reservation = await reserve();
  await db.query("insert into services(service_id,name,billing_type,price,max_quantity) values($1,'Table','quantity',100,3)", [id(400)]);
  let d = await detail(reservation);
  await edit(reservation, d, d.rooms, [{ serviceId: id(400), quantity: 2 }]);
  await db.exec("update services set price=999,is_active=false");
  d = await detail(reservation);
  await edit(reservation, d, d.rooms, [{ serviceId: id(400), quantity: 3 }]);
  assert.equal(Number((await detail(reservation)).bill.total_amount), 900);
  await db.query("insert into payments(reservation_id,amount,status) values($1,900,'verified')", [reservation]);
  await db.query("select refresh_reservation_payment_totals($1)", [reservation]);
  d = await detail(reservation);
  await assert.rejects(() => edit(reservation, d, d.rooms, [], 600), code("22023"));
});

test("owner, lifecycle, review, capacity, eligible count, stale prices and stale snapshots are checked in SQL", async () => {
  const reservation = await reserve({ eligible: 2 }), d = await detail(reservation);
  await assert.rejects(() => detail(reservation, id(101)), code("42501"));
  await assert.rejects(() => edit(reservation, d, d.rooms, [], 540, id(101)), code("42501"));
  for (const occupants of [0, 1, 999, 1.5]) await assert.rejects(() => edit(reservation, d, [{ ...d.rooms[0], occupants }], [], 540), code("22023"));
  const family = d.catalog.classifications.find(c => c.code === "family");
  await assert.rejects(() => edit(reservation, d, [{ classificationId: family.classification_id, pricingVersion: 999, occupants: 2 }], [], 540), code("40001"));
  await db.query("insert into payments(reservation_id,amount,status) values($1,540,'pending')", [reservation]);
  await assert.rejects(() => edit(reservation, d, d.rooms, [], 540), code("40001"));
  await db.exec("delete from payments");
  await db.query("update reservations set updated_at=clock_timestamp() where reservation_id=$1", [reservation]);
  await assert.rejects(() => edit(reservation, d, d.rooms, [], 540), code("40001"));
  await db.query("update reservations set checked_in_at=clock_timestamp() where reservation_id=$1", [reservation]);
  assert.match((await detail(reservation)).lockedReason, /before check-in/);
});

test("room shortages, maintenance and changed totals roll back credits, assignments, services and billing", async () => {
  const reservation = await reserve({ eligible: 1 });
  await db.exec("update physical_rooms set is_active=false where room_number<>'S01'");
  const d = await detail(reservation), beforeCharges = (await db.query("select * from room_charges order by charge_id")).rows;
  const added = { classificationId: d.rooms[0].classificationId, occupants: 1, pricingVersion: 1 };
  await assert.rejects(() => edit(reservation, d, [...d.rooms, added], [], 1160), code("40001"));
  await assert.rejects(() => edit(reservation, d, d.rooms, [], 1), code("40001"));
  assert.deepEqual((await detail(reservation)).snapshot, d.snapshot);
  assert.deepEqual((await db.query("select * from room_charges order by charge_id")).rows, beforeCharges);
  await assert.rejects(() => db.query("insert into room_charges(room_id,reservation_id,kind,description,amount,discount_basis_adjustment) values($1,$2,'room_adjustment','Forged credit',-100,-100)", [d.snapshot.rooms[0].room_id, reservation]), code("42501"));
  await db.exec("set role authenticated");
  try { await assert.rejects(() => detail(reservation), code("42501")); await assert.rejects(() => edit(reservation, d, d.rooms, [], 570), code("42501")); }
  finally { await db.exec("reset role"); }
});

test("room replacements recheck other bookings and maintenance after a stale availability preview", async () => {
  const reservation = await reserve({ eligible: 1 });
  await db.exec("update physical_rooms set is_active=false where room_number like 'F%' and room_number<>'F01'");
  const d = await detail(reservation), family = d.catalog.classifications.find(c => c.code === "family");
  const rooms = [{ ...d.rooms[0], classificationId: family.classification_id, pricingVersion: 1 }];
  const saved = (await one("select room_request_payload input from reservations where reservation_id=$1", [reservation])).input;
  await one("select room_guest_reserve($1,$2,$3::jsonb) result", [id(101), id(151), JSON.stringify({ ...saved,
    eligibleGuests: 0, expectedTotal: 600, rooms: [{ classificationId: family.classification_id, occupants: 2, pricingVersion: 1 }] })]);
  await assert.rejects(() => edit(reservation, d, rooms, [], 570), code("40001"));
  assert.deepEqual((await detail(reservation)).snapshot, d.snapshot);
  await db.exec("update reservations set status='expired' where guest_id='00000000-0000-4000-8000-000000000101'");
  await db.query("insert into room_maintenance(room_id,starts_at,ends_at,reason,created_by) select room_id,$1,$2,'Planned repair',$3 from physical_rooms where room_number='F01'", [d.reservation.start_datetime, d.reservation.end_datetime, id(1)]);
  await assert.rejects(() => edit(reservation, d, rooms, [], 570), code("40001"));
  assert.deepEqual((await detail(reservation)).snapshot, d.snapshot);
  assert.equal((await one("select count(*)::int n from room_charges where reservation_id=$1 and kind='room_adjustment'", [reservation])).n, 0);
});

test("a fully paid guest can choose a cheaper available room while payments remain intact and overpayment is reported", async () => {
  const reservation = await reserve({ family: true, occupants: 6, eligible: 1 });
  await db.query("insert into payments(reservation_id,amount,status) values($1,990,'verified')", [reservation]);
  await db.query("select refresh_reservation_payment_totals($1)", [reservation]);
  const d = await detail(reservation), standard = d.catalog.classifications.find(c => c.code === "standard");
  const result = await edit(reservation, d, [{ ...d.rooms[0], classificationId: standard.classification_id, pricingVersion: 1, occupants: 2 }]);
  assert.equal(Number(result.totalAmount), 570); assert.equal(Number(result.paidAmount), 990);
  assert.equal(Number(result.remainingBalance), 0); assert.equal(Number(result.overpaidAmount), 420);
  assert.equal(Number((await one("select amount from payments where reservation_id=$1", [reservation])).amount), 990);
  assert.equal(Number((await detail(reservation)).bill.discount_package_price), 300);
  assert.equal((await one("select count(*)::int n from room_charges where reservation_id=$1 and kind='room_adjustment'", [reservation])).n, 1);
});

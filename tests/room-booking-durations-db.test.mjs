import test, { before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRoomDatabase } from "./helpers/room-database.mjs";

const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const migration = readFileSync("docs/room-booking-durations-migration.sql", "utf8");
let db;
const one = async (sql, args = []) => (await db.query(sql, args)).rows[0];
const save = async (hours, version = 1, actor = id(1)) => (await one("select room_save_guest_durations($1,$2,$3::jsonb) result", [actor, version, JSON.stringify(hours)])).result;
const reserve = async (input, request = id(150)) => (await one("select room_guest_reserve($1,$2,$3::jsonb) result", [id(100), request, JSON.stringify(input)])).result;
const errorCode = code => error => error.code === code;
before(async () => {
  db = await createRoomDatabase();
  // Add the predecessor rate/inventory columns and its exclusion to the installed
  // allocator. The new migration must preserve this later dedicated-room patch.
  await db.exec("alter table room_classifications add column rate_8_hours numeric; alter table physical_rooms add column private_swimming_only boolean not null default false");
  const body = (await one("select pg_get_functiondef('public.room_guest_reserve(uuid,uuid,jsonb)'::regprocedure) body")).body;
  await db.exec(body.replace("and status<>'maintenance' order by room_number", "and status<>'maintenance' and not private_swimming_only order by room_number"));
  await db.exec(migration);
  await db.exec(migration);
});
after(async () => db?.close());
beforeEach(async () => {
  await db.exec("reset role; truncate guests,room_rate_versions,room_extensions,room_charges,room_activity,room_assignments,room_maintenance,room_catalog_links,room_occupancy_alerts,units,services,reservation_units,reservation_services,reservations,walk_in_guests,transactions,payments,refund_requests,reservation_reschedules,invoices,audit_logs,notifications,maintenance_blocks,staff_users cascade; update physical_rooms set status='vacant',is_active=true,private_swimming_only=false; update room_classifications set pricing_version=1,rate_3_hours=300,rate_8_hours=900,rate_12_hours=1200,additional_guest_rate=200,extension_hourly_rate=150,cleaning_buffer_minutes=60; update room_guest_durations set hours=array[3,12],version=1");
  await db.query("insert into staff_users values($1,'Admin','admin',true),($2,'Staff','staff',true),($3,'Disabled','admin',false)", [id(1), id(2), id(3)]);
  await db.query("insert into guests(id,first_name,last_name) values($1,'Customer','Guest')", [id(100)]);
});
async function input(duration = 3, overrides = {}) {
  const classification = await one("select classification_id from room_classifications where code='standard'");
  const start = new Date(Math.ceil((Date.now() + 86400000) / 1800000) * 1800000).toISOString();
  return { startDatetime: start, endDatetime: new Date(Date.parse(start) + duration * 3600000).toISOString(), durationHours: duration,
    firstName: "Customer", lastName: "Guest", phone: "+639171234567", address: "Street, City, Province, 1234",
    rooms: [{ classificationId: classification.classification_id, occupants: 2, pricingVersion: 1 }], eligibleGuests: 0, promoCode: null,
    selectedServices: [], specialRequests: "", expectedTotal: 300, bookingPolicyVersion: 1, termsPolicyId: id(200), privacyPolicyId: id(201), ...overrides };
}

test("admin duration settings are versioned, audited, published in the guest catalog and preserved on migration reruns", async () => {
  assert.deepEqual((await one("select hours from room_guest_durations")).hours, [3, 12]);
  assert.deepEqual(await save([12, 5, 8]), { hours: [5, 8, 12], version: 2 });
  await assert.rejects(() => save([3], 1), errorCode("40001"));
  const i = await input();
  const catalog = (await one("select room_guest_catalog($1,$2) result", [i.startDatetime, i.endDatetime])).result;
  assert.deepEqual(catalog.durationOptions, [5, 8, 12]);
  assert.equal((await one("select count(*)::int n from audit_logs where action='Updated guest room stay durations'")).n, 1);
  await db.exec(migration);
  assert.deepEqual((await one("select hours,version from room_guest_durations")), { hours: [5, 8, 12], version: 2 });
});

test("only active admins can change durations and browser roles cannot mutate the settings", async () => {
  for (const actor of [id(2), id(3), id(100), null]) await assert.rejects(() => save([5], 1, actor), errorCode("42501"));
  await db.exec("set role authenticated");
  try {
    await assert.rejects(() => save([5]), errorCode("42501"));
    await assert.rejects(() => db.exec("update room_guest_durations set hours=array[5]"), errorCode("42501"));
  } finally { await db.exec("reset role"); }
});

test("invalid, empty, duplicate and fractional durations fail atomically", async () => {
  for (const hours of [[], [2], [25], [4.5], ["5"], [3, 3], null, {}]) await assert.rejects(() => save(hours), errorCode("22023"));
  for (const duration of [2, 25, 4.5, "3"]) await assert.rejects(async () => reserve(await input(Number(duration), { durationHours: duration })), errorCode("22023"));
  assert.equal((await one("select count(*)::int n from reservations")).n, 0);
  assert.equal((await one("select version from room_guest_durations")).version, 1);
});

test("new room stays require an enabled duration and price configured bases and extensions consistently", async () => {
  await assert.rejects(async () => reserve(await input(5, { expectedTotal: 600 })), errorCode("22023"));
  await save([3, 5, 8, 10, 12, 14, 24]);
  for (const [index, [hours, base, extension]] of [[5, 300, 300], [8, 900, 0], [10, 900, 300], [12, 1200, 0], [14, 1200, 300], [24, 1200, 1800]].entries()) {
    const i = await input(hours, { expectedTotal: base + extension });
    const result = await reserve(i, id(151 + index));
    assert.equal(Number(result.totalAmount), base + extension);
    const assignment = await one("select * from room_assignments where reservation_id=$1", [result.id]);
    assert.equal(Date.parse(assignment.expected_checkout) - Date.parse(assignment.starts_at), hours * 3600000);
    assert.equal(assignment.pricing_snapshot.extension_charge, extension);
    assert.equal(Number((await one("select amount from room_charges where reservation_id=$1 and kind='accommodation'", [result.id])).amount), base);
    assert.equal(Number((await one("select coalesce(sum(amount),0) amount from room_charges where reservation_id=$1 and kind='extension'", [result.id])).amount), extension);
  }
});

test("discounts exclude extensions and retrying a saved booking survives duration and rate changes", async () => {
  await save([5]);
  const i = await input(5, { eligibleGuests: 1, expectedTotal: 570 });
  const first = await reserve(i);
  const bill = await one("select * from transactions where reservation_id=$1", [first.id]);
  assert.equal(Number(bill.discount_amount), 30);
  assert.equal(Number(bill.discount_package_price), 300);
  await save([3, 12], 2);
  await db.exec("update room_classifications set rate_3_hours=400,extension_hourly_rate=200,pricing_version=2");
  assert.equal((await reserve(i)).id, first.id);
  assert.equal(Number((await reserve(i)).totalAmount), 570);
  await assert.rejects(() => reserve(i, id(151)), errorCode("22023"));
  assert.equal((await one("select count(*)::int n from reservations")).n, 1);
});

test("missing rates cannot be published, and stale prices or unavailable inventory cannot create partial bookings", async () => {
  await db.exec("update room_classifications set rate_8_hours=null");
  await assert.rejects(() => save([8]), errorCode("22023"));
  await save([5]);
  await assert.rejects(async () => reserve(await input(5, { expectedTotal: 500 })), errorCode("40001"));
  await db.exec("update physical_rooms set private_swimming_only=true");
  await assert.rejects(async () => reserve(await input(5, { expectedTotal: 600 })), errorCode("40001"));
  for (const table of ["reservations", "room_assignments", "room_charges", "transactions"]) assert.equal((await one(`select count(*)::int n from ${table}`)).n, 0);
});

for (const cleaningMinutes of [0, 60]) test(`configured overnight stays reject overlaps and allow reuse only after the ${cleaningMinutes}-minute cleaning buffer`, async () => {
  await save([5]);
  await db.exec("update physical_rooms set is_active=false where room_number<>'S01'");
  await db.query("update room_classifications set cleaning_buffer_minutes=$1", [cleaningMinutes]);
  const initial = await input(5, { expectedTotal: 600 });
  const tomorrow = new Date(Date.now() + 86400000 + 8 * 3600000).toISOString().slice(0, 10);
  const start = Date.parse(`${tomorrow}T23:30:00+08:00`);
  const stay = offset => ({ ...initial, startDatetime: new Date(start + offset * 3600000).toISOString(), endDatetime: new Date(start + (offset + 5) * 3600000).toISOString() });
  const booked = await reserve(stay(0));
  const assignment = await one("select room_id,starts_at,expected_checkout from room_assignments where reservation_id=$1", [booked.id]);
  assert.equal(Date.parse(assignment.expected_checkout) - Date.parse(assignment.starts_at), 5 * 3600000);
  // A second browser can retain stale availability. The authoritative save
  // still rejects starts inside, before, or across the saved room interval.
  const blockedOffsets = [-4, 0, 1, 4, ...(cleaningMinutes ? [5, 5.5] : [])];
  for (const [index, offset] of blockedOffsets.entries()) {
    await assert.rejects(() => reserve({ ...stay(offset), firstName: "Unsaved" }, id(300 + index)), errorCode("40001"));
  }
  for (const table of ["reservations", "room_assignments", "transactions"]) assert.equal((await one(`select count(*)::int n from ${table}`)).n, 1);
  assert.equal((await one("select first_name from guests where id=$1", [id(100)])).first_name, "Customer");
  const catalog = (await one("select room_guest_catalog($1,$2) result", [new Date(start).toISOString(), new Date(start + 12 * 3600000).toISOString()])).result;
  const block = catalog.rooms.find(room => room.room_id === assignment.room_id).blocks[0];
  assert.equal(Date.parse(block.start_datetime), start - cleaningMinutes * 60000);
  assert.equal(Date.parse(block.end_datetime), start + 5 * 3600000 + cleaningMinutes * 60000);
  const next = await reserve(stay(5 + cleaningMinutes / 60), id(350));
  assert.notEqual(next.id, booked.id);
  assert.equal((await one("select count(*)::int n from room_assignments where room_id=$1", [assignment.room_id])).n, 2);
});

test("configured duration cannot cross room maintenance even if the calendar was loaded earlier", async () => {
  await save([5]);
  await db.exec("update physical_rooms set is_active=false where room_number<>'S01'");
  const room = await one("select room_id from physical_rooms where room_number='S01'");
  const i = await input(5, { expectedTotal: 600 });
  const maintenanceStart = new Date(Date.parse(i.startDatetime) + 4 * 3600000).toISOString();
  const maintenanceEnd = new Date(Date.parse(i.startDatetime) + 7 * 3600000).toISOString();
  await db.query("insert into room_maintenance(room_id,starts_at,ends_at,reason,created_by) values($1,$2,$3,'Planned repairs',$4)", [room.room_id, maintenanceStart, maintenanceEnd, id(1)]);
  await assert.rejects(() => reserve(i), errorCode("40001"));
  for (const table of ["reservations", "room_assignments", "room_charges", "transactions"]) assert.equal((await one(`select count(*)::int n from ${table}`)).n, 0);
});

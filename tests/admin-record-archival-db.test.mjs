import test, { before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";

let db;
const admin = "11111111-1111-4111-8111-111111111111", staff = "22222222-2222-4222-8222-222222222222", session = "33333333-3333-4333-8333-333333333333";
const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const one = async (sql, args = []) => (await db.query(sql, args)).rows[0];
const auth = async (who = admin, sid = session) => one("select set_config('request.jwt.claims',$1,false)", [JSON.stringify({ sub: who, session_id: sid })]);
const archive = (type, record, enabled = true, expected = null) => one("select set_admin_record_archived($1,$2,$3,'Historical record maintenance',$4) result", [type, record, enabled, expected]);
async function reservation(n = 1, status = "completed", age = "3 years") {
  await db.query("insert into reservations values($1,$2,now()-$3::interval,now()-$3::interval,now()-$3::interval)", [id(n), status, age]);
  return id(n);
}
before(async () => {
  db = new PGlite();
  await db.exec(`create role anon; create role authenticated; create role service_role; create schema auth; create schema cron;
    create function auth.uid() returns uuid language sql as $$select (nullif(current_setting('request.jwt.claims',true),'')::jsonb->>'sub')::uuid$$;
    create function auth.jwt() returns jsonb language sql as $$select nullif(current_setting('request.jwt.claims',true),'')::jsonb$$;
    create table cron.job(name text primary key,schedule text,command text);
    create function cron.schedule(text,text,text) returns integer language sql as $$insert into cron.job values($1,$2,$3) on conflict(name) do update set schedule=excluded.schedule,command=excluded.command returning 1$$;
    create table staff_users(id uuid primary key,role text,is_active boolean,active_session_id uuid);
    create table role_permissions(role text primary key,permissions text[]);
    create table reservations(reservation_id uuid primary key,status text,end_datetime timestamptz,created_at timestamptz,updated_at timestamptz);
    create table reservation_reschedules(reschedule_id uuid primary key,reservation_id uuid references reservations,created_at timestamptz,old_end timestamptz,new_end timestamptz,status text,approved_at timestamptz);
    create table ocular_visits(visit_id uuid primary key,scheduled_date date,created_at timestamptz,status text,reviewed_at timestamptz,cancelled_at timestamptz);
    create table payments(reservation_id uuid,status text);
    create table refund_requests(reservation_id uuid,status text);
    create table room_assignments(reservation_id uuid,state text);
    create table audit_logs(user_id uuid,auth_user_id uuid,action text,entity_type text,entity_id uuid,details jsonb);
    insert into staff_users values('${admin}','admin',true,'${session}'),('${staff}','staff',true,'${session}');
    insert into role_permissions values('staff',array['records']);
    grant usage on schema public,auth to authenticated,service_role;`);
  const migration = readFileSync("docs/admin-record-archival-migration.sql", "utf8").replace("create extension if not exists pg_cron;", "");
  await db.exec(migration); await db.exec(migration);
});
beforeEach(async () => {
  await db.exec("reset role;truncate admin_record_archives,audit_logs,reservation_reschedules,ocular_visits,payments,refund_requests,room_assignments,reservations;update staff_users set is_active=true;update role_permissions set permissions=array['records']");
  await auth();
});
after(async () => { await db?.close(); });

test("manual archives and restores preserve the original records, create audits and detect stale actions", async () => {
  const record = await reservation(), original = await one("select * from reservations where reservation_id=$1", [record]);
  const saved = (await archive("reservation", record)).result;
  assert.ok(saved.archived_at); assert.equal(saved.archived_by, admin); assert.equal(saved.automatic, false);
  await assert.rejects(() => archive("reservation", record), e => e.code === "40001");
  await assert.rejects(() => archive("reservation", record, false, new Date(0).toISOString()), e => e.code === "40001");
  const restored = (await archive("reservation", record, false, saved.archived_at)).result;
  assert.equal(restored.archived_at, null); assert.equal(restored.auto_archive_exempt, true);
  assert.deepEqual(await one("select * from reservations where reservation_id=$1", [record]), original);
  assert.equal((await one("select count(*) n from audit_logs")).n, 2);
  assert.equal((await one("select auto_archive_historical_records() n")).n, 0);
});

test("daily archiving covers all three record types after 2 years and is idempotent", async () => {
  await reservation(); await reservation(2, "completed", "1 year");
  await reservation(3, "completed", "2 years - 1 day"); await reservation(4, "completed", "2 years 1 day");
  await db.query("insert into reservation_reschedules values($1,$2,now()-interval '3 years',now()-interval '3 years',now()-interval '3 years','approved')", [id(20), id(1)]);
  await db.query("insert into ocular_visits values($1,current_date-1100,now()-interval '3 years','completed'),($2,current_date-1100,now()-interval '3 years','confirmed')", [id(30), id(31)]);
  assert.equal((await one("select auto_archive_historical_records() n")).n, 4);
  assert.equal((await one("select auto_archive_historical_records() n")).n, 0);
  const rows = (await db.query("select * from admin_record_archives")).rows;
  assert.deepEqual(rows.map(row => row.record_type).sort(), ["ocular", "reschedule", "reservation", "reservation"]);
  assert.ok(rows.every(row => row.automatic && row.archived_by === null));
  assert.equal((await one("select count(*) n from audit_logs")).n, 4);
  const job = await one("select * from cron.job");
  assert.equal(job.schedule, "0 20 * * *"); assert.match(job.command, /auto_archive_historical_records/);
});

test("active stays and unresolved financial, room and reschedule work are never archived", async () => {
  for (const [n, status] of [[1, "confirmed"], [2, "pending"], [3, "payment_submitted"], [4, "completed"], [5, "cancelled"], [6, "completed"], [7, "completed"], [8, "completed"]]) await reservation(n, status);
  await db.query("insert into payments values($1,'pending');", [id(4)]);
  await db.query("insert into refund_requests values($1,'payout_submitted');", [id(5)]);
  await db.query("insert into room_assignments values($1,'occupied'),($2,'reserved');", [id(6), id(7)]);
  await db.query("insert into reservation_reschedules values($1,$2,now()-interval '3 years',now()-interval '3 years',now()-interval '3 years','pending')", [id(20), id(8)]);
  assert.equal((await one("select auto_archive_historical_records() n")).n, 0);
  for (let n = 1; n <= 8; n++) await assert.rejects(() => archive("reservation", id(n)), e => e.code === "22023");
  await assert.rejects(() => archive("reschedule", id(20)), e => e.code === "22023");
  assert.equal((await one("select count(*) n from admin_record_archives")).n, 0);
});

test("non-admins, inactive admins and stale sessions cannot archive or directly forge metadata", async () => {
  await reservation(); await auth(staff);
  await assert.rejects(() => archive("reservation", id(1)), e => e.code === "42501");
  await auth(admin, id(99)); await assert.rejects(() => archive("reservation", id(1)), e => e.code === "42501");
  await auth(); await db.query("update staff_users set is_active=false where id=$1", [admin]);
  await assert.rejects(() => archive("reservation", id(1)), e => e.code === "42501");
  await db.exec("set role authenticated");
  await assert.rejects(() => one("select auto_archive_historical_records()"), e => e.code === "42501");
  await assert.rejects(() => one("insert into admin_record_archives values('reservation',$1,now(),null,'Forged',true,false,now())", [id(1)]), e => e.code === "42501");
});

test("record archive visibility follows records permission and guests cannot read archive reasons", async () => {
  await reservation(); await archive("reservation", id(1));
  await auth(staff); await db.exec("set role authenticated");
  assert.equal((await one("select count(*) n from admin_record_archives")).n, 1);
  await db.exec("reset role; update role_permissions set permissions='{}'"); await db.exec("set role authenticated");
  assert.equal((await one("select count(*) n from admin_record_archives")).n, 0);
  await auth(id(99)); assert.equal((await one("select count(*) n from admin_record_archives")).n, 0);
});

test("manual ocular and reschedule archives use their own IDs; restored records can be manually archived again", async () => {
  await reservation(); await db.query("insert into ocular_visits values($1,current_date-3,now()-interval '4 days','completed')", [id(10)]);
  await db.query("insert into reservation_reschedules values($1,$2,now()-interval '3 years',now()-interval '3 years',now()-interval '3 years','rejected')", [id(20), id(1)]);
  for (const [type, record] of [["ocular", id(10)], ["reschedule", id(20)]]) {
    const saved = (await archive(type, record)).result;
    await archive(type, record, false, saved.archived_at);
    assert.equal((await archive(type, record)).result.auto_archive_exempt, false);
  }
  await assert.rejects(() => archive("ocular", id(1)), e => e.code === "P0002");
  await assert.rejects(() => archive("payments", id(1)), e => e.code === "22023");
});

test("automatic archiving batches deterministically without losing remaining candidates", async () => {
  await reservation(1); await reservation(2); await reservation(3);
  assert.equal((await one("select auto_archive_historical_records(2) n")).n, 2);
  assert.equal((await one("select auto_archive_historical_records(2) n")).n, 1);
  await assert.rejects(() => one("select auto_archive_historical_records(0)"), e => e.code === "22023");
});

test("recent changes to an old reservation, reschedule or ocular visit reset its historical age", async () => {
  await reservation(1); await reservation(2);
  await db.query("update reservations set updated_at=now() where reservation_id=$1", [id(1)]);
  await db.query("insert into reservation_reschedules values($1,$2,now()-interval '3 years',now()-interval '3 years',now()-interval '3 years','approved',now())", [id(20), id(2)]);
  await db.query("insert into ocular_visits values($1,current_date-1100,now()-interval '3 years','rejected',now(),null),($2,current_date-1100,now()-interval '3 years','cancelled',null,now())", [id(30), id(31)]);
  assert.equal((await one("select auto_archive_historical_records() n")).n, 1);
  assert.equal((await one("select record_id from admin_record_archives")).record_id, id(2));
});

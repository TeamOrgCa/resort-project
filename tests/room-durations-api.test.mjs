import test from "node:test";
import assert from "node:assert/strict";
import { loadTsModule } from "./helpers/load-ts-module.mjs";

function harness({ admin = true, error = null } = {}) {
  const calls = [];
  const route = loadTsModule("app/api/admin/rooms/durations/route.ts", {
    "@/lib/server/admin-audit": { requireAdminStaff: async () => admin ? { staffUser: { id: "session-admin" } } : null },
    "@/lib/supabase/admin": { createAdminClient: () => ({
      from: table => { calls.push(table); const q = { select: () => q, eq: () => q, single: async () => ({ data: { hours: [3, 12], version: 1 }, error }) }; return q; },
      rpc: async (name, args) => { calls.push({ name, args }); return { data: { hours: args.p_hours, version: 2 }, error }; },
    }) },
  });
  return { calls, get: route.GET, post: body => route.POST(new Request("http://localhost/api/admin/rooms/durations", { method: "POST", body: JSON.stringify(body) })) };
}

test("duration settings require an admin session for both reads and writes", async () => {
  const h = harness({ admin: false });
  assert.equal((await h.get()).status, 403);
  assert.equal((await h.post({ durations: [5], expectedVersion: 1 })).status, 403);
  assert.equal(h.calls.length, 0);
});

test("admin duration saves validate whole hours, use the session identity and pass optimistic concurrency to SQL", async () => {
  const h = harness();
  for (const durations of [[], [2], [25], [4.5], ["8"], [3, 3], null]) assert.equal((await h.post({ durations, expectedVersion: 1 })).status, 400);
  assert.equal((await h.post({ durations: [5], expectedVersion: 0 })).status, 400);
  assert.equal(h.calls.length, 0);
  assert.equal((await h.post({ durations: [12, 5, 8], expectedVersion: 1, staffId: "forged" })).status, 200);
  assert.deepEqual(h.calls[0], { name: "room_save_guest_durations", args: { p_staff: "session-admin", p_version: 1, p_hours: [5, 8, 12] } });
  const result = await h.get();
  assert.equal(result.headers.get("cache-control"), "no-store");
  assert.deepEqual(await result.json(), { durations: [3, 12], version: 1 });
});

test("stale versions and missing migrations produce actionable errors", async () => {
  const stale = await harness({ error: { code: "40001", message: "Reload durations before saving" } }).post({ durations: [5], expectedVersion: 1 });
  assert.equal(stale.status, 409); assert.match((await stale.json()).message, /Reload/);
  for (const method of ["get", "post"]) {
    const h = harness({ error: { code: "PGRST202", message: "Missing function" } });
    const result = await h[method]({ durations: [5], expectedVersion: 1 });
    assert.equal(result.status, 503); assert.match((await result.json()).message, /room-booking-durations-migration.sql/);
  }
});

import test from "node:test";
import assert from "node:assert/strict";
import { loadTsModule } from "./helpers/load-ts-module.mjs";
const recordId = "11111111-1111-4111-8111-111111111111";
function harness({ role = "admin", authenticated = true, error = null } = {}) {
  const calls = [];
  const { PATCH } = loadTsModule("app/api/admin/records/archive/route.ts", {
    "@/lib/server/admin-audit": { requireActiveStaff: async () => authenticated ? { staffUser: { role }, supabase: { rpc: async (name, args) => { calls.push({ name, args }); return { data: {}, error }; } } } : null },
  });
  return { calls, patch: (body = {}) => PATCH(new Request("http://localhost/api/admin/records/archive", { method: "PATCH", body: JSON.stringify({ recordType: "reservation", recordId, archive: true, reason: "Historical record", expectedArchivedAt: null, ...body }) })) };
}
test("only authenticated administrators can archive or restore records", async () => {
  for (const [options, status] of [[{ authenticated: false }, 401], [{ role: "staff" }, 403], [{ role: "cashier" }, 403]]) {
    const h = harness(options); assert.equal((await h.patch()).status, status); assert.equal(h.calls.length, 0);
  }
});
test("archive and restore use the audited RPC with expected archive state", async () => {
  for (const archive of [true, false]) {
    const h = harness(), response = await h.patch({ archive });
    assert.equal(response.status, 200); assert.equal(response.headers.get("cache-control"), "no-store");
    assert.deepEqual(h.calls[0], { name: "set_admin_record_archived", args: { p_type: "reservation", p_id: recordId, p_archive: archive, p_reason: "Historical record", p_expected_archived_at: null } });
  }
});
test("invalid IDs, types, reasons and concurrency timestamps do not reach the database", async () => {
  for (const patch of [{ recordId: "bad" }, { recordType: "payments" }, { reason: "  " }, { reason: "x".repeat(501) }, { archive: "true" }, { expectedArchivedAt: "bad" }, { expectedArchivedAt: undefined }]) {
    const h = harness(); assert.equal((await h.patch(patch)).status, 400); assert.equal(h.calls.length, 0);
  }
});
test("races, ineligible records and missing migrations return useful failures", async () => {
  for (const [code, status] of [["40001", 409], ["22023", 400], ["42501", 403], ["P0002", 404], ["PGRST202", 503]]) {
    const h = harness({ error: { code, message: "Record changed" } }), response = await h.patch();
    assert.equal(response.status, status);
    if (status === 503) assert.match((await response.json()).message, /admin-record-archival-migration.sql/);
  }
});

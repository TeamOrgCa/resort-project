import test from "node:test";
import assert from "node:assert/strict";
import { loadTsModule } from "./helpers/load-ts-module.mjs";

const id = "11111111-1111-4111-8111-111111111111";
const baseRefund = { refund_id: id, status: "refunded", payout_method: "GCash", proof_path: `${id}/transfer.pdf` };
function harness({ authenticated = true, owned = true, refund = baseRefund, method = { name: "GCash", type: "ewallet" }, readError = null, signError = null } = {}) {
  const filters = [], signed = [], adminCalls = [];
  const { GET } = loadTsModule("app/api/reservations/refund/proof/route.ts", {
    "@/lib/supabase/server": { createClient: async () => ({
      auth: { getUser: async () => ({ data: { user: authenticated ? { id: "guest" } : null } }) },
      from: table => {
        const q = { select: () => q, eq: (column, value) => { filters.push({ table, column, value }); return q; },
          maybeSingle: async () => ({ data: table === "refund_requests" ? owned ? refund : null : method, error: readError }) };
        return q;
      },
    }) },
    "@/lib/supabase/admin": { createAdminClient: () => { adminCalls.push(true); return { storage: { from: bucket => ({ createSignedUrl: async (path, seconds) => {
      signed.push({ bucket, path, seconds }); return { data: { signedUrl: "https://storage.example.test/signed-proof" }, error: signError };
    } }) } }; } },
  });
  return { filters, signed, adminCalls, get: (query = `refundId=${id}`) => GET(new Request(`http://localhost/api/reservations/refund/proof?${query}`)) };
}

test("only the authenticated refund and reservation owner can open transfer proof", async () => {
  for (const [options, status] of [[{ authenticated: false }, 401], [{ owned: false }, 404]]) {
    const h = harness(options), response = await h.get();
    assert.equal(response.status, status); assert.equal(h.adminCalls.length, 0);
    assert.equal(response.headers.get("cache-control"), "private, no-store");
  }
  const h = harness(), response = await h.get();
  assert.equal(response.status, 302); assert.equal(response.headers.get("location"), "https://storage.example.test/signed-proof");
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  assert.equal(response.headers.get("referrer-policy"), "no-referrer");
  assert.deepEqual(h.signed, [{ bucket: "refund-proofs", path: baseRefund.proof_path, seconds: 300 }]);
  for (const column of ["guest_id", "reservations.guest_id"]) assert.ok(h.filters.some(filter => filter.table === "refund_requests" && filter.column === column && filter.value === "guest"));
});

test("cash, incomplete refunds, missing or unsafe proof cannot generate a viewing URL", async () => {
  for (const options of [
    { refund: { ...baseRefund, payout_method: "Cash" }, method: { name: "Cash", type: "cash" } },
    { refund: { ...baseRefund, payout_method: "At resort" }, method: { name: "At resort", type: " Cash " } },
    { refund: { ...baseRefund, payout_method: null } }, { method: null },
    ...["pending", "approved", "payout_submitted", "rejected"].map(status => ({ refund: { ...baseRefund, status } })),
    ...[null, "other/transfer.pdf", `${id}/../other/transfer.pdf`, `${id}/folder\\transfer.pdf`].map(proof_path => ({ refund: { ...baseRefund, proof_path } })),
  ]) {
    const h = harness(options); assert.equal((await h.get()).status, 404); assert.equal(h.adminCalls.length, 0);
  }
});

test("requests cannot choose a file path and storage failures return a retry message", async () => {
  const invalid = harness(); assert.equal((await invalid.get("refundId=invalid")).status, 400); assert.equal(invalid.adminCalls.length, 0);
  const h = harness(); await h.get(`refundId=${id}&path=another-guests-proof.pdf`);
  assert.equal(h.signed[0].path, baseRefund.proof_path);
  const failed = harness({ signError: { message: "Missing file" } }), response = await failed.get();
  assert.equal(response.status, 503); assert.match((await response.json()).message, /retry/i);
  const readFailure = harness({ readError: { message: "Database unavailable" } });
  assert.equal((await readFailure.get()).status, 503); assert.equal(readFailure.adminCalls.length, 0);
});

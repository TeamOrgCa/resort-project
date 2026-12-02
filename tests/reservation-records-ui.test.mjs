import test, { after } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { act, createElement, useState } from "react";
import { loadTsModule } from "./helpers/load-ts-module.mjs";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/admin/records" });
globalThis.window = dom.window; globalThis.document = dom.window.document;
globalThis.HTMLElement = dom.window.HTMLElement; globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const { createRoot } = await import("react-dom/client");
after(() => dom.window.close());
const id = "11111111-1111-4111-8111-111111111111", walkId = "22222222-2222-4222-8222-222222222222";
async function mount({ failProfiles = false, detailFails = false, reviewable = false, rescheduleState = null, legacyPermission = true, archival = false, archiveFails = false } = {}) {
  const originalFetch = globalThis.fetch, reads = [], requests = []; let failDetail = detailFails;
  const state = { reviewError: false, deferReview: null };
  const r = { reservation_id: id, reference_number: "MV-WALKIN", guest_id: null, walk_in_guest_id: walkId,
    start_datetime: "2027-06-14T08:00:00+08:00", end_datetime: "2027-06-14T16:00:00+08:00", adult_count: 20, child_count: 2,
    status: "completed", created_at: "2027-06-01T08:00:00+08:00", booking_type: "walk_in", booking_mode: "day",
    checked_in_at: "2027-06-14T08:10:00+08:00", checked_out_at: "2027-06-14T16:00:00+08:00", special_requests: "Guest requested a mattress." };
  const guest = { first_name: "Maria", last_name: "Walkin", email: "maria@example.com", phone_number: "09123456789", address: "Taytay" };
  const data = {
    reservations: [r, { ...r, reservation_id: "33333333-3333-4333-8333-333333333333", reference_number: "MV-ONLINE", guest_id: walkId, walk_in_guest_id: null, status: "confirmed" },
      { ...r, reservation_id: "44444444-4444-4444-8444-444444444444", reference_number: "MV-MISSING", walk_in_guest_id: "missing", status: "cancelled" }],
    guests: [{ id: walkId, first_name: "Juan", last_name: "Online" }], walk_in_guests: [{ walk_in_guest_id: walkId, ...guest }],
    reservation_reschedules: [{ reschedule_id: "reschedule", reservation_id: id, requested_by: null, old_start: r.start_datetime, old_end: r.end_datetime, new_start: r.start_datetime, new_end: r.end_datetime, reschedule_fee: 50, rate_adjustment: 0, reason: "Family schedule changed", status: "approved", created_at: r.created_at }],
    ocular_visits: [], ocular_time_slots: [], staff_users: [{ id: "staff", role: archival ? "admin" : "staff" }], role_permissions: [{ role: "staff", permissions: ["records"] }], admin_record_archives: [],
  };
  if (archival) data.ocular_visits.push({ visit_id: "visit", reference_number: "MV-VISIT", guest_id: walkId, scheduled_date: "2020-06-14", status: "completed", created_at: r.created_at });
  if (reviewable) {
    data.reservation_reschedules[0].status = "pending";
    data.ocular_visits.push({ visit_id: "visit", reference_number: "MV-VISIT", guest_id: walkId, scheduled_date: "2027-06-14", time_slot_id: "slot", status: "pending", created_at: r.created_at });
    data.ocular_time_slots.push({ slot_id: "slot", start_time: "09:00", end_time: "10:00" });
    data.role_permissions[0].permissions.push("ocular_approval");
    if (legacyPermission) data.role_permissions[0].permissions.push("reschedule_approval");
  }
  if (rescheduleState) data.reservation_reschedules[0].status = rescheduleState;
  const client = { auth: { getUser: async () => ({ data: { user: { id: "staff" } } }) }, from(table) {
    const predicates = []; let fields = null, range = null;
    reads.push({ table });
    const result = () => {
      let rows = (data[table] ?? []).filter(row => predicates.every(predicate => predicate(row)));
      if (range) rows = rows.slice(range[0], range[1] + 1);
      if (fields) rows = rows.map(row => Object.fromEntries(fields.split(",").map(field => [field.trim(), row[field.trim()]])));
      return { data: rows, error: failProfiles && table === "walk_in_guests" || archiveFails && table === "admin_record_archives" ? { message: "Read failed" } : null };
    };
    const q = { select: selected => { fields = selected; return q; }, order: () => q,
      range: (from, to) => { range = [from, to]; return q; }, in: (key, values) => { predicates.push(row => values.includes(row[key])); return q; },
      eq: (key, value) => { predicates.push(row => row[key] === value); return q; },
      maybeSingle: async () => { const response = result(); return { ...response, data: response.data[0] ?? null }; },
      then: (yes, no) => Promise.resolve(result()).then(yes, no) };
    return q;
  } };
  globalThis.fetch = async (url, options) => {
    if (options?.method === "PATCH") {
      const body = JSON.parse(options.body); requests.push({ url, method: "PATCH", body });
      let record = data.admin_record_archives.find(row => row.record_type === body.recordType && row.record_id === body.recordId);
      if (!record) { record = { record_type: body.recordType, record_id: body.recordId }; data.admin_record_archives.push(record); }
      record.archived_at = body.archive ? "2026-12-02T00:00:00Z" : null; record.reason = body.reason; record.automatic = false;
      return Response.json({ success: true, record, message: body.archive ? "Record archived." : "Record restored." });
    }
    if (options?.method === "POST") {
      requests.push({ url, method: "POST", body: JSON.parse(options.body) });
      const finish = () => {
        if (state.reviewError) return Response.json({ success: false, message: "Review could not be saved. Please retry." }, { status: 503 });
        const ocular = url.includes("ocular-visits"), approval = url.endsWith("/approve");
        (ocular ? data.ocular_visits[0] : data.reservation_reschedules[0]).status = approval ? (ocular ? "confirmed" : "approved") : "rejected";
        return Response.json({ success: true, message: "Review saved." });
      };
      return state.deferReview ? state.deferReview(finish) : finish();
    }
    requests.push({ url, method: options?.method ?? "GET" });
    if (failDetail) return Response.json({ message: "Unable to load this reservation record. Please retry." }, { status: 503 });
    return Response.json({ detail: { reservation: r, guest,
      units: [{ name: "Cottage A", quantity: 1, price: 8000 }], services: [{ name: "Mattress rental", quantity: 2, price: 300 }],
      bill: { total: 8900, paid: 8900, balance: 0, status: "paid" } } });
  };
  const Component = loadTsModule("app/admin/(portal)/records/page.tsx", {
    "@/lib/supabase/client": { createClient: () => client },
    "@/lib/admin/use-module-tab": { useModuleTab: () => useState("Reservation Records") },
  }).default;
  const container = document.createElement("div"); document.body.append(container); const root = createRoot(container);
  await act(async () => root.render(createElement(Component)));
  return { container, reads, requests, state, allowDetail: () => { failDetail = false; }, async close() {
    await act(async () => root.unmount()); container.remove(); globalThis.fetch = originalFetch;
  } };
}
const row = (container, ref) => [...container.querySelectorAll("tbody tr")].find(row => row.textContent.includes(ref));
const click = async element => { assert.ok(element); assert.equal(element.disabled, false); await act(async () => element.click()); };

test("records resolves separate walk-in and account names, including the walk-in owner of a reschedule", async () => {
  const h = await mount();
  try {
    assert.match(row(h.container, "MV-WALKIN").textContent, /Maria Walkin/);
    assert.match(row(h.container, "MV-ONLINE").textContent, /Juan Online/);
    assert.match(row(h.container, "MV-MISSING").textContent, /Guest profile unavailable/);
    for (const ref of ["MV-WALKIN", "MV-ONLINE", "MV-MISSING"]) assert.equal(row(h.container, ref).querySelector("button").disabled, false);
    await click([...h.container.querySelectorAll('[aria-label="Record sections"] button')].find(tab => tab.textContent === "Reschedule History"));
    assert.match(h.container.textContent, /Maria Walkin/);
    assert.match(h.container.textContent, /Family schedule changed/);
  } finally { await h.close(); }
});

test("completed reservation View opens a read-only walk-in dialog using Records access", async () => {
  const h = await mount();
  try {
    await click(row(h.container, "MV-WALKIN").querySelector("button"));
    const dialog = document.querySelector('[role="dialog"]'); assert.ok(dialog);
    for (const text of ["Maria Walkin", "maria@example.com", "Staff entry / Walk-in", "Completed", "Cottage A", "Mattress rental", "8,900", "Guest requested a mattress."]) assert.ok(dialog.textContent.includes(text), text);
    assert.equal(dialog.querySelector('input,textarea,select'), null);
    assert.doesNotMatch(dialog.textContent, /Save reservation|Mark guest checked in|Approve|Reject/);
    assert.deepEqual(h.requests, [{ url: `/api/admin/records/reservations/${id}`, method: "GET" }]);
    await click(dialog.querySelector('[aria-label="Close booking dialog"]'));
    assert.equal(document.querySelector('[role="dialog"]'), null);
  } finally { await h.close(); }
});

test("profile and detail failures show errors, and details can be retried", async () => {
  const failed = await mount({ failProfiles: true });
  try { assert.match(failed.container.textContent, /Failed to load records/); }
  finally { await failed.close(); }
  const h = await mount({ detailFails: true });
  try {
    await click(row(h.container, "MV-WALKIN").querySelector("button"));
    const dialog = document.querySelector('[role="dialog"]');
    assert.match(dialog.textContent, /Unable to load this reservation record/);
    h.allowDetail(); await click([...dialog.querySelectorAll("button")].find(button => button.textContent === "Retry details"));
    assert.match(dialog.textContent, /Maria Walkin/);
  } finally { await h.close(); }
});

const button = (container, text) => [...container.querySelectorAll("button")].find(button => button.textContent.trim() === text);
async function archiveStatus(container, status) {
  const select = container.querySelector('[aria-label="Archive status"]');
  await act(async () => { Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, "value").set.call(select, status); select.dispatchEvent(new window.Event("change", { bubbles: true })); });
}
async function typeReason(dialog, value) {
  const input = dialog.querySelector("textarea");
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value").set.call(input, value);
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
}

test("administrators archive and restore each Records tab with a reason and confirmation", async () => {
  for (const [tab, reference, type, recordId] of [["Reservation Records", "MV-WALKIN", "reservation", id], ["Reschedule History", "MV-WALKIN", "reschedule", "reschedule"], ["Ocular Visit Records", "MV-VISIT", "ocular", "visit"]]) {
    const h = await mount({ archival: true });
    try {
      await click(button(h.container.querySelector('[aria-label="Record sections"]'), tab));
      await click(row(h.container, reference).querySelector('[aria-haspopup="menu"]'));
      await click(button(document.body.querySelector('[role="menu"]'), "Archive"));
      let dialog = document.querySelector('[role="dialog"]');
      assert.equal(button(dialog, "Confirm archive").disabled, true);
      await typeReason(dialog, "Old historical record");
      assert.equal(h.requests.length, 0);
      await click(button(dialog, "Confirm archive"));
      assert.equal(row(h.container, reference), undefined);
      assert.deepEqual(h.requests[0], { url: "/api/admin/records/archive", method: "PATCH", body: { recordType: type, recordId, archive: true, expectedArchivedAt: null, reason: "Old historical record" } });
      await archiveStatus(h.container, "Archived");
      assert.match(row(h.container, reference).textContent, /Old historical record/);
      await click(row(h.container, reference).querySelector('[aria-haspopup="menu"]'));
      await click(button(document.body.querySelector('[role="menu"]'), "Restore"));
      dialog = document.querySelector('[role="dialog"]');
      await typeReason(dialog, "Needed for follow-up"); await click(button(dialog, "Confirm restore"));
      assert.equal(h.requests[1].body.expectedArchivedAt, "2026-12-02T00:00:00Z");
      assert.equal(h.requests[1].body.archive, false);
      assert.equal(row(h.container, reference), undefined);
      await archiveStatus(h.container, "Active"); assert.ok(row(h.container, reference));
    } finally { await h.close(); }
  }
});

test("active reservations cannot be archived and staff see only View actions", async () => {
  const h = await mount({ archival: true });
  try {
    await click(row(h.container, "MV-ONLINE").querySelector('[aria-haspopup="menu"]'));
    assert.equal(button(document.body.querySelector('[role="menu"]'), "Archive").disabled, true);
  } finally { await h.close(); }
  const staff = await mount();
  try { assert.equal(staff.container.querySelector('[aria-haspopup="menu"]'), null); assert.ok(button(row(staff.container, "MV-WALKIN"), "View")); }
  finally { await staff.close(); }
  const failed = await mount({ archiveFails: true });
  try { assert.match(failed.container.textContent, /admin-record-archival-migration.sql/); }
  finally { await failed.close(); }
});

test("applied reschedules are history records with a View action and no approval controls", async () => {
  const h = await mount({ reviewable: true, rescheduleState: "approved" });
  try {
    await click(button(h.container.querySelector('[aria-label="Record sections"]'), "Reschedule History"));
    assert.match(row(h.container, "MV-WALKIN").textContent, /Applied/);
    assert.match(h.container.textContent, /New Schedule/); assert.match(h.container.textContent, /Recorded/);
    assert.doesNotMatch(h.container.textContent, /Requested Schedule|Reschedule Requests/);
    await click(button(row(h.container, "MV-WALKIN"), "View"));
    const dialog = document.querySelector('[role="dialog"]');
    assert.match(dialog.textContent, /Reschedule history details/); assert.match(dialog.textContent, /Family schedule changed/);
    assert.match(dialog.textContent, /Applied changes require no approval/);
    assert.equal(button(dialog, "Approve legacy change"), undefined); assert.equal(button(dialog, "Reject legacy change"), undefined);
    assert.equal(h.requests.length, 0);
  } finally { await h.close(); }
});

test("older pending entries retain explicit legacy resolution inside details, with reasons and confirmation", async () => {
  for (const action of ["Approve", "Reject"]) {
    const h = await mount({ reviewable: true });
    try {
      await click(button(h.container.querySelector('[aria-label="Record sections"]'), "Reschedule History"));
      const entry = row(h.container, "MV-WALKIN"); assert.match(entry.textContent, /Legacy pending/);
      assert.equal(button(entry, "Approve"), undefined);
      await click(button(entry, "View"));
      const details = document.querySelector('[role="dialog"]'); assert.match(details.textContent, /proposed dates have not been applied/);
      await click(button(details, `${action} legacy change`));
      const dialog = document.querySelector('[role="dialog"]'); assert.match(dialog.textContent, new RegExp(`${action} legacy reschedule`));
      const confirm = button(dialog, action === "Approve" ? "Confirm approval" : "Confirm rejection");
      if (action === "Reject") {
        assert.equal(confirm.disabled, true); await typeReason(dialog, "   "); assert.equal(confirm.disabled, true);
        await typeReason(dialog, "  Schedule reviewed with guest.  ");
      } else assert.equal(dialog.querySelector("textarea"), null);
      assert.equal(h.requests.length, 0); await click(confirm);
      assert.equal(document.querySelector('[role="dialog"]'), null);
      assert.deepEqual(h.requests, [{ url: `/api/admin/reschedule-requests/${action.toLowerCase()}`, method: "POST", body: { rescheduleId: "reschedule", ...(action === "Reject" ? { rejectionReason: "Schedule reviewed with guest." } : {}) } }]);
      assert.match(h.container.textContent, /Review saved/);
    } finally { await h.close(); }
  }
  const h = await mount({ reviewable: true, legacyPermission: false });
  try {
    await click(button(h.container.querySelector('[aria-label="Record sections"]'), "Reschedule History"));
    await click(button(row(h.container, "MV-WALKIN"), "View"));
    const dialog = document.querySelector('[role="dialog"]');
    assert.equal(button(dialog, "Approve legacy change"), undefined); assert.equal(button(dialog, "Reject legacy change"), undefined);
  } finally { await h.close(); }
});

test("legacy resolution retains reasons on failure and blocks duplicate submissions and dismissal while saving", async () => {
  const h = await mount({ reviewable: true }); let release;
  try {
    await click(button(h.container.querySelector('[aria-label="Record sections"]'), "Reschedule History"));
    const open = async () => { await click(button(row(h.container, "MV-WALKIN"), "View")); await click(button(document.querySelector('[role="dialog"]'), "Reject legacy change")); };
    await open(); await typeReason(document.querySelector('[role="dialog"]'), "Old reason");
    await click(button(document.querySelector('[role="dialog"]'), "Cancel"));
    assert.equal(document.querySelector('[role="dialog"]'), null); assert.equal(h.requests.length, 0);
    await open(); const dialog = document.querySelector('[role="dialog"]'); assert.equal(dialog.querySelector("textarea").value, "");
    await typeReason(dialog, "Schedule is unavailable."); h.state.reviewError = true;
    await click(button(dialog, "Confirm rejection"));
    assert.match(dialog.querySelector('[role="alert"]').textContent, /Review could not be saved/); assert.equal(dialog.querySelector("textarea").value, "Schedule is unavailable.");
    h.state.reviewError = false; h.state.deferReview = finish => new Promise(resolve => { release = () => resolve(finish()); });
    await click(button(dialog, "Confirm rejection")); assert.equal(button(dialog, "Saving...").disabled, true);
    await act(async () => {
      dialog.querySelector("form").dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
      document.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    assert.equal(h.requests.length, 2); assert.equal(document.querySelector('[role="dialog"]'), dialog);
    await act(async () => release()); assert.equal(document.querySelector('[role="dialog"]'), null);
  } finally { await h.close(); }
});

import test, { after } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { loadTsModule } from "./helpers/load-ts-module.mjs";
import { roomDetail, familyId, assignmentId } from "./helpers/guest-room-edit.mjs";
const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/manage" });
for (const key of ["window", "document", "HTMLElement", "Node"]) globalThis[key] = dom.window[key];
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const { createRoot } = await import("react-dom/client");
after(() => dom.window.close());
const Component = loadTsModule("components/manage/GuestBookingEditor.tsx").default;
const button = (host, text) => [...host.querySelectorAll("button")].find(button => button.textContent === text);
async function click(element) { assert.ok(element); assert.equal(element.disabled, false); await act(async () => element.click()); }
async function change(element, value) {
  assert.ok(element); await act(async () => {
    const proto = element.tagName === "SELECT" ? window.HTMLSelectElement.prototype : window.HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value").set.call(element, String(value));
    element.dispatchEvent(new window.Event(element.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
  });
}
async function mount({ detail = roomDetail, fail = false } = {}) {
  const original = globalThis.fetch, posts = [], saved = [], busy = [];
  globalThis.fetch = async (url, options) => {
    if (options?.method === "POST") { posts.push({ url, body: JSON.parse(options.body) }); return fail
      ? Response.json({ message: "Room assignments changed. Reload before saving." }, { status: 409 })
      : Response.json({ success: true, totalAmount: posts.at(-1).body.expectedTotal, remainingBalance: posts.at(-1).body.expectedTotal, adultCount: 4, childCount: 0, services: [], message: "Room booking updated." }); }
    return Response.json(detail);
  };
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  await act(async () => root.render(createElement(Component, { reservationId: roomDetail.reservation.reservation_id, onSaved: data => saved.push(data), onBusyChange: value => busy.push(value) })));
  return { host, posts, saved, busy, close: async () => { await act(async () => root.unmount()); host.remove(); globalThis.fetch = original; } };
}

test("the guest editor opens real room controls without private package rates or the staff-only message", async () => {
  const h = await mount();
  try {
    assert.match(h.host.textContent, /Edit room accommodation/);
    assert.doesNotMatch(h.host.textContent, /Use Room Management|incomplete|private package rates/);
    assert.equal(button(h.host, "Remove room 1").disabled, true);
    assert.equal(button(h.host, "Save Room Changes").disabled, true);
    await change(h.host.querySelector('[aria-label="Room 1 type"]'), familyId);
    await change(h.host.querySelector('[aria-label="Room 1 guests"]'), 4);
    assert.match(h.host.querySelector('[aria-label="Updated bill preview"]').textContent, /775\.00/);
    await click(button(h.host, "Save Room Changes")); await click(button(document.body, "Confirm changes"));
    assert.equal(h.posts.length, 1); assert.match(h.posts[0].url, /\/reservations\/rooms\/edit/);
    assert.equal(h.posts[0].body.expectedTotal, 775); assert.equal(h.posts[0].body.rooms[0].occupants, 4);
    assert.equal(h.posts[0].body.rooms[0].classificationId, familyId); assert.equal(h.posts[0].body.rooms[0].assignmentId, assignmentId);
    assert.equal(h.saved.length, 1); assert.deepEqual(h.busy, [true, false]);
  } finally { await h.close(); }
});

test("guests add and remove rooms within available inventory and capacity validation blocks invalid saves", async () => {
  const h = await mount();
  try {
    await click(button(h.host, "+ Add room")); await click(button(h.host, "+ Add room"));
    assert.equal(button(h.host, "+ Add room").disabled, true);
    await click(button(h.host, "Remove room 2"));
    assert.equal(button(h.host, "+ Add room").disabled, false);
    await change(h.host.querySelector('[aria-label="Room 1 guests"]'), 99);
    assert.equal(button(h.host, "Save Room Changes").disabled, true);
    assert.match(h.host.textContent, /within its capacity/); assert.equal(h.posts.length, 0);
  } finally { await h.close(); }
});

test("room review locks disable edits and stale assignment failures require reload", async () => {
  const locked = await mount({ detail: { ...roomDetail, lockedReason: "Resolve pending payment review", canReduceServices: false } });
  try { assert.equal(locked.host.querySelector("fieldset").disabled, true); assert.equal(button(locked.host, "Save Room Changes").disabled, true); }
  finally { await locked.close(); }
  const h = await mount({ fail: true });
  try {
    await change(h.host.querySelector('[aria-label="Room 1 guests"]'), 3);
    await click(button(h.host, "Save Room Changes")); await click(button(document.body, "Confirm changes"));
    assert.equal(h.posts.length, 1); assert.equal(h.saved.length, 0); assert.equal(button(h.host, "Save Room Changes").disabled, true);
    await click(button(h.host, "Reload room booking"));
    assert.equal(h.host.querySelector('[aria-label="Room 1 guests"]').value, "2");
  } finally { await h.close(); }
});

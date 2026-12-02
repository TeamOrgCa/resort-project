import test, { after } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { loadTsModule } from "./helpers/load-ts-module.mjs";
const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/admin/rooms?panel=settings" });
for (const key of ["window", "document", "HTMLElement", "Node"]) globalThis[key] = dom.window[key];
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const { createRoot } = await import("react-dom/client");
after(() => dom.window.close());
async function mount({ conflict = false, missing = false } = {}) {
  const original = globalThis.fetch, calls = [];
  globalThis.fetch = async (_url, options) => {
    calls.push(options);
    if (missing) return Response.json({ message: "Apply room-booking-durations-migration.sql" }, { status: 503 });
    if (options?.method === "POST") return conflict ? Response.json({ message: "Room durations changed" }, { status: 409 }) : Response.json({ durations: JSON.parse(options.body).durations, version: 2, message: "Room durations saved." });
    return Response.json({ durations: [3, 12], version: 1 });
  };
  const Component = loadTsModule("components/admin/rooms/RoomDurationEditor.tsx").default;
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  await act(async () => root.render(createElement(Component)));
  return { host, calls, close: async () => { await act(async () => root.unmount()); host.remove(); globalThis.fetch = original; } };
}
const checkbox = (host, hours) => [...host.querySelectorAll("label")].find(label => label.textContent === `${hours} hours`).querySelector("input");
const click = async element => { assert.ok(element); assert.equal(element.disabled, false); await act(async () => element.click()); };

test("admins enable and disable room durations, require one option and save the versioned selection", async () => {
  const h = await mount();
  try {
    const save = h.host.querySelector('button[type="submit"]');
    assert.equal(save.disabled, true);
    await click(checkbox(h.host, 3)); await click(checkbox(h.host, 12));
    assert.equal(save.disabled, true);
    assert.match(h.host.textContent, /Keep at least one duration/);
    await click(checkbox(h.host, 5)); await click(checkbox(h.host, 8));
    await click(save);
    assert.deepEqual(JSON.parse(h.calls.at(-1).body), { durations: [5, 8], expectedVersion: 1 });
    assert.equal(save.disabled, true);
    assert.match(h.host.querySelector('[role="status"]').textContent, /saved/);
  } finally { await h.close(); }
});

test("stale duration edits require reload and migration failures never show editable defaults", async () => {
  const h = await mount({ conflict: true });
  try {
    await click(checkbox(h.host, 5)); await click(h.host.querySelector('button[type="submit"]'));
    assert.equal(h.host.querySelector('button[type="submit"]').disabled, true);
    assert.match(h.host.querySelector('[role="alert"]').textContent, /Reload durations/);
    await click([...h.host.querySelectorAll("button")].find(button => button.textContent === "Reload durations"));
    assert.equal(checkbox(h.host, 5).checked, false);
    assert.equal(checkbox(h.host, 3).checked, true);
  } finally { await h.close(); }
  const missing = await mount({ missing: true });
  try {
    assert.equal(missing.host.querySelector('button[type="submit"]').disabled, true);
    assert.equal(missing.host.querySelector("fieldset").disabled, true);
    assert.match(missing.host.querySelector('[role="alert"]').textContent, /migration/);
  } finally { await missing.close(); }
});

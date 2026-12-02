import test, { after } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { loadTsModule } from "./helpers/load-ts-module.mjs";
import { legacyRates } from "./helpers/package-rates.mjs";
import { swimmingRoomCatalog, standardId, familyId } from "./helpers/swimming-rooms.mjs";
const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/manage" });
globalThis.window = dom.window; globalThis.document = dom.window.document; globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const { createRoot } = await import("react-dom/client"); after(() => dom.window.close());
const Component = loadTsModule("components/manage/GuestBookingEditor.tsx").default;
const service = "44444444-4444-4444-8444-444444444444", extra = "55555555-5555-4555-8555-555555555555";
const detail = { reservation: { reservation_id: "booking", status: "confirmed", booking_mode: "day", adult_count: 22, child_count: 0, start_datetime: "2027-06-14T08:00:00+08:00", end_datetime: "2027-06-14T16:00:00+08:00" },
  services: [{ service_id: service, quantity: 2, price_at_time: 100 }], catalogServices: [{ service_id: service, name: "Table", price: 999, is_active: false }, { service_id: extra, name: "Karaoke", price: 500, is_active: true }],
  bill: { total_amount: 8600, paid_amount: 1720, status: "partial" }, version: "a".repeat(64), packageRates: legacyRates, lockedReason: null, canChangeGuests: true, canReduceServices: true };
const button = (c, text) => [...c.querySelectorAll("button")].find(button => button.textContent.trim() === text);
const click = element => act(async () => { assert.ok(element); assert.equal(element.disabled, false); element.click(); });
async function input(el, value) { await act(async () => { const proto = el.tagName === "SELECT" ? window.HTMLSelectElement.prototype : window.HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value").set.call(el, String(value)); el.dispatchEvent(new window.Event(el.tagName === "SELECT" ? "change" : "input", { bubbles: true })); }); }
async function mount({ loaded = detail, fetcher = async () => Response.json({ success: true }), roomCatalog = swimmingRoomCatalog } = {}) {
  const original = globalThis.fetch; globalThis.fetch = (url, options) => options?.method ? fetcher(url, options) : Promise.resolve(Response.json(url.startsWith("/api/booking/rooms?") ? { success:true,...roomCatalog } : loaded));
  const c = document.createElement("div"); document.body.append(c); const root = createRoot(c); const busy = [], saved = [];
  await act(async () => root.render(createElement(Component, { reservationId: "booking", onBusyChange: value => busy.push(value), onSaved: result => saved.push(result) })));
  return { c, busy, saved, close: async () => { await act(async () => root.unmount()); c.remove(); globalThis.fetch = original; } };
}

test("customer edits use rental hours while keeping the original booked type after catalog changes", async () => {
  const h = await mount({ loaded: { ...detail,
    services: [{ ...detail.services[0], billing_type: "quantity" }],
    catalogServices: [{ ...detail.catalogServices[0], billing_type: "duration" }, { ...detail.catalogServices[1], billing_type: "duration", max_quantity: 6 }],
  } });
  try {
    assert.ok(h.c.querySelector('[aria-label="Quantity for Table"]'));
    await input(h.c.querySelector('[aria-label="New service"]'), extra);
    const hours = h.c.querySelector('[aria-label="New service hours"]'); assert.ok(hours); assert.equal(hours.max, "6");
    await input(hours, 3); await click(button(h.c, "Add Service"));
    assert.equal(h.c.querySelector('[aria-label="Duration (Hours) for Karaoke"]').value, "3");
    assert.match(h.c.textContent, /per hour/);
    assert.match(h.c.querySelector('[aria-label="Updated bill preview"]').textContent, /10,100/);
  } finally { await h.close(); }
});

test('public guest edits load without private rates and retain separate adult and child admission pricing', async () => {
  let posted;
  const h = await mount({ loaded: { ...detail, packageRates: null,
    reservation: { ...detail.reservation, commercial_type: 'public_swimming', package_rate_version: null,
      adult_count: 2, child_count: 1, public_admission_amount: 420, public_pricing_snapshot: { adult_rate: 150, child_rate: 120 } },
    bill: { total_amount: 620, paid_amount: 0, status: 'unpaid' },
  }, fetcher: async (_url, options) => { posted = JSON.parse(options.body); return Response.json({ success: true, totalAmount: 770 }); } });
  try {
    assert.equal(h.c.querySelector('[aria-label="Adults"]').value, '2');
    assert.equal(h.c.querySelector('[aria-label="Children"]').value, '1');
    await input(h.c.querySelector('[aria-label="Adults"]'), 3);
    assert.match(h.c.querySelector('[aria-label="Updated bill preview"]').textContent, /770\.00/);
    await click(button(h.c, 'Save Reservation Changes'));
    await click(button(document.body, 'Confirm changes'));
    assert.equal(posted.adultCount, 3); assert.equal(posted.childCount, 1); assert.equal(posted.expectedTotal, 770);
  } finally { await h.close(); }
});

test("public guests can change adult and child counts while keeping the same total headcount", async () => {
  let posted;
  const h = await mount({ loaded: { ...detail, packageRates: null,
    reservation: { ...detail.reservation, commercial_type: "public_swimming", package_rate_version: null,
      adult_count: 2, child_count: 1, public_admission_amount: 420, public_pricing_snapshot: { adult_rate: 150, child_rate: 120 } },
    bill: { total_amount: 620, paid_amount: 0, status: "unpaid" },
  }, fetcher: async (_url, options) => { posted = JSON.parse(options.body); return Response.json({ success: true, totalAmount: 590 }); } });
  try {
    await input(h.c.querySelector('[aria-label="Adults"]'), 1);
    await input(h.c.querySelector('[aria-label="Children"]'), 2);
    assert.match(h.c.querySelector('[aria-label="Updated bill preview"]').textContent, /590\.00/);
    await click(button(h.c, "Save Reservation Changes"));
    await click(button(document.body, "Confirm changes"));
    assert.equal(posted.adultCount, 1); assert.equal(posted.childCount, 2); assert.equal(posted.expectedTotal, 590);
  } finally { await h.close(); }
});

test("partial-payment edits preview headcount charges and allow reducing/removing every service before saving", async () => {
  let posted; const h = await mount({ fetcher: async (_url, options) => { posted = JSON.parse(options.body); return Response.json({ success: true, totalAmount: 8150 }); } });
  try {
    assert.equal(button(h.c, "Save Reservation Changes").disabled, true);
    await input(h.c.querySelector('[aria-label="Number of guests"]'), 20);
    await input(h.c.querySelector('[aria-label="Quantity for Table"]'), 1);
    assert.match(h.c.querySelector('[aria-label="Updated bill preview"]').textContent, /8,250/);
    await click(h.c.querySelector('[aria-label="Remove Table"]')); assert.match(h.c.textContent, /Services are optional/);
    assert.match(h.c.querySelector('[aria-label="Updated bill preview"]').textContent, /8,150/);
    await click(button(h.c, "Save Reservation Changes"));
    assert.equal(posted,undefined,"No write before confirmation");
    await click(button(document.body,"Confirm changes"));
    assert.deepEqual(posted, { adultCount: 20, childCount: 0, services: [], version: detail.version, expectedTotal: 8150 });
    assert.deepEqual(h.busy, [true, false]); assert.equal(h.saved[0].totalAmount, 8150);
    assert.equal(h.c.querySelector('input[type="date"]'), null); assert.equal(h.c.textContent.includes("Change package"), false);
  } finally { await h.close(); }
});

test("full-payment and during-stay restrictions retain additions and expose actionable reduction errors", async () => {
  const h = await mount({ loaded: { ...detail, bill: { ...detail.bill, paid_amount: 8600 }, canReduceServices: false } });
  try {
    assert.equal(h.c.querySelector('[aria-label="Remove Table"]').disabled, true);
    assert.equal(h.c.querySelector('[aria-label="Quantity for Table"]').min, "2");
    await input(h.c.querySelector('[aria-label="Number of guests"]'), 31); assert.match(h.c.querySelector('[role="alert"]').textContent, /no more than 30/);
    assert.equal(button(h.c, "Save Reservation Changes").disabled, true);
    await input(h.c.querySelector('[aria-label="Number of guests"]'), 21); assert.equal(button(h.c, "Save Reservation Changes").disabled, false);
    assert.match(h.c.textContent, /Excess paid/);
    await input(h.c.querySelector('[aria-label="New service"]'), extra); await click(button(h.c, "Add Service"));
    assert.equal(h.c.querySelector('[aria-label="Remove Karaoke"]').disabled, false);
  } finally { await h.close(); }
  const stay = await mount({ loaded: { ...detail, canChangeGuests: false, canReduceServices: false } });
  try { assert.equal(stay.c.querySelector('[aria-label="Number of guests"]').disabled, true); assert.equal(stay.c.querySelector('[aria-label="Remove Table"]').disabled, true); }
  finally { await stay.close(); }
});

test("stale billing blocks retries until reload and repeated clicks submit just one request", async () => {
  let finish, posts = 0; const h = await mount({ fetcher: async () => { posts++; return new Promise(resolve => { finish = () => resolve(Response.json({ message: "Bill changed. Reload." }, { status: 409 })); }); } });
  try {
    await click(h.c.querySelector('[aria-label="Remove Table"]')); const save = button(h.c, "Save Reservation Changes");
    await act(async () => { save.click(); save.click(); }); assert.equal(posts, 0);
    await act(async()=>{ const confirm=button(document.body,"Confirm changes");confirm.click();confirm.click(); }); assert.equal(posts,1);
    await act(async () => finish()); assert.match(h.c.querySelector('[role="alert"]').textContent, /Bill changed/);
    assert.equal(button(h.c, "Save Reservation Changes").disabled, true); await click(button(h.c, "Reload reservation and bill"));
    assert.equal(h.c.querySelector('[aria-label="Quantity for Table"]').value, "2"); assert.equal(h.c.querySelector('[role="alert"]'), null);
  } finally { await h.close(); }
});

test("private swimming includes cottages and preserves historical unit records when confirming service changes",async()=>{
 const unit="66666666-6666-4666-8666-666666666666";let posted;
 const loaded={...detail,units:[{unit_id:unit,quantity:1}],catalogUnits:[{unit_id:unit,name:"Cottage",is_active:true,archived_at:null},{unit_id:extra,name:"Family accommodation",is_active:true,archived_at:null}],canChangeAccommodation:true};
 const h=await mount({loaded,fetcher:async(_url,options)=>{posted=JSON.parse(options.body);return Response.json({success:true});}});
 try{
  assert.equal(h.c.querySelector('[aria-label="Accommodation type"]'),null);assert.match(h.c.textContent,/All cottages are included/);
  await input(h.c.querySelector('[aria-label="Quantity for Table"]'),1);await click(button(h.c,"Save Reservation Changes"));
  assert.equal(posted,undefined);await click(button(document.body,"Cancel"));assert.equal(posted,undefined);
  await click(button(h.c,"Save Reservation Changes"));await click(button(document.body,"Confirm changes"));assert.equal(posted.unitId,unit);assert.equal(posted.expectedTotal,8500);
 }finally{await h.close();}
 const locked=await mount({loaded:{...loaded,canChangeAccommodation:false}});
 try{assert.equal(locked.c.querySelector('[aria-label="Accommodation type"]'),null);}finally{await locked.close();}
});


test('private guests can edit bookings with paid room add-ons without lowering admissions below room guests',async()=>{
 let posted;
 const loaded={...detail,reservation:{...detail.reservation,commercial_type:"private_swimming",swimming_room_choices:[{classificationId:service,quantity:1,pricingVersion:1,occupants:3,durationHours:3}]},
  bill:{...detail.bill,total_amount:8900}};
 const h=await mount({loaded,fetcher:async(_url,options)=>{posted=JSON.parse(options.body);return Response.json({success:true,totalAmount:8650});}});
 try{
  assert.match(h.c.textContent,/additional room stays and charges are retained/);
  await input(h.c.querySelector('[aria-label="Number of guests"]'),2);
  assert.equal(button(h.c,"Save Reservation Changes").disabled,true);assert.match(h.c.textContent,/guests assigned to additional rooms/);
  await input(h.c.querySelector('[aria-label="Number of guests"]'),20);
  assert.match(h.c.querySelector('[aria-label="Updated bill preview"]').textContent,/8,650/);
  await click(button(h.c,"Save Reservation Changes"));await click(button(document.body,"Confirm changes"));
  assert.equal(posted.adultCount,20);assert.equal(posted.expectedTotal,8650);
 }finally{await h.close();}
});


for(const commercial_type of ["private_swimming","public_swimming"])test(commercial_type+" guests edit individual room type, hours and occupants, add rooms and remove them before confirmation",async()=>{
 const assignmentId="aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
 const original={assignmentId,classificationId:standardId,quantity:1,pricingVersion:1,occupants:2,durationHours:3,unitPrice:250,accommodation:250,additionalGuestCharge:0};
 const publicBooking=commercial_type==="public_swimming";
 const loaded={...detail,canChangeRooms:true,additionalRooms:[original],reservation:{...detail.reservation,commercial_type,adult_count:8,child_count:0,swimming_room_choices:[original],public_pricing_snapshot:{adult_rate:150,child_rate:120},public_admission_amount:1200},
  bill:{total_amount:publicBooking?1650:7950,paid_amount:600,status:"partial"},packageRates:publicBooking?null:legacyRates};
 let posted;
 const h=await mount({loaded,fetcher:async(_url,options)=>{posted=JSON.parse(options.body);return Response.json({success:true,totalAmount:posted.expectedTotal});}});
 try{
  assert.equal(h.c.querySelector('[aria-label="Additional room 1 duration"]').value,"3");
  await input(h.c.querySelector('[aria-label="Additional room 1 type"]'),familyId);
  await input(h.c.querySelector('[aria-label="Additional room 1 duration"]'),5);
  await input(h.c.querySelector('[aria-label="Additional room 1 guests"]'),6);
  await click(button(h.c,"Add room"));
  assert.equal(h.c.querySelector('[aria-label="Additional room 2 duration"]').value,"3");
  await click(h.c.querySelector('[aria-label="Remove additional room 2"]'));
  assert.equal(h.c.querySelector('[aria-label="Additional room 2 duration"]'),null);
  assert.match(h.c.querySelector('[aria-label="Updated bill preview"]').textContent,publicBooking?/2,300/:/8,600/);
  await click(button(h.c,"Save Reservation Changes"));assert.equal(posted,undefined);
  await click(button(document.body,"Confirm changes"));
  assert.deepEqual(posted.swimmingRooms,[{assignmentId,classificationId:familyId,quantity:1,pricingVersion:1,occupants:6,durationHours:5}]);
  assert.equal(posted.expectedTotal,publicBooking?2300:8600);
 }finally{await h.close();}
});

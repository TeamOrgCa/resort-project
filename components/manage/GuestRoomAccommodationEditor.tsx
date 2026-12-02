"use client";
import { useRef, useState } from "react";
import ConfirmationDialog from "@/components/ui/ConfirmationDialog";
import GuestCountInput from "@/components/ui/GuestCountInput";
import { availableRoomCount } from "@/lib/booking/customer-rooms";
import { guestRoomEditPreview, type GuestRoomEditDetail, type GuestRoomEditInput } from "@/lib/booking/guest-room-edit";
import type { GuestEditResult } from "@/lib/booking/guest-edit";
import { serviceQuantityLimit } from "@/lib/booking/service-quantity";
import { serviceBilling } from "@/lib/booking/service-billing";

const money = (value: number) => new Intl.NumberFormat("en-PH", { style: "currency", currency: "PHP" }).format(value);
const inputClass = "mt-1 min-h-11 w-full min-w-0 rounded-lg border border-neutral/20 bg-white px-3 py-2 text-[16px] text-neutral disabled:bg-neutral/5";
export default function GuestRoomAccommodationEditor({ initialDetail, reservationId, onSaved, onBusyChange }: {
  initialDetail: GuestRoomEditDetail; reservationId: string; onSaved: (result: GuestEditResult) => void; onBusyChange: (busy: boolean) => void;
}) {
  const [detail, setDetail] = useState(initialDetail);
  const [rooms, setRooms] = useState<GuestRoomEditInput["rooms"]>(initialDetail.rooms);
  const [services, setServices] = useState(initialDetail.services.map(s => ({ serviceId: s.service_id, quantity: s.quantity })));
  const [busy, setBusy] = useState(false), [stale, setStale] = useState(false), [confirming, setConfirming] = useState(false), [error, setError] = useState("");
  const saving = useRef(false);
  const endpoint = `/api/reservations/rooms/edit?reservationId=${encodeURIComponent(reservationId)}`;
  let preview: ReturnType<typeof guestRoomEditPreview> | null = null, previewError = "";
  if (!detail.lockedReason) try { preview = guestRoomEditPreview(detail, rooms, services); } catch (e) { previewError = e instanceof Error ? e.message : "Review your rooms and services."; }
  const unchanged = rooms.length === detail.rooms.length && rooms.every(room => detail.rooms.some(old => old.assignmentId === room.assignmentId && old.classificationId === room.classificationId && old.occupants === room.occupants))
    && services.length === detail.services.length && services.every(service => detail.services.some(old => old.service_id === service.serviceId && old.quantity === service.quantity));
  const nextClass = detail.catalog.classifications.find(c => rooms.filter(room => room.classificationId === c.classification_id).length < availableRoomCount(detail.catalog, c.classification_id, detail.reservation.start_datetime, detail.reservation.end_datetime));
  async function reload() {
    if (saving.current) return;
    setBusy(true); onBusyChange(true); setError("");
    try {
      const response = await fetch(endpoint, { cache: "no-store" }), data = await response.json();
      if (!response.ok || !data.roomAccommodation) throw new Error(data.message ?? "Unable to reload room booking.");
      setDetail(data); setRooms(data.rooms); setServices(data.services.map((s: { service_id: string; quantity: number }) => ({ serviceId: s.service_id, quantity: s.quantity }))); setStale(false);
    } catch (e) { setError(e instanceof Error ? e.message : "Unable to reload room booking."); }
    finally { setBusy(false); onBusyChange(false); }
  }
  async function save() {
    if (!preview || saving.current || busy || stale || unchanged || detail.lockedReason) return;
    saving.current = true; setBusy(true); onBusyChange(true); setError("");
    try {
      const response = await fetch(endpoint, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ rooms, services, version: detail.version, expectedTotal: preview.total }) });
      const data = await response.json();
      if (!response.ok || !data.success) { if (response.status === 409) setStale(true); throw new Error(data.message ?? "Unable to save room changes."); }
      onSaved(data);
    } catch (e) { setError(e instanceof Error ? e.message : "Unable to save room changes."); }
    finally { saving.current = false; setBusy(false); onBusyChange(false); setConfirming(false); }
  }
  return <form className="min-w-0 space-y-5" onSubmit={event => { event.preventDefault(); if (preview && !unchanged && !stale && !busy && !detail.lockedReason) setConfirming(true); }}>
    <div><h3 className="text-lg font-semibold">Edit room accommodation</h3><p className="mt-1 text-sm text-neutral/70">Change room types, add or remove rooms, update occupants and manage services before check-in. Your booked check-in and check-out times stay fixed.</p><p className="mt-2 text-sm text-neutral/70">Unchanged rooms keep their saved charges. Occupant changes keep the saved accommodation, extension and extra guest rates. New room types use current prices.</p></div>
    <p className="rounded-xl bg-base p-3 text-sm">{new Date(detail.reservation.start_datetime).toLocaleString("en-PH", { timeZone: "Asia/Manila" })} – {new Date(detail.reservation.end_datetime).toLocaleString("en-PH", { timeZone: "Asia/Manila" })} (Philippine time)</p>
    {detail.lockedReason && <p role="alert" className="rounded-xl bg-amber-50 p-4 text-sm text-amber-900">{detail.lockedReason}</p>}
    <fieldset disabled={busy || stale || Boolean(detail.lockedReason)} className="min-w-0 space-y-4"><legend className="font-semibold">Your rooms</legend>
      {rooms.map((room, index) => { const c = detail.catalog.classifications.find(c => c.classification_id === room.classificationId); return <div key={index} className="rounded-xl border border-neutral/15 p-4"><h4 className="font-semibold">Room {index + 1}</h4><div className="mt-3 grid gap-3 sm:grid-cols-2">
        <label className="text-sm font-medium">Room type<select aria-label={`Room ${index + 1} type`} className={inputClass} value={room.classificationId} onChange={event => {
          const c = detail.catalog.classifications.find(c => c.classification_id === event.target.value);
          if (c) setRooms(rows => rows.map((row, i) => i === index ? { ...row, classificationId: c.classification_id, pricingVersion: c.pricing_version, occupants: Math.min(row.occupants, c.maximum_capacity) } : row));
        }}>{detail.catalog.classifications.map(c => <option key={c.classification_id} value={c.classification_id}>{c.name} ({availableRoomCount(detail.catalog, c.classification_id, detail.reservation.start_datetime, detail.reservation.end_datetime)} available)</option>)}</select></label>
        <label className="text-sm font-medium">Guests in this room<GuestCountInput aria-label={`Room ${index + 1} guests`} className={inputClass} required min={1} max={Math.min(c?.maximum_capacity ?? 1, 30 - rooms.reduce((sum, other, i) => sum + (i === index ? 0 : other.occupants), 0))} step={1} value={room.occupants} onValueChange={occupants => setRooms(rows => rows.map((row, i) => i === index ? { ...row, occupants } : row))} /></label>
      </div><p className="mt-3 text-sm text-neutral/65">{c?.included_capacity} guests included · Maximum {c?.maximum_capacity} guests</p><button type="button" disabled={rooms.length === 1} className="mt-3 min-h-11 text-sm font-semibold text-red-700 disabled:opacity-40" onClick={() => setRooms(rows => rows.filter((_, i) => i !== index))}>Remove room {index + 1}</button></div>; })}
      <button type="button" disabled={!nextClass || rooms.length >= 20 || rooms.reduce((sum, room) => sum + room.occupants, 0) >= 30} className="min-h-11 rounded-full border border-primary px-4 py-2 font-semibold text-primary disabled:opacity-40" onClick={() => { if (nextClass) setRooms(rows => [...rows, { classificationId: nextClass.classification_id, pricingVersion: nextClass.pricing_version, occupants: 1 }]); }}>+ Add room</button>
      <p className="text-sm">Total guests: <strong>{rooms.reduce((sum, room) => sum + room.occupants, 0)}</strong> · Up to 30 guests per booking</p>
      <section className="space-y-3"><h4 className="font-semibold">Services</h4><p className="text-sm text-neutral/65">{detail.canReduceServices ? "Add, change or remove optional services." : "You can add services or increase quantities. Reductions after full payment require resort staff."}</p>
        {detail.catalogServices.filter(service => service.is_active || services.some(s => s.serviceId === service.service_id)).map(service => {
          const selected = services.find(s => s.serviceId === service.service_id), old = detail.services.find(s => s.service_id === service.service_id);
          const billing = serviceBilling(old?.billing_type ?? service.billing_type, serviceQuantityLimit(service.max_quantity, old?.quantity));
          return <div key={service.service_id} className="flex flex-wrap items-center gap-3 rounded-xl bg-base p-3"><label className="flex min-h-11 flex-1 items-center gap-2 text-sm"><input type="checkbox" checked={Boolean(selected)} disabled={Boolean(old) && !detail.canReduceServices} onChange={event => setServices(rows => event.target.checked ? [...rows, { serviceId: service.service_id, quantity: 1 }] : rows.filter(s => s.serviceId !== service.service_id))} /><span>{service.name} · {money(Number(old?.price_at_time ?? service.price))} {billing.rateLabel}</span></label>{selected && billing.hasQuantity && <label className="w-28 text-sm">{billing.inputLabel}<input aria-label={`${billing.inputLabel} for ${service.name}`} required type="number" min={!detail.canReduceServices && old ? old.quantity : 1} max={serviceQuantityLimit(service.max_quantity, old?.quantity)} step={1} className={inputClass} value={selected.quantity} onChange={event => setServices(rows => rows.map(s => s.serviceId === service.service_id ? { ...s, quantity: Number(event.target.value) } : s))} /></label>}</div>;
        })}
        {!detail.catalogServices.length && <p className="text-sm text-neutral/65">No additional services are available.</p>}
      </section>
    </fieldset>
    {previewError && <p role="alert" className="rounded-xl bg-red-50 p-4 text-sm text-red-700">{previewError}</p>}
    {preview && <section aria-label="Updated bill preview" className="rounded-xl bg-primary/5 p-4"><h4 className="font-semibold">Updated bill preview</h4><dl className="mt-3 grid grid-cols-[1fr_auto] gap-3 text-sm">{[["New total", preview.total], ["PWD / senior or promo discount", preview.discountAmount], ["Already paid", preview.paid], ["Remaining balance", preview.balance], ["Overpaid amount", preview.overpaid]].map(([label, amount]) => <div key={label} className="contents"><dt>{label}</dt><dd className="font-semibold">{money(Number(amount))}</dd></div>)}</dl></section>}
    {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
    <div className="flex flex-wrap gap-3"><button type="button" disabled={busy} className="min-h-11 rounded-full border px-4 py-2" onClick={() => void reload()}>Reload room booking</button><button type="submit" disabled={busy || stale || unchanged || !preview || Boolean(detail.lockedReason)} className="min-h-11 rounded-full bg-primary px-5 py-2 font-semibold text-white disabled:opacity-40">Save Room Changes</button></div>
    <ConfirmationDialog isOpen={confirming} title="Save room changes?" message={`Your updated total is ${money(preview?.total ?? 0)}. Room availability and prices will be checked again before saving.`} confirmText="Confirm changes" isConfirming={busy} onConfirm={() => void save()} onCancel={() => setConfirming(false)} />
  </form>;
}

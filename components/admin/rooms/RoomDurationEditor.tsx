"use client";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { parseRoomDurations, ROOM_DURATION_CHOICES } from "@/lib/booking/room-durations";

export default function RoomDurationEditor() {
  const [hours, setHours] = useState<number[]>([]), [saved, setSaved] = useState<number[]>([]), [version, setVersion] = useState<number | null>(null);
  const [busy, setBusy] = useState(false), [loading, setLoading] = useState(true), [stale, setStale] = useState(false), [error, setError] = useState(""), [success, setSuccess] = useState("");
  const load = useCallback(async (signal?: AbortSignal) => {
    setLoading(true); setError(""); setSuccess("");
    try {
      const response = await fetch("/api/admin/rooms/durations", { cache: "no-store", signal });
      const data = await response.json(), durations = parseRoomDurations(data.durations);
      if (!response.ok || !durations || !Number.isSafeInteger(data.version) || data.version < 1) throw new Error(data.message ?? "Unable to load room durations.");
      if (!signal?.aborted) { setHours(durations); setSaved(durations); setVersion(data.version); setStale(false); }
    } catch (e) { if (!signal?.aborted) { setError(e instanceof Error ? e.message : "Unable to load room durations."); setVersion(null); } }
    finally { if (!signal?.aborted) setLoading(false); }
  }, []);
  useEffect(() => { const controller = new AbortController(); void load(controller.signal); return () => controller.abort(); }, [load]);
  const changed = hours.join(",") !== saved.join(",");
  async function save(event: FormEvent) {
    event.preventDefault();
    if (busy || loading || stale || version === null || !changed || !hours.length) return;
    setBusy(true); setError(""); setSuccess("");
    try {
      const response = await fetch("/api/admin/rooms/durations", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ durations: hours, expectedVersion: version }) });
      const data = await response.json(), durations = parseRoomDurations(data.durations);
      if (!response.ok) { if (response.status === 409) setStale(true); throw new Error(data.message ?? "Unable to save room durations."); }
      if (!durations || !Number.isSafeInteger(data.version)) throw new Error("Reload room durations to verify the saved settings.");
      setHours(durations); setSaved(durations); setVersion(data.version); setSuccess(data.message ?? "Room durations saved.");
    } catch (e) { setError(e instanceof Error ? e.message : "Unable to save room durations."); }
    finally { setBusy(false); }
  }
  return <form onSubmit={save} className="rounded-2xl border border-neutral/10 bg-white p-5">
    <div className="flex flex-wrap items-center justify-between gap-3"><h2 className="font-semibold">Guest room stay durations</h2><button type="button" disabled={loading || busy} onClick={() => void load()} className="admin-button-secondary">Reload durations</button></div>
    <p className="mt-2 text-sm text-neutral/65">Choose the durations offered for room accommodation only. These choices apply to all room types. Existing bookings keep their stays and prices.</p>
    <p className="mt-2 text-sm text-neutral/65">Prices use the preceding 3-, 8-, or 12-hour base rate plus the configured hourly extension rate. For example, 5 hours uses the 3-hour rate plus 2 extension hours. Swimming room add-ons remain limited by their swimming session.</p>
    {loading ? <p role="status" className="mt-4 text-sm">Loading room durations…</p> : <fieldset disabled={busy || version === null || stale} className="mt-4"><legend className="text-sm font-medium">Available durations (whole hours, minimum 3)</legend><div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-6">{ROOM_DURATION_CHOICES.map(hour => <label key={hour} className="flex cursor-pointer items-center gap-2 rounded-lg border border-neutral/15 p-3 text-sm"><input type="checkbox" checked={hours.includes(hour)} onChange={event => { setSuccess(""); setHours(current => (event.target.checked ? [...current, hour] : current.filter(h => h !== hour)).sort((a, b) => a - b)); }} />{hour} hours</label>)}</div></fieldset>}
    {!loading && version !== null && !hours.length && <p className="mt-3 text-sm text-red-700">Keep at least one duration available.</p>}
    {error && <p role="alert" className="mt-3 text-sm text-red-700">{error}{stale && " Reload durations before saving again."}</p>}
    {success && <p role="status" className="mt-3 text-sm text-green-800">{success}</p>}
    <button type="submit" className="admin-button-primary mt-4" disabled={loading || busy || stale || version === null || !changed || !hours.length}>{busy ? "Saving…" : "Save room durations"}</button>
  </form>;
}

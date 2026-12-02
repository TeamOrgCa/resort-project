"use client";

import { commercialTypeLabel } from "@/lib/booking/commercial-types";
import { useEffect, useMemo, useRef, useState } from "react";
import AdminSectionHeader from "@/components/admin/AdminSectionHeader";
import AdminTabs from "@/components/admin/AdminTabs";
import OcularVisitReview from "@/components/admin/OcularVisitReview";
import AdminTablePreview from "@/components/admin/AdminTablePreview";
import type { AdminTableColumn, AdminTableRow } from "@/components/admin/types";
import { createClient } from "@/lib/supabase/client";
import { hasPermission } from "@/lib/auth/role-access";
import type { StaffRole } from "@/lib/auth/staff-auth";
import { useModuleTab } from "@/lib/admin/use-module-tab";
import { fetchAllPages, fetchByIds } from "@/lib/server/fetch-all-pages";
import RecordDialog from "@/components/manage/RecordDialog";
import ReservationRecordDetails from "@/components/admin/ReservationRecordDetails";

const tabs = ["Reservation Records", "Reschedule History", "Ocular Visit Records"] as const;
const reservationColumns: AdminTableColumn[] = [
  { key: "reference", label: "Reference" }, { key: "reservationType", label: "Reservation type" }, { key: "guest", label: "Guest" },
  { key: "checkIn", label: "Check-in" }, { key: "checkOut", label: "Check-out" },
  { key: "guests", label: "Guests" }, { key: "status", label: "Status" },
];
const rescheduleColumns: AdminTableColumn[] = [
  { key: "reference", label: "Reservation Ref" }, { key: "guest", label: "Guest" },
  { key: "oldDates", label: "Original Schedule" }, { key: "newDates", label: "New Schedule" },
  { key: "additionalCharge", label: "Additional Charge" }, { key: "reason", label: "Reason" },
  { key: "status", label: "Status" }, { key: "recordedAt", label: "Recorded" },
];
const ocularColumns: AdminTableColumn[] = [
  { key: "reference", label: "Reference" }, { key: "guest", label: "Guest" },
  { key: "scheduledDate", label: "Scheduled Date" }, { key: "timeSlot", label: "Time" }, { key: "status", label: "Status" },
  { key: "reason", label: "Review / cancellation reason" },
  { key: "createdAt", label: "Created" },
];

const dateTime = (value: string | null) => value ? new Date(value).toLocaleString("en-PH", { timeZone: "Asia/Manila", dateStyle: "medium", timeStyle: "short" }) : "-";
const dateOnly = (value: string | null) => value ? new Date(value).toLocaleDateString("en-PH", { timeZone: "Asia/Manila", dateStyle: "medium" }) : "-";
const titleCase = (value: string) => value.replace(/_/g, " ").replace(/\b\w/g, (letter) => letter.toUpperCase());
const rescheduleStatus = (status: string) => status === "approved" ? "Applied" : status === "pending" ? "Legacy pending" : status === "rejected" ? "Previously rejected" : titleCase(status);

type Guest = { id: string; first_name: string; last_name: string };
type WalkInGuest = Omit<Guest, "id"> & { walk_in_guest_id: string };
type RecordReview = { action: "Approve" | "Reject"; row: AdminTableRow };

export default function AdminRecordsPage() {
  const [activeTab, setActiveTab] = useModuleTab<(typeof tabs)[number]>("Reservation Records", {
    reschedules: "Reschedule History", ocular: "Ocular Visit Records", reservations: "Reservation Records",
  });
  const [reservations, setReservations] = useState<AdminTableRow[]>([]);
  const [reschedules, setReschedules] = useState<AdminTableRow[]>([]);
  const [ocularVisits, setOcularVisits] = useState<AdminTableRow[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const [canResolveLegacyReschedules, setCanResolveLegacyReschedules] = useState(false);
  const [canApproveOcular, setCanApproveOcular] = useState(false);
  const [canCancelOcular, setCanCancelOcular] = useState(false);
  const [canArchive, setCanArchive] = useState(false);
  const [archiveFilter, setArchiveFilter] = useState("Active");
  const [archiveSelection, setArchiveSelection] = useState<{ type: string; row: AdminTableRow } | null>(null);
  const [archiveReason, setArchiveReason] = useState("");
  const [archiveError, setArchiveError] = useState<string | null>(null);
  const archiving = useRef(false);
  const [selectedReservation, setSelectedReservation] = useState<AdminTableRow | null>(null);
  const [rescheduleDetail, setRescheduleDetail] = useState<AdminTableRow | null>(null);
  const [selectedReview, setSelectedReview] = useState<RecordReview | null>(null);
  const [reviewReason, setReviewReason] = useState("");
  const [reviewError, setReviewError] = useState<string | null>(null);
  const submittingReview = useRef(false);

  useEffect(() => {
    let mounted = true;
    const loadRecords = async () => {
      try {
        const supabase = createClient();
        const [{ data: reservationData, error: reservationError }, { data: rescheduleData, error: rescheduleError }, { data: ocularData, error: ocularError }, { data: slotData, error: slotError }, archiveData] = await Promise.all([
          fetchAllPages((from, to) => supabase.from("reservations").select("reservation_id, reference_number, commercial_type, guest_id, walk_in_guest_id, start_datetime, end_datetime, adult_count, child_count, status, created_at").order("created_at", { ascending: false }).order("reservation_id").range(from, to)).then(data => ({ data, error: null })),
          fetchAllPages((from, to) => supabase.from("reservation_reschedules").select("reschedule_id, reservation_id, requested_by, old_start, old_end, new_start, new_end, reschedule_fee, rate_adjustment, reason, status, created_at").order("created_at", { ascending: false }).order("reschedule_id").range(from, to)).then(data => ({ data, error: null })),
          fetchAllPages((from, to) => supabase.from("ocular_visits").select("visit_id, reference_number, guest_id, scheduled_date, time_slot_id, status, review_reason, cancellation_reason, created_at").order("created_at", { ascending: false }).order("visit_id").range(from, to)).then(data => ({ data, error: null })),
          supabase.from("ocular_time_slots").select("slot_id, start_time, end_time"),
          fetchAllPages<{ record_type: string; record_id: string; archived_at: string | null; reason: string; automatic: boolean }>((from, to) => supabase.from("admin_record_archives").select("record_type,record_id,archived_at,reason,automatic").order("record_type").order("record_id").range(from, to))
            .catch(() => { throw new Error("Unable to load record archives. Apply admin-record-archival-migration.sql, then retry."); }),
        ]);
        if (reservationError || rescheduleError || ocularError || slotError) throw reservationError ?? rescheduleError ?? ocularError ?? slotError;
        const reservationRows = (reservationData as Array<Record<string, string | number | null>> | null) ?? [];
        const guestIds = [...new Set([...reservationRows, ...((ocularData as Array<Record<string, string | number | null>> | null) ?? []), ...((rescheduleData as Array<Record<string, string | number | null>> | null) ?? []).map((row) => ({ guest_id: row.requested_by }))].map((row) => String(row.guest_id ?? "")).filter(Boolean))];
        const walkInIds = reservationRows.map(row => String(row.walk_in_guest_id ?? "")).filter(Boolean);
        const [guestData, walkInData] = await Promise.all([
          fetchByIds<Guest>(guestIds, (ids, from, to) => supabase.from("guests")
            .select("id, first_name, last_name").in("id", ids).order("id").range(from, to)),
          fetchByIds<WalkInGuest>(walkInIds, (ids, from, to) => supabase.from("walk_in_guests")
            .select("walk_in_guest_id, first_name, last_name").in("walk_in_guest_id", ids).order("walk_in_guest_id").range(from, to)),
        ]);
        if (!mounted) return;
        const guestMap = ((guestData as Guest[] | null) ?? []).reduce<Record<string, Guest>>((map, guest) => ({ ...map, [guest.id]: guest }), {});
        const walkInMap = Object.fromEntries(walkInData.map(guest => [guest.walk_in_guest_id, guest]));
        const reservationMap = Object.fromEntries(reservationRows.map(row => [String(row.reservation_id), row]));
        const reservationGuestName = (row: (typeof reservationRows)[number]) => {
          const profile = guestMap[String(row.guest_id ?? "")] ?? walkInMap[String(row.walk_in_guest_id ?? "")];
          return profile ? `${profile.first_name ?? ""} ${profile.last_name ?? ""}`.trim() || "Guest profile unavailable" : "Guest profile unavailable";
        };
        const guestName = (id: string | number | null) => guestMap[String(id ?? "")] ? `${guestMap[String(id)].first_name} ${guestMap[String(id)].last_name}` : "-";
        setReservations(reservationRows.map((row) => ({ id: String(row.reservation_id), reference: String(row.reference_number), reservationType: commercialTypeLabel(String(row.commercial_type ?? "")), guest: reservationGuestName(row), checkIn: dateTime(String(row.start_datetime)), checkOut: dateTime(String(row.end_datetime)), guests: String(Number(row.adult_count ?? 0) + Number(row.child_count ?? 0)), status: titleCase(String(row.status ?? "")) })));
        const reservationReference = reservationRows.reduce<Record<string, string>>((map, row) => ({ ...map, [String(row.reservation_id)]: String(row.reference_number) }), {});
        setReschedules((((rescheduleData as Array<Record<string, string | number | null>> | null) ?? []).map((row) => ({ id: String(row.reschedule_id), reference: reservationReference[String(row.reservation_id)] ?? "-", guest: reservationMap[String(row.reservation_id)] ? reservationGuestName(reservationMap[String(row.reservation_id)]) : guestName(row.requested_by), oldDates: `${dateTime(String(row.old_start))} - ${dateTime(String(row.old_end))}`, newDates: `${dateTime(String(row.new_start))} - ${dateTime(String(row.new_end))}`, additionalCharge: `₱${(Number(row.reschedule_fee ?? 0) + Number(row.rate_adjustment ?? 0)).toFixed(2)}`, reason: String(row.reason ?? "Not recorded"), status: rescheduleStatus(String(row.status ?? "")), recordedAt: dateTime(String(row.created_at)) }))));
        const slots = Object.fromEntries(((slotData as Array<{ slot_id: string; start_time: string; end_time: string }> | null) ?? []).map((slot) => [slot.slot_id, `${slot.start_time.slice(0, 5)}–${slot.end_time.slice(0, 5)}`]));
        setOcularVisits((((ocularData as Array<Record<string, string | number | null>> | null) ?? []).map((row) => ({ id: String(row.visit_id), reference: String(row.reference_number), guest: guestName(row.guest_id), scheduledDate: dateOnly(String(row.scheduled_date)), timeSlot: slots[String(row.time_slot_id)] ?? "-", status: titleCase(String(row.status ?? "")), reason: String(row.cancellation_reason ?? row.review_reason ?? "-"), createdAt: dateTime(String(row.created_at)) }))));
        const archiveMap = new Map(archiveData.map(row => [`${row.record_type}:${row.record_id}`, row]));
        const withArchive = (type: string) => (rows: AdminTableRow[]) => rows.map(row => {
          const archive = archiveMap.get(`${type}:${row.id}`);
          return { ...row, archivedAt: archive?.archived_at ?? "", archiveStatus: archive?.archived_at ? "Archived" : "Active",
            archivedOn: dateTime(archive?.archived_at ?? null), archiveReason: archive?.reason ?? "-", archiveSource: archive?.archived_at ? archive.automatic ? "Automatic" : "Administrator" : "-" };
        });
        setReservations(withArchive("reservation")); setReschedules(withArchive("reschedule")); setOcularVisits(withArchive("ocular"));
        const { data: { user } } = await supabase.auth.getUser();
        if (user) {
          const { data: staff } = await supabase.from("staff_users").select("role").eq("id", user.id).maybeSingle<{ role: StaffRole }>();
          if (staff) {
            setCanArchive(staff.role === "admin");
            const { data: grants } = staff.role === "admin" ? { data: null } : await supabase.from("role_permissions").select("permissions").eq("role", staff.role).maybeSingle();
            if (mounted) {
              setCanResolveLegacyReschedules(hasPermission(staff.role, grants?.permissions ?? [], "reschedule_approval"));
              setCanApproveOcular(hasPermission(staff.role, grants?.permissions ?? [], "ocular_approval"));
              setCanCancelOcular(["admin", "staff"].includes(staff.role) && hasPermission(staff.role, grants?.permissions ?? [], "ocular_approval"));
            }
          }
        }
      } catch (cause) {
        if (mounted) setError(cause instanceof Error && cause.message.startsWith("Unable to load record archives.") ? cause.message : "Failed to load records.");
      } finally {
        if (mounted) setIsLoading(false);
      }
    };
    void loadRecords();
    return () => { mounted = false; };
  }, [refreshKey]);

  const openReview = (action: RecordReview["action"], row: AdminTableRow) => {
    if (!canResolveLegacyReschedules || row.status !== "Legacy pending") return;
    setRescheduleDetail(null);
    setSelectedReview({ action, row });
    setReviewReason("");
    setReviewError(null);
  };
  const closeReview = () => { if (!submittingReview.current) setSelectedReview(null); };
  const needsReason = selectedReview?.action === "Reject";
  const validReason = !needsReason || (reviewReason.trim().length >= 1 && reviewReason.trim().length <= 2000);

  const review = async () => {
    if (!selectedReview || submittingReview.current || !validReason) return;
    const { action, row } = selectedReview;
    const rejectionReason = needsReason ? reviewReason.trim() : null;
    submittingReview.current = true;
    setBusyId(row.id);
    setReviewError(null);
    setError(null);
    setMessage(null);
    try {
      const url = `/api/admin/reschedule-requests/${action === "Approve" ? "approve" : "reject"}`;
      const response = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ rescheduleId: row.id, ...(rejectionReason ? { rejectionReason } : {}) }) });
      const result = await response.json() as { success?: boolean; message?: string };
      if (!response.ok || !result.success) throw new Error(result.message ?? "Unable to review request.");
      setMessage(result.message ?? "Review saved.");
      setSelectedReview(null);
      setRefreshKey((current) => current + 1);
    } catch (cause) {
      setReviewError(cause instanceof Error ? cause.message : "Unable to review request.");
    } finally {
      submittingReview.current = false;
      setBusyId(null);
    }
  };

  const [ocularDetail, setOcularDetail] = useState<AdminTableRow | null>(null);
  const tabRows = useMemo(() => activeTab === "Reservation Records" ? reservations : activeTab === "Reschedule History" ? reschedules : ocularVisits, [activeTab, ocularVisits, reservations, reschedules]);
  const activeRows = useMemo(() => archiveFilter === "All" ? tabRows : tabRows.filter(row => row.archiveStatus === archiveFilter), [tabRows, archiveFilter]);
  const saveArchive = async () => {
    if (!archiveSelection || archiving.current || archiveReason.trim().length < 3) return;
    archiving.current = true; setBusyId(archiveSelection.row.id); setArchiveError(null);
    try {
      const response = await fetch("/api/admin/records/archive", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({
        recordType: archiveSelection.type, recordId: archiveSelection.row.id, archive: !archiveSelection.row.archivedAt,
        expectedArchivedAt: archiveSelection.row.archivedAt || null, reason: archiveReason.trim(),
      }) });
      const result = await response.json();
      if (!response.ok || !result.success) throw new Error(result.message ?? "Unable to update archive status.");
      setMessage(result.message); setError(null); setArchiveSelection(null); setRefreshKey(value => value + 1);
    } catch (cause) { setArchiveError(cause instanceof Error ? cause.message : "Unable to update archive status."); }
    finally { archiving.current = false; setBusyId(null); }
  };

  return (
    <div>
      <AdminSectionHeader title="Records" subtitle="View reservation records, reschedule history, and ocular visits." />
      {error ? <p role="alert" className="mt-4 rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-800">{error}</p> : null}
      {message ? <p role="status" className="mt-4 rounded-xl border border-green-300 bg-green-50 px-3 py-2 text-sm text-neutral">{message}</p> : null}
      <section className="admin-panel mt-6">
        <AdminTabs tabs={tabs} value={activeTab} onChange={setActiveTab} label="Record sections" />
        <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
          <label className="text-sm font-medium text-neutral">Archive status<select aria-label="Archive status" className="admin-field mt-1 block" value={archiveFilter} onChange={event => setArchiveFilter(event.target.value)}>{["Active", "Archived", "All"].map(value => <option key={value}>{value}</option>)}</select></label>
          <p className="max-w-2xl text-sm text-neutral/70">Closed records older than 2 years are archived daily at 4 AM. Restored records remain active. Archives retain the original booking and payment history.</p>
        </div>
        {activeTab === "Reschedule History" && <p className="mb-4 text-sm text-neutral/70">Eligible guest reschedules apply automatically after availability and fee checks. Review the original/new schedules, charges and reason here. Older pending or rejected entries retain their historical status.</p>}
        <AdminTablePreview
          key={`${activeTab}:${archiveFilter}`}
          title={activeTab}
          isLoading={isLoading}
          columns={[...(activeTab === "Reservation Records" ? reservationColumns : activeTab === "Reschedule History" ? rescheduleColumns : ocularColumns), ...(archiveFilter === "Active" ? [] : [{ key: "archiveStatus", label: "Archive status" }, { key: "archivedOn", label: "Archived on" }, { key: "archiveSource", label: "Archived by" }, { key: "archiveReason", label: "Archive reason" }])]}
          rows={activeRows}
          pageSize={25}
          showResetFilters
          defaultSort={{ key: activeTab === "Reservation Records" ? "checkIn" : activeTab === "Reschedule History" ? "recordedAt" : "scheduledDate", direction: "desc" }}
          filters={[{ key: "status", label: "Status", options: activeTab === "Reschedule History" ? ["Applied", "Legacy pending", "Previously rejected"] : activeTab === "Ocular Visit Records" ? ["Pending", "Confirmed", "Completed", "Rejected", "Cancelled"] : ["Pending", "Confirmed", "Cancelled", "Completed", "No Show"] }]}
          rowActions={canArchive ? ["View", "Archive / restore"] : ["View"]}
          getRowActionLabel={(action, row) => action === "View" ? "View" : row.archivedAt ? "Restore" : "Archive"}
          onRowAction={(action, row) => { if (action === "Archive / restore") { setArchiveSelection({ type: activeTab === "Reservation Records" ? "reservation" : activeTab === "Reschedule History" ? "reschedule" : "ocular", row }); setArchiveReason(""); setArchiveError(null); return; } if (action !== "View") return; if (activeTab === "Ocular Visit Records") setOcularDetail(row); else if (activeTab === "Reschedule History") setRescheduleDetail(row); else setSelectedReservation(row); }}
          isRowActionDisabled={(action, row) => Boolean(busyId) || action !== "View" && !row.archivedAt && !["Completed", "Cancelled", "Expired", "Rejected", "No Show", "Applied", "Previously rejected"].includes(row.status)}
        />
      </section>
      {archiveSelection && <RecordDialog variant="admin" title={archiveSelection.row.archivedAt ? "Restore record" : "Archive record"} reference={archiveSelection.row.reference} busy={Boolean(busyId)} onClose={() => { if (!archiving.current) setArchiveSelection(null); }}>
        <form className="space-y-4" onSubmit={event => { event.preventDefault(); void saveArchive(); }}>
          <p className="text-sm text-neutral/70">{archiveSelection.row.archivedAt ? "Restore this record to the active Records list and exclude it from automatic archiving." : "Move this closed record to the archive. Its booking, financial records and reports remain available."}</p>
          <label className="block text-sm font-medium">Reason<textarea aria-label="Archive or restore reason" required minLength={3} maxLength={500} rows={3} className="admin-field mt-1 w-full" value={archiveReason} onChange={event => setArchiveReason(event.target.value)} /></label>
          {archiveError && <p role="alert" className="text-sm text-red-700">{archiveError}</p>}
          <div className="flex justify-end gap-3"><button type="button" className="admin-button-secondary" disabled={Boolean(busyId)} onClick={() => setArchiveSelection(null)}>Cancel</button><button type="submit" className="admin-button-primary" disabled={Boolean(busyId) || archiveReason.trim().length < 3}>{busyId ? "Saving..." : archiveSelection.row.archivedAt ? "Confirm restore" : "Confirm archive"}</button></div>
        </form>
      </RecordDialog>}
      {rescheduleDetail && <RecordDialog variant="admin" title="Reschedule history details" reference={rescheduleDetail.reference} busy={false} onClose={() => setRescheduleDetail(null)}>
        <dl className="grid gap-3 sm:grid-cols-2">{rescheduleColumns.map(column => <div key={column.key}><dt className="text-sm text-neutral/60">{column.label}</dt><dd className="break-words">{rescheduleDetail[column.key]}</dd></div>)}</dl>
        {rescheduleDetail.status === "Legacy pending" ? <div className="mt-5 space-y-3 rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm">
          <p>This older entry is still pending from the previous approval workflow. Its proposed dates have not been applied. New guest reschedules apply automatically.</p>
          {canResolveLegacyReschedules && <div className="flex flex-wrap gap-3"><button type="button" onClick={() => openReview("Approve", rescheduleDetail)} className="admin-button-primary">Approve legacy change</button><button type="button" onClick={() => openReview("Reject", rescheduleDetail)} className="admin-button-secondary">Reject legacy change</button></div>}
        </div> : <p className="mt-5 text-sm text-neutral/70">This is a historical record. Applied changes require no approval; any previously rejected change was not applied.</p>}
      </RecordDialog>}
      {ocularDetail && <RecordDialog variant="admin" title="Ocular visit details" reference={ocularDetail.reference} busy={Boolean(busyId)} onClose={() => { if (!busyId) setOcularDetail(null); }}>
        <dl className="mb-5 grid gap-3 sm:grid-cols-2">{ocularColumns.map(column => <div key={column.key}><dt className="text-sm text-neutral/60">{column.label}</dt><dd>{ocularDetail[column.key]}</dd></div>)}</dl>
        <OcularVisitReview visit={{ visit_id: ocularDetail.id, status: ocularDetail.status.toLowerCase(), cancellation_reason: ocularDetail.reason === "-" ? null : ocularDetail.reason }} canReview={canApproveOcular} canCancel={canCancelOcular} onBusyChange={busy => setBusyId(busy ? ocularDetail.id : null)} onRefresh={() => setRefreshKey(value => value + 1)} onReviewed={visit => { setOcularDetail(row => row ? { ...row, status: titleCase(visit.status), reason: visit.cancellation_reason ?? row.reason } : row); setRefreshKey(value => value + 1); }} />
      </RecordDialog>}
      {selectedReview && <RecordDialog variant="admin" title={`${selectedReview.action} legacy reschedule`} reference={selectedReview.row.reference} busy={Boolean(busyId)} onClose={closeReview}>
        <form className="space-y-5" onSubmit={event => { event.preventDefault(); void review(); }}>
          <dl className="grid gap-3 rounded-xl border border-neutral/10 bg-base p-4 text-sm sm:grid-cols-2">
            {[["Guest", selectedReview.row.guest], ["Original schedule", selectedReview.row.oldDates], ["Proposed schedule", selectedReview.row.newDates], ["Additional charge", selectedReview.row.additionalCharge]].map(([label, value]) => <div key={label}><dt className="text-neutral/60">{label}</dt><dd className="mt-1 font-medium text-neutral">{value}</dd></div>)}
          </dl>
          <p className="text-sm text-neutral/75">{selectedReview.action === "Approve" ? "Confirm this older pending schedule change after checking availability and charges." : "Reject this older pending change. The reason will be shared with the guest."}</p>
          {needsReason && <label className="block text-sm font-medium text-neutral">Rejection reason <span className="text-red-700">(required)</span>
            <textarea name="reviewReason" required minLength={1} maxLength={2000} rows={4} value={reviewReason} onChange={event => setReviewReason(event.target.value)} className="admin-field mt-2 w-full" placeholder="Explain why this older change should be rejected." />
          </label>}
          {reviewError && <p role="alert" className="rounded-xl border border-red-200 bg-red-50 p-3 text-sm text-red-800">{reviewError}</p>}
          <div className="flex flex-wrap justify-end gap-3">
            <button type="button" onClick={closeReview} disabled={Boolean(busyId)} className="admin-button-secondary">Cancel</button>
            <button type="submit" disabled={Boolean(busyId) || !validReason} className={selectedReview.action === "Approve" ? "admin-button-primary" : "admin-button-secondary border-red-200 text-red-700 hover:bg-red-50"}>{busyId ? "Saving..." : selectedReview.action === "Approve" ? "Confirm approval" : "Confirm rejection"}</button>
          </div>
        </form>
      </RecordDialog>}
      {selectedReservation && <RecordDialog variant="admin" title="Reservation record" reference={selectedReservation.reference} busy={false} onClose={() => setSelectedReservation(null)}>
        <ReservationRecordDetails key={selectedReservation.id} reservationId={selectedReservation.id} />
      </RecordDialog>}
    </div>
  );
}

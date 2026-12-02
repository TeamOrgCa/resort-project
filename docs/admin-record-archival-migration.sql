-- Apply after the reservation lifecycle, ocular review, room management and refund migrations.
-- Archives affect only the admin Records lists. Bookings, bills, receipts and reports are retained.
-- Requires Supabase pg_cron (also used by reservation-lifecycle-migration.sql).
create extension if not exists pg_cron;
begin;

create table if not exists public.admin_record_archives (
  record_type text not null check(record_type in ('reservation','reschedule','ocular')),
  record_id uuid not null,
  archived_at timestamptz,
  archived_by uuid references public.staff_users(id),
  reason text not null check(length(btrim(reason)) between 3 and 500),
  automatic boolean not null default false,
  auto_archive_exempt boolean not null default false,
  updated_at timestamptz not null default clock_timestamp(),
  primary key(record_type,record_id)
);
alter table public.admin_record_archives enable row level security;
revoke all on public.admin_record_archives from public,anon,authenticated;
grant select on public.admin_record_archives to authenticated;
grant all on public.admin_record_archives to service_role;

create or replace function public.can_read_record_archives()
returns boolean language sql stable security definer set search_path='' as $$
  select exists(select 1 from public.staff_users s where s.id=auth.uid() and s.is_active
    and s.active_session_id is not null and s.active_session_id::text=auth.jwt()->>'session_id'
    and (s.role='admin' or exists(select 1 from public.role_permissions rp where rp.role=s.role and 'records'=any(rp.permissions))));
$$;
revoke all on function public.can_read_record_archives() from public,anon;
grant execute on function public.can_read_record_archives() to authenticated;
drop policy if exists "Staff read record archives" on public.admin_record_archives;
create policy "Staff read record archives" on public.admin_record_archives for select to authenticated using(public.can_read_record_archives());

-- Only closed, past records without outstanding operational work may be archived.
-- A reschedule is historical only once its parent reservation is also closed.
create or replace function public.record_archive_candidates()
returns table(record_type text,record_id uuid,historical_at timestamptz)
language sql stable security definer set search_path='' as $$
  with closed as (
    select r.reservation_id,greatest(r.end_datetime,r.created_at,r.updated_at) historical_at
    from public.reservations r
    where r.status in ('completed','cancelled','expired','rejected','no_show') and r.end_datetime<now()
      and not exists(select 1 from public.payments p where p.reservation_id=r.reservation_id and p.status='pending')
      and not exists(select 1 from public.refund_requests f where f.reservation_id=r.reservation_id and f.status in ('pending','reviewed','approved','payout_submitted'))
      and not exists(select 1 from public.reservation_reschedules s where s.reservation_id=r.reservation_id and s.status='pending')
      and not exists(select 1 from public.room_assignments a where a.reservation_id=r.reservation_id and a.state in ('reserved','occupied'))
  )
  select 'reservation'::text,c.reservation_id,c.historical_at from closed c
  union all
  select 'reschedule',s.reschedule_id,greatest(c.historical_at,s.created_at,s.old_end,s.new_end,s.approved_at)
    from public.reservation_reschedules s join closed c using(reservation_id) where s.status in ('approved','rejected','cancelled')
  union all
  select 'ocular',v.visit_id,greatest((v.scheduled_date+1)::timestamp at time zone 'Asia/Manila',v.created_at,v.reviewed_at,v.cancelled_at)
    from public.ocular_visits v where v.status in ('completed','cancelled','rejected')
      and v.scheduled_date<(now() at time zone 'Asia/Manila')::date;
$$;
revoke all on function public.record_archive_candidates() from public,anon,authenticated;

-- Lock the original record without updating it or invoking booking/billing triggers.
create or replace function public.lock_archive_record(p_type text,p_id uuid)
returns void language plpgsql security definer set search_path='' as $$
begin
  perform pg_advisory_xact_lock(88321,hashtext(p_type||p_id::text));
  case p_type
    when 'reservation' then perform 1 from public.reservations where reservation_id=p_id for update;
    when 'reschedule' then perform 1 from public.reservation_reschedules where reschedule_id=p_id for update;
    when 'ocular' then perform 1 from public.ocular_visits where visit_id=p_id for update;
    else raise exception 'Choose a valid record type' using errcode='22023';
  end case;
  if not found then raise exception 'Record not found' using errcode='P0002'; end if;
end $$;
revoke all on function public.lock_archive_record(text,uuid) from public,anon,authenticated;

create or replace function public.set_admin_record_archived(p_type text,p_id uuid,p_archive boolean,p_reason text,p_expected_archived_at timestamptz default null)
returns jsonb language plpgsql security definer set search_path='' as $$
declare previous public.admin_record_archives%rowtype; saved public.admin_record_archives%rowtype;
begin
  if not public.can_read_record_archives() or not exists(select 1 from public.staff_users where id=auth.uid() and role='admin' and is_active) then
    raise exception 'Active administrator access required' using errcode='42501'; end if;
  if p_id is null or p_archive is null or p_reason is null or length(btrim(p_reason)) not between 3 and 500 then
    raise exception 'Enter a reason between 3 and 500 characters' using errcode='22023'; end if;
  perform public.lock_archive_record(p_type,p_id);
  select * into previous from public.admin_record_archives where record_type=p_type and record_id=p_id for update;
  if previous.archived_at is distinct from p_expected_archived_at or (previous.archived_at is not null)=p_archive then
    raise exception 'Archive status changed. Reload the records before trying again' using errcode='40001'; end if;
  if p_archive and not exists(select 1 from public.record_archive_candidates() c where c.record_type=p_type and c.record_id=p_id and c.historical_at<=now()) then
    raise exception 'Only closed, past records without unresolved payments, refunds, reschedules or room stays can be archived' using errcode='22023'; end if;
  insert into public.admin_record_archives(record_type,record_id,archived_at,archived_by,reason,automatic,auto_archive_exempt)
    values(p_type,p_id,case when p_archive then clock_timestamp() end,case when p_archive then auth.uid() end,btrim(p_reason),false,not p_archive)
    on conflict(record_type,record_id) do update set archived_at=excluded.archived_at,archived_by=excluded.archived_by,
      reason=excluded.reason,automatic=false,auto_archive_exempt=excluded.auto_archive_exempt,updated_at=clock_timestamp()
    returning * into saved;
  insert into public.audit_logs(user_id,auth_user_id,action,entity_type,entity_id,details)
    values(auth.uid(),auth.uid(),case when p_archive then 'Archived historical record' else 'Restored historical record' end,p_type,p_id,
      jsonb_build_object('reason',btrim(p_reason),'previous_archived_at',previous.archived_at,'archived_at',saved.archived_at));
  return to_jsonb(saved);
end $$;
revoke all on function public.set_admin_record_archived(text,uuid,boolean,text,timestamptz) from public,anon;
grant execute on function public.set_admin_record_archived(text,uuid,boolean,text,timestamptz) to authenticated;

create or replace function public.auto_archive_historical_records(p_limit integer default 1000)
returns integer language plpgsql security definer set search_path='' as $$
declare candidate record; saved public.admin_record_archives%rowtype; total integer:=0;
begin
  if p_limit is null or p_limit not between 1 and 10000 then raise exception 'Choose an archive batch size between 1 and 10000' using errcode='22023'; end if;
  -- One daily batch at a time, including retries or manual scheduler invocations.
  perform pg_advisory_xact_lock(88322,1);
  for candidate in select c.* from public.record_archive_candidates() c left join public.admin_record_archives a using(record_type,record_id)
    where c.historical_at<now()-interval '2 years' and a.archived_at is null and not coalesce(a.auto_archive_exempt,false)
    order by c.historical_at,c.record_type,c.record_id limit p_limit loop
    perform public.lock_archive_record(candidate.record_type,candidate.record_id);
    if not exists(select 1 from public.record_archive_candidates() c where c.record_type=candidate.record_type and c.record_id=candidate.record_id and c.historical_at<now()-interval '2 years') then continue; end if;
    insert into public.admin_record_archives(record_type,record_id,archived_at,reason,automatic)
      values(candidate.record_type,candidate.record_id,clock_timestamp(),'Automatically archived after 2 years',true)
      on conflict(record_type,record_id) do update set archived_at=excluded.archived_at,reason=excluded.reason,automatic=true,updated_at=clock_timestamp()
        where public.admin_record_archives.archived_at is null and not public.admin_record_archives.auto_archive_exempt
      returning * into saved;
    if found then
      insert into public.audit_logs(action,entity_type,entity_id,details) values('Automatically archived historical record',saved.record_type,saved.record_id,
        jsonb_build_object('reason',saved.reason,'archived_at',saved.archived_at,'retention_years',2));
      total:=total+1;
    end if;
  end loop;
  return total;
end $$;
revoke all on function public.auto_archive_historical_records(integer) from public,anon,authenticated;
grant execute on function public.auto_archive_historical_records(integer) to service_role;

-- Daily at 04:00 Asia/Manila (20:00 UTC), independent of website traffic.
select cron.schedule('archive-historical-admin-records','0 20 * * *','select public.auto_archive_historical_records(1000)');
notify pgrst,'reload schema';
commit;

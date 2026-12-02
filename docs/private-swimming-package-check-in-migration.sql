-- Apply AFTER swimming-guest-room-edit-migration.sql and swimming-staff-room-extension-migration.sql.
-- The two included rooms share the private package check-in. Paid extra rooms and
-- room-only stays retain their existing attendance, pricing and checkout behavior.
-- Existing attendance is not rewritten by installing this migration.
begin;
select pg_advisory_xact_lock(73124,1);

create or replace function public.check_in_private_included_rooms(p_reservation uuid,p_staff uuid)
returns void language plpgsql security definer set search_path='' as $$
declare r public.reservations%rowtype; a public.room_assignments%rowtype;
begin
  perform pg_advisory_xact_lock(73124,1);
  select * into r from public.reservations where reservation_id=p_reservation for update;
  if not found or r.room_pricing or r.commercial_type<>'private_swimming' or r.checked_in_at is null
    or r.checked_out_at is not null or r.status<>'confirmed' then return; end if;
  -- Older packages without explicit included-room assignments keep their history.
  if not exists(select 1 from public.room_assignments where reservation_id=p_reservation and pricing_snapshot->>'included'='true') then return; end if;
  if (select count(*) from public.room_assignments where reservation_id=p_reservation and pricing_snapshot->>'included'='true' and state in ('reserved','occupied'))<>2 then
    raise exception 'Both included Standard room assignments are required for private package check-in. Refresh rooms or contact the administrator' using errcode='40001'; end if;
  for a in select * from public.room_assignments where reservation_id=p_reservation and pricing_snapshot->>'included'='true' and state='reserved' order by room_id for update loop
    if not exists(select 1 from public.physical_rooms where room_id=a.room_id and is_active and status='vacant') or a.expected_checkout<=clock_timestamp() then
      raise exception 'Both included Standard rooms must be ready before private package check-in' using errcode='40001'; end if;
    perform public.room_assert_available(a.room_id,a.starts_at,a.expected_checkout,a.assignment_id);
    update public.room_assignments set state='occupied',checked_in_at=r.checked_in_at where assignment_id=a.assignment_id;
    update public.physical_rooms set status='occupied' where room_id=a.room_id;
    perform public.room_log(a.room_id,p_reservation,p_staff,'check_in','Included room checked in with private swimming package');
  end loop;
end $$;
revoke all on function public.check_in_private_included_rooms(uuid,uuid) from public,anon,authenticated,service_role;

create or replace function public.private_included_rooms_follow_checkin()
returns trigger language plpgsql security definer set search_path='' as $$
begin
  if new.checked_in_at is not null and new.checked_in_at is distinct from old.checked_in_at then
    perform public.check_in_private_included_rooms(new.reservation_id,new.checked_in_by);
  end if;
  return new;
end $$;
revoke all on function public.private_included_rooms_follow_checkin() from public,anon,authenticated,service_role;
-- Run after the existing synchronizer, including its single-room arrival path.
drop trigger if exists zz_private_included_rooms_checkin on public.reservations;
create trigger zz_private_included_rooms_checkin after update of checked_in_at on public.reservations
  for each row execute function public.private_included_rooms_follow_checkin();

create or replace function public.room_check_in_private_package(p_staff uuid,p_room uuid,p_input jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare a public.room_assignments%rowtype; result jsonb; previous_scope text;
begin
  if not public.room_staff_allowed(p_staff,'rooms') or not public.room_staff_allowed(p_staff,'room_operations') then
    raise exception 'Room operation permission required' using errcode='42501'; end if;
  perform pg_advisory_xact_lock(73124,1);
  select * into a from public.room_assignments where assignment_id=(p_input->>'assignment_id')::uuid and room_id=p_room and state in ('reserved','occupied') and pricing_snapshot->>'included'='true' for update;
  if not found then raise exception 'Included room assignment changed. Refresh the private package' using errcode='40001'; end if;
  previous_scope:=coalesce(current_setting('app.room_checkin_assignment',true),'');
  perform set_config('app.room_checkin_assignment',a.assignment_id::text,true);
  result:=public.check_in_reservation(a.reservation_id,p_staff);
  perform set_config('app.room_checkin_assignment',previous_scope,true);
  return jsonb_build_object('success',true,'room_id',p_room,'reservation_id',a.reservation_id,'private_package_check_in',true);
end $$;
revoke all on function public.room_check_in_private_package(uuid,uuid,jsonb) from public,anon,authenticated,service_role;

-- Retain the installed check-in and room-operation permission/lifecycle checks.
do $$ declare body text; needle text;
begin
  body:=pg_get_functiondef('public.check_in_reservation(uuid,uuid)'::regprocedure);
  if position('check_in_private_included_rooms' in body)=0 then
    needle:='if v_r.checked_in_at is not null then return';
    if position(needle in body)=0 then raise exception 'Apply the current stay-completion migration before private package check-in'; end if;
    body:=replace(body,needle,'if v_r.checked_in_at is not null then perform public.check_in_private_included_rooms(p_reservation,p_staff); return');
    execute body;
  end if;
  body:=pg_get_functiondef('public.room_operate(uuid,uuid,text,jsonb)'::regprocedure);
  if position('room_check_in_private_package' in body)=0 then
    execute regexp_replace(body,'\mbegin\M','begin'||chr(10)||
      '  if p_action=''check_in'' and exists(select 1 from public.room_assignments a join public.reservations r using(reservation_id)'||chr(10)||
      '    where a.assignment_id=(p_input->>''assignment_id'')::uuid and a.room_id=p_room and a.pricing_snapshot->>''included''=''true'''||chr(10)||
      '      and r.commercial_type=''private_swimming'' and not r.room_pricing) then'||chr(10)||
      '    return public.room_check_in_private_package(p_staff,p_room,p_input); end if;','i');
  end if;
end $$;
notify pgrst,'reload schema';
commit;

-- Apply AFTER room-online-time-slots-migration.sql, private-swimming-room-reserve-migration.sql
-- and swimming-room-eight-hour-rate-migration.sql. Run once in the Supabase SQL editor.
-- Admins choose global room-only guest durations (whole hours, 3 to 24).
-- New stays use the preceding 3/8/12-hour base plus configured hourly extensions.
-- Extensions and additional guest charges remain outside the discount basis.
-- Existing bookings, saved prices, idempotent retries and dedicated-room protections are preserved.
begin;
select pg_advisory_xact_lock(73124,1);

create table if not exists public.room_guest_durations(
  singleton boolean primary key default true check(singleton),
  hours integer[] not null default array[3,12] check(cardinality(hours) between 1 and 22 and 3<=all(hours) and 24>=all(hours) and array_position(hours,null) is null),
  version bigint not null default 1 check(version>0)
);
insert into public.room_guest_durations(singleton) values(true) on conflict do nothing;
alter table public.room_guest_durations enable row level security;
revoke all on public.room_guest_durations from public,anon,authenticated;
grant select on public.room_guest_durations to service_role;

create or replace function public.room_save_guest_durations(p_staff uuid,p_version bigint,p_hours jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare chosen integer[]; item jsonb; current_version bigint; result jsonb; c public.room_classifications%rowtype; h integer; base numeric;
begin
  if not public.room_staff_allowed(p_staff,'configuration') then raise exception 'Admin access required' using errcode='42501'; end if;
  perform pg_advisory_xact_lock(73124,1);
  select version into current_version from public.room_guest_durations where singleton for update;
  if p_version is distinct from current_version then raise exception 'Room durations changed. Reload durations before saving' using errcode='40001'; end if;
  if jsonb_typeof(p_hours) is distinct from 'array' then raise exception 'Select whole room hours from 3 to 24' using errcode='22023'; end if;
  if jsonb_array_length(p_hours) not between 1 and 22 then raise exception 'Select at least one room duration' using errcode='22023'; end if;
  for item in select value from jsonb_array_elements(p_hours) loop
    if jsonb_typeof(item) is distinct from 'number' then raise exception 'Select whole room hours from 3 to 24' using errcode='22023'; end if;
    if item::text::numeric<3 or item::text::numeric>24 or item::text::numeric<>trunc(item::text::numeric) then
      raise exception 'Select whole room hours from 3 to 24' using errcode='22023'; end if;
  end loop;
  select array_agg(value::text::numeric::integer order by value::text::numeric::integer) into chosen from jsonb_array_elements(p_hours);
  if cardinality(chosen)<>(select count(distinct option.value) from unnest(chosen) as option(value)) then raise exception 'Select each duration once' using errcode='22023'; end if;
  -- Do not publish options that cannot be priced for the active guest inventory.
  for c in select rc.* from public.room_classifications rc where exists(select 1 from public.physical_rooms pr
    where pr.classification_id=rc.classification_id and pr.is_active and not pr.private_swimming_only) loop
    foreach h in array chosen loop
      base:=case when h>=12 then c.rate_12_hours when h>=8 then c.rate_8_hours else c.rate_3_hours end;
      if base is null or base<=0 or (h not in (3,8,12) and (c.extension_hourly_rate is null or c.extension_hourly_rate<=0)) then
        raise exception 'Configure the base and hourly extension rates for % before offering % hours',c.name,h using errcode='22023'; end if;
    end loop;
  end loop;
  update public.room_guest_durations set hours=chosen,version=version+1 where singleton returning jsonb_build_object('hours',hours,'version',version) into result;
  insert into public.audit_logs(user_id,auth_user_id,action,entity_type,details)
    values(p_staff,p_staff,'Updated guest room stay durations','room_guest_durations',result);
  return result;
end $$;
revoke all on function public.room_save_guest_durations(uuid,bigint,jsonb) from public,anon,authenticated;
grant execute on function public.room_save_guest_durations(uuid,bigint,jsonb) to service_role;

-- Patch the installed functions rather than replacing inventory protections added
-- by later swimming migrations. Fail atomically if the expected predecessor is missing.
do $$ declare body text; updated text; needle text;
begin
  perform rate_8_hours from public.room_classifications limit 0;
  perform private_swimming_only from public.physical_rooms limit 0;
  body:=pg_get_functiondef('public.room_guest_reserve(uuid,uuid,jsonb)'::regprocedure);
  if position('public.room_guest_durations' in body)=0 then
    updated:=body;
    needle:='duration:=(p_input->>''durationHours'')::integer;';
    if position(needle in updated)=0 then raise exception 'Apply room-online-time-slots-migration.sql first'; end if;
    updated:=replace(updated,needle,
      'if jsonb_typeof(p_input->''durationHours'') is distinct from ''number'' then raise exception ''Select whole room hours from 3 to 24'' using errcode=''22023''; end if;'||chr(10)||
      'if (p_input->>''durationHours'')::numeric<3 or (p_input->>''durationHours'')::numeric>24 or (p_input->>''durationHours'')::numeric<>trunc((p_input->>''durationHours'')::numeric) then raise exception ''Select whole room hours from 3 to 24'' using errcode=''22023''; end if;'||chr(10)||replace(needle, '::integer', '::numeric::integer'));
    needle:='duration not in (3,12)';
    if position(needle in updated)=0 then raise exception 'Apply room-online-time-slots-migration.sql first'; end if;
    updated:=replace(updated,needle,'not exists(select 1 from public.room_guest_durations where singleton and duration=any(hours))');
    updated:=replace(updated,'Choose an available 3-hour or 12-hour stay','Choose an enabled room duration');
    updated:=replace(updated,'base numeric; extras numeric;','base numeric; base_hours integer; extension_hours integer; extension_charge numeric; extras numeric;');
    needle:='base:=case when duration=3 then c.rate_3_hours else c.rate_12_hours end;';
    if position(needle in updated)=0 then raise exception 'Apply the current room booking pricing migration first'; end if;
    updated:=replace(updated,needle,
      'base_hours:=case when duration>=12 then 12 when duration>=8 then 8 else 3 end;'||chr(10)||
      'base:=case base_hours when 3 then c.rate_3_hours when 8 then c.rate_8_hours else c.rate_12_hours end;'||chr(10)||
      'extension_hours:=duration-base_hours;'||chr(10)||
      'if base is null or base<=0 or (extension_hours>0 and (c.extension_hourly_rate is null or c.extension_hourly_rate<=0)) then raise exception ''Room base or hourly extension rates are unavailable. Refresh the quote or contact the resort'' using errcode=''22023''; end if;'||chr(10)||
      'extension_charge:=case when extension_hours>0 then extension_hours*c.extension_hourly_rate else 0 end;');
    needle:='''accommodation'',base,''additional_guest_rate'',c.additional_guest_rate';
    if position(needle in updated)=0 then raise exception 'Apply the current room booking snapshot migration first'; end if;
    updated:=replace(updated,needle,'''accommodation'',base,''base_hours'',base_hours,''base_rate'',base,''extension_hours'',extension_hours,''extension_charge'',extension_charge,''extension_hourly_rate'',c.extension_hourly_rate,''additional_guest_rate'',c.additional_guest_rate');
    needle:='if extras>0 then insert into public.room_charges';
    if position(needle in updated)=0 then raise exception 'Apply the current room booking charge migration first'; end if;
    updated:=replace(updated,needle,
      'if extension_charge>0 then insert into public.room_charges(room_id,reservation_id,kind,description,amount,auth_actor_id) values(chosen,rid,''extension'',candidate.room_number||'' room extension (''||extension_hours||'' hours)'',extension_charge,p_guest); end if;'||chr(10)||needle);
    execute updated;
  end if;
  body:=pg_get_functiondef('public.room_guest_catalog(timestamp with time zone,timestamp with time zone)'::regprocedure);
  if position('durationOptions' in body)=0 then
    needle:='return result;';
    if position(needle in body)=0 then raise exception 'Apply the current customer room catalog migration first'; end if;
    execute replace(body,needle,'return result || jsonb_build_object(''durationOptions'',(select to_jsonb(hours) from public.room_guest_durations where singleton));');
  end if;
end $$;
notify pgrst,'reload schema';
commit;

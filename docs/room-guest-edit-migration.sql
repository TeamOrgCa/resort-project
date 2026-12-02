-- Apply AFTER room-booking-durations-migration.sql and swimming-guest-room-edit-migration.sql.
-- Guests may edit their own priced room accommodation before check-in. Dates stay fixed.
-- Saved accommodation/extension rates are retained when changing only room occupants.
-- Removed/replaced charges receive immutable credits; payments and receipts are preserved.
begin;
select pg_advisory_xact_lock(73124,1);
alter table public.reservations add column if not exists updated_at timestamptz not null default clock_timestamp();
alter table public.room_charges add column if not exists discount_basis_adjustment numeric(12,2) not null default 0;

create or replace function public.room_guest_change_allowed(p_reservation uuid)
returns boolean language sql stable security definer set search_path='' as $$
  select coalesce(current_setting('app.room_guest_edit',true),'')=p_reservation::text
    and exists(select 1 from public.reservations where reservation_id=p_reservation and room_pricing);
$$;

-- Keep the guards on every other path. Only the owner-checked RPC below sets this scope.
do $$ declare signature text; body text; injection text;
begin
  foreach signature in array array['public.room_guard_legacy_edit()','public.room_guard_charged_schedule()','public.guard_swimming_room_credit()'] loop
    body:=pg_get_functiondef(signature::regprocedure);
    if position('room_guest_change_allowed' in body)=0 then
      if signature='public.room_guard_legacy_edit()' then
        injection:='begin'||chr(10)||'  if tg_table_name=''reservation_services'' and public.room_guest_change_allowed(case when tg_op=''DELETE'' then old.reservation_id else new.reservation_id end) and not exists(select 1 from public.room_catalog_links where is_active and service_id=case when tg_op=''DELETE'' then old.service_id else new.service_id end) then if tg_op=''DELETE'' then return old; end if; return new; end if;';
      elsif signature='public.room_guard_charged_schedule()' then
        injection:='begin'||chr(10)||'  if public.room_guest_change_allowed(new.reservation_id) and (new.start_datetime,new.end_datetime,new.booking_mode,new.commercial_type,new.room_pricing) is not distinct from (old.start_datetime,old.end_datetime,old.booking_mode,old.commercial_type,old.room_pricing) then return new; end if;';
      else injection:='begin'||chr(10)||'  if public.room_guest_change_allowed(new.reservation_id) then return new; end if;'; end if;
      execute regexp_replace(body,'\mbegin\M',injection,'i');
    end if;
  end loop;
  body:=pg_get_functiondef('public.booking_discount_package_price(uuid)'::regprocedure);
  if position('discount_basis_adjustment' in body)=0 then
    execute regexp_replace(body,'\mbegin\M','begin'||chr(10)||
      '  if exists(select 1 from public.reservations where reservation_id=p_reservation and room_pricing) then return (select greatest(0,coalesce(sum(case when kind=''accommodation'' then amount else 0 end+discount_basis_adjustment),0)) from public.room_charges where reservation_id=p_reservation); end if;','i');
  end if;
  -- The existing catalog excludes this booking's own holds, while preserving all
  -- other reservations, maintenance, overdue occupancy and cleaning buffers.
  body:=pg_get_functiondef('public.swimming_room_edit_catalog(uuid)'::regprocedure);
  if position('''room_accommodation''' in body)=0 then
    if position('if not found or r.room_pricing or r.commercial_type not in (''private_swimming'',''public_swimming'')' in body)=0 then raise exception 'Apply swimming-guest-room-edit-migration.sql first'; end if;
    execute replace(body,'if not found or r.room_pricing or r.commercial_type not in (''private_swimming'',''public_swimming'')',
      'if not found or (not r.room_pricing and r.commercial_type not in (''private_swimming'',''public_swimming'',''room_accommodation''))');
  end if;
end $$;

create or replace function public.room_guard_guest_credit()
returns trigger language plpgsql security definer set search_path='' as $$
begin
  if new.discount_basis_adjustment<>0 and (not public.room_guest_change_allowed(new.reservation_id)
    or new.kind<>'room_adjustment' or new.discount_basis_adjustment>0 or new.discount_basis_adjustment<new.amount) then
    raise exception 'Room discount credits require the authorized guest room edit' using errcode='42501'; end if;
  return new;
end $$;
drop trigger if exists room_guard_guest_credit on public.room_charges;
create trigger room_guard_guest_credit before insert on public.room_charges for each row execute function public.room_guard_guest_credit();

create or replace function public.room_guest_edit_snapshot(p_reservation uuid)
returns jsonb language sql stable security definer set search_path='' as $$
  select jsonb_build_object('reservation',to_jsonb(r),'bill',to_jsonb(t),
    'rooms',coalesce((select jsonb_agg(to_jsonb(a) order by assignment_id) from public.room_assignments a where reservation_id=p_reservation and state='reserved'),'[]'::jsonb),
    'services',coalesce((select jsonb_agg(to_jsonb(s) order by service_id) from public.reservation_services s where reservation_id=p_reservation),'[]'::jsonb))
    from public.reservations r join public.transactions t using(reservation_id) where reservation_id=p_reservation;
$$;

create or replace function public.room_guest_edit_detail(p_reservation uuid,p_guest uuid)
returns jsonb language plpgsql security definer set search_path='' as $$
declare r public.reservations%rowtype; t public.transactions%rowtype; reason text; catalog jsonb; rooms jsonb;
begin
  select * into r from public.reservations where reservation_id=p_reservation;
  if not found or p_guest is null or r.guest_id is distinct from p_guest or (auth.uid() is not null and auth.uid()<>p_guest)
    or not exists(select 1 from public.guests where id=p_guest and is_active) then raise exception 'Booking owner required' using errcode='42501'; end if;
  if not r.room_pricing and r.commercial_type<>'room_accommodation' then raise exception 'Choose a room accommodation booking' using errcode='22023'; end if;
  select * into t from public.transactions where reservation_id=p_reservation;
  if not found then raise exception 'Booking bill not found' using errcode='22023'; end if;
  if r.status not in ('pending','confirmed') or r.checked_in_at is not null or r.checked_out_at is not null or r.start_datetime<=clock_timestamp()
    or exists(select 1 from public.room_assignments where reservation_id=p_reservation and (state='occupied' or checked_in_at is not null)) then
    reason:='Room bookings can only be edited before check-in and before the stay starts';
  elsif r.status='pending' and (r.payment_deadline_at is null or r.payment_deadline_at<=clock_timestamp()) then reason:='This booking hold has expired';
  elsif exists(select 1 from public.payments where reservation_id=p_reservation and status='pending')
    or exists(select 1 from public.reservation_reschedules where reservation_id=p_reservation and status='pending')
    or exists(select 1 from public.refund_requests where reservation_id=p_reservation and status in ('pending','reviewed','approved','payout_submitted')) then
    reason:='Resolve the pending payment, reschedule or refund review before editing';
  elsif not r.room_pricing or not exists(select 1 from public.room_assignments where reservation_id=p_reservation and state='reserved')
    or exists(select 1 from public.room_assignments where reservation_id=p_reservation and state='reserved' and
      (pricing_snapshot->>'accommodation' is null or catalog_link_id is not null or starts_at<>r.start_datetime or expected_checkout<>r.end_datetime)) then
    reason:='This older room booking needs staff to verify its saved room prices before online editing';
  end if;
  catalog:=public.swimming_room_edit_catalog(p_reservation);
  select coalesce(jsonb_agg(jsonb_build_object('assignmentId',a.assignment_id,'classificationId',pr.classification_id,'occupants',a.occupants,
    'pricingVersion',coalesce((a.pricing_snapshot->>'version')::bigint,c.pricing_version),'name',c.name,'includedCapacity',c.included_capacity,
    'accommodation',(a.pricing_snapshot->>'accommodation')::numeric,
    'extensionCharge',coalesce((a.pricing_snapshot->>'extension_charge')::numeric,(a.pricing_snapshot->>'extension_hours')::numeric*(a.pricing_snapshot->>'extension_hourly_rate')::numeric,0),
    'additionalGuestRate',coalesce((a.pricing_snapshot->>'additional_guest_rate')::numeric,c.additional_guest_rate),
    'additionalGuestCharge',coalesce((a.pricing_snapshot->>'additional_guest_charge')::numeric,
      (select sum(amount) from public.room_charges where reservation_id=p_reservation and room_id=a.room_id and kind='additional_guest'),0)) order by a.assignment_id),'[]'::jsonb) into rooms
    from public.room_assignments a join public.physical_rooms pr using(room_id) join public.room_classifications c using(classification_id)
    where a.reservation_id=p_reservation and a.state='reserved';
  return jsonb_build_object('roomAccommodation',true,'reservation',jsonb_build_object('reservation_id',r.reservation_id,'reference_number',r.reference_number,
    'status',r.status,'commercial_type',r.commercial_type,'room_pricing',r.room_pricing,'adult_count',r.adult_count,'child_count',r.child_count,'start_datetime',r.start_datetime,'end_datetime',r.end_datetime),
    'bill',to_jsonb(t),'rooms',rooms,'catalog',catalog,'lockedReason',reason,'canReduceServices',reason is null and t.paid_amount<t.total_amount,
    'services',coalesce((select jsonb_agg(to_jsonb(s) order by service_id) from public.reservation_services s where reservation_id=p_reservation),'[]'::jsonb),
    'catalogServices',coalesce((select jsonb_agg(jsonb_build_object('service_id',s.service_id,'name',s.name,'price',s.price,'max_quantity',s.max_quantity,'billing_type',s.billing_type,'is_active',s.is_active) order by s.name)
      from public.services s where not exists(select 1 from public.room_catalog_links l where l.service_id=s.service_id and l.is_active)),'[]'::jsonb),
    'snapshot',public.room_guest_edit_snapshot(p_reservation));
end $$;

create or replace function public.edit_guest_room_accommodation(p_reservation uuid,p_guest uuid,p_expected jsonb,p_rooms jsonb,p_services jsonb,p_expected_total numeric)
returns jsonb language plpgsql security definer set search_path='' as $$
declare r public.reservations%rowtype; t public.transactions%rowtype; a public.room_assignments%rowtype; c public.room_classifications%rowtype;
  s public.services%rowtype; old_service public.reservation_services%rowtype; item jsonb; old_room jsonb; detail jsonb; result jsonb; candidate record;
  chosen uuid; seen uuid[]:=array[]::uuid[]; service_ids uuid[]:=array[]::uuid[]; kept uuid[]:=array[]::uuid[]; heads integer:=0; occupants integer; qty integer; duration numeric;
  old_rooms_total numeric:=0; new_rooms_total numeric:=0; old_services_total numeric:=0; new_services_total numeric:=0;
  base numeric; ext numeric; extra numeric; extra_rate numeric; base_hours integer; extension_hours integer; gross numeric; same_type boolean; unchanged boolean; snapshot jsonb;
begin
  perform pg_advisory_xact_lock(73124,1);
  select * into r from public.reservations where reservation_id=p_reservation for update;
  detail:=public.room_guest_edit_detail(p_reservation,p_guest);
  if detail->>'lockedReason' is not null then raise exception '%',detail->>'lockedReason' using errcode='40001'; end if;
  perform public.refresh_reservation_payment_totals(p_reservation);
  select * into t from public.transactions where reservation_id=p_reservation for update;
  if public.room_guest_edit_snapshot(p_reservation) is distinct from p_expected then raise exception 'This booking, payment or room assignment changed. Reload before saving' using errcode='40001'; end if;
  if jsonb_typeof(p_rooms) is distinct from 'array' or jsonb_typeof(p_services) is distinct from 'array' then raise exception 'Choose rooms and services' using errcode='22023'; end if;
  if jsonb_array_length(p_rooms) not between 1 and 20 or jsonb_array_length(p_services)>100 or p_expected_total is null
    or p_expected_total::text in ('NaN','Infinity','-Infinity') or p_expected_total<0 or p_expected_total>99999999.99 then raise exception 'Keep at least one room and review your bill' using errcode='22023'; end if;
  duration:=extract(epoch from r.end_datetime-r.start_datetime)/3600;
  -- Validate the full replacement set before changing any inventory or charges.
  for item in select value from jsonb_array_elements(p_rooms) loop
    if jsonb_typeof(item->'occupants') is distinct from 'number' or coalesce(item->>'occupants','') !~ '^[1-9][0-9]{0,2}$'
      or jsonb_typeof(item->'pricingVersion') is distinct from 'number' or coalesce(item->>'pricingVersion','') !~ '^[1-9][0-9]*$' then raise exception 'Choose whole guest counts and saved room rates' using errcode='22023'; end if;
    select * into c from public.room_classifications where classification_id=(item->>'classificationId')::uuid for share;
    occupants:=(item->>'occupants')::integer;
    if not found or occupants>c.maximum_capacity then raise exception 'Guests must stay within each room capacity' using errcode='22023'; end if;
    heads:=heads+occupants;
    if item ? 'assignmentId' then
      if (item->>'assignmentId')::uuid=any(seen) then raise exception 'Choose each booked room once' using errcode='22023'; end if;
      seen:=array_append(seen,(item->>'assignmentId')::uuid);
      select value into old_room from jsonb_array_elements(detail->'rooms') where value->>'assignmentId'=item->>'assignmentId';
      if not found then raise exception 'This room does not belong to your booking' using errcode='42501'; end if;
      if old_room->>'classificationId'=item->>'classificationId' and (old_room->>'occupants')::integer=occupants then kept:=array_append(kept,(item->>'assignmentId')::uuid); end if;
    end if;
  end loop;
  if heads not between 1 and 30 or t.discount_eligible_guests>heads then raise exception 'Choose up to 30 guests and keep all declared PWD/senior guests included' using errcode='22023'; end if;
  for item in select value from jsonb_array_elements(p_services) loop
    if jsonb_typeof(item->'quantity') is distinct from 'number' or coalesce(item->>'quantity','') !~ '^[1-9][0-9]{0,4}$' then raise exception 'Choose whole service quantities' using errcode='22023'; end if;
    qty:=(item->>'quantity')::integer;
    if (item->>'serviceId')::uuid=any(service_ids) or qty>10000 then raise exception 'Choose each service once within its limit' using errcode='22023'; end if;
    service_ids:=array_append(service_ids,(item->>'serviceId')::uuid);
    select * into s from public.services where service_id=(item->>'serviceId')::uuid for share;
    select * into old_service from public.reservation_services where reservation_id=p_reservation and service_id=s.service_id;
    if s.service_id is null or (old_service.service_id is null and not s.is_active) or qty>greatest(coalesce(s.max_quantity,10000),coalesce(old_service.quantity,0))
      or (coalesce(old_service.billing_type,s.billing_type)='fixed' and qty<>1)
      or exists(select 1 from public.room_catalog_links where service_id=s.service_id and is_active) then raise exception 'A service or quantity is unavailable' using errcode='22023'; end if;
    new_services_total:=new_services_total+qty*coalesce(old_service.price_at_time,s.price);
  end loop;
  if t.paid_amount>=t.total_amount and exists(select 1 from public.reservation_services old where old.reservation_id=p_reservation and
    coalesce((select (value->>'quantity')::integer from jsonb_array_elements(p_services) where (value->>'serviceId')::uuid=old.service_id),0)<old.quantity) then
    raise exception 'Services cannot be reduced after full payment. Contact resort staff' using errcode='22023'; end if;
  select coalesce(sum(quantity*price_at_time),0) into old_services_total from public.reservation_services where reservation_id=p_reservation;
  perform set_config('app.room_guest_edit',p_reservation::text,true);
  perform set_config('app.room_bill_change',p_reservation::text,true);
  update public.transactions set total_amount=t.total_amount+t.discount_amount,discount_amount=0 where reservation_id=p_reservation;
  for old_room in select value from jsonb_array_elements(detail->'rooms') loop
    base:=(old_room->>'accommodation')::numeric; ext:=(old_room->>'extensionCharge')::numeric; extra:=(old_room->>'additionalGuestCharge')::numeric;
    old_rooms_total:=old_rooms_total+base+ext+extra;
    if not((old_room->>'assignmentId')::uuid=any(kept)) then
      select * into a from public.room_assignments where assignment_id=(old_room->>'assignmentId')::uuid;
      perform public.room_log(a.room_id,p_reservation,p_guest,'reservation_released','Guest changed or removed room; saved charges credited',old_room);
    end if;
  end loop;
  update public.room_assignments set state='cancelled' where reservation_id=p_reservation and state='reserved';
  for item in select value from jsonb_array_elements(p_rooms) loop
    select * into c from public.room_classifications where classification_id=(item->>'classificationId')::uuid;
    old_room:=null;
    if item ? 'assignmentId' then select value into old_room from jsonb_array_elements(detail->'rooms') where value->>'assignmentId'=item->>'assignmentId'; end if;
    same_type:=coalesce(old_room->>'classificationId'=item->>'classificationId',false);
    unchanged:=(item->>'assignmentId')::uuid=any(kept);
    occupants:=(item->>'occupants')::integer;
    if same_type then
      base:=(old_room->>'accommodation')::numeric; ext:=(old_room->>'extensionCharge')::numeric; extra_rate:=(old_room->>'additionalGuestRate')::numeric;
    else
      if c.pricing_version is distinct from (item->>'pricingVersion')::bigint then raise exception 'Room rates changed. Reload the choices' using errcode='40001'; end if;
      if duration<3 or duration>24 or duration<>trunc(duration) then raise exception 'Contact staff to change rooms for this saved stay duration' using errcode='22023'; end if;
      base_hours:=case when duration>=12 then 12 when duration>=8 then 8 else 3 end;
      base:=case base_hours when 3 then c.rate_3_hours when 8 then c.rate_8_hours else c.rate_12_hours end;
      extension_hours:=duration-base_hours;
      if base is null or base<=0 or (extension_hours>0 and (c.extension_hourly_rate is null or c.extension_hourly_rate<=0)) then raise exception 'Room prices are not configured. Contact the resort' using errcode='22023'; end if;
      ext:=case when extension_hours>0 then extension_hours*c.extension_hourly_rate else 0 end; extra_rate:=c.additional_guest_rate;
    end if;
    extra:=case when unchanged then (old_room->>'additionalGuestCharge')::numeric else greatest(0,occupants-c.included_capacity)*extra_rate end;
    if not coalesce(unchanged,false) and occupants>c.included_capacity and (extra_rate is null or extra_rate<=0) then raise exception 'Additional guest prices are not configured' using errcode='22023'; end if;
    chosen:=null;
    for candidate in select * from public.physical_rooms where classification_id=c.classification_id and is_active and not private_swimming_only and status<>'maintenance'
      order by (room_id=(select room_id from public.room_assignments where assignment_id=(item->>'assignmentId')::uuid)) desc,room_number for update loop
      begin perform public.room_assert_available(candidate.room_id,r.start_datetime,r.end_datetime); chosen:=candidate.room_id; exit;
      exception when serialization_failure or invalid_parameter_value then null; end;
    end loop;
    if chosen is null then raise exception 'Not enough % rooms are available for the booked stay, including cleaning buffers',c.name using errcode='40001'; end if;
    if unchanged then
      select * into a from public.room_assignments where assignment_id=(item->>'assignmentId')::uuid;
      update public.room_assignments set state='reserved',room_id=chosen where assignment_id=(item->>'assignmentId')::uuid;
      if chosen<>a.room_id then perform public.room_log(chosen,p_reservation,p_guest,'rescheduled','Room reassigned during guest edit; saved stay and price retained',jsonb_build_object('previous_room_id',a.room_id,'assignment_id',a.assignment_id)); end if;
    else
      snapshot:=jsonb_build_object('version',case when same_type then (old_room->>'pricingVersion')::bigint else c.pricing_version end,
        'classification_id',c.classification_id,'name',c.name,'duration_hours',duration,'accommodation',base,'extension_charge',ext,
        'additional_guest_rate',extra_rate,'additional_guest_charge',extra,'included_capacity',c.included_capacity);
      insert into public.room_assignments(room_id,reservation_id,occupants,starts_at,expected_checkout,pricing_snapshot)
        values(chosen,p_reservation,occupants,r.start_datetime,r.end_datetime,snapshot);
      insert into public.room_charges(room_id,reservation_id,kind,description,amount,auth_actor_id)
        values(chosen,p_reservation,'accommodation',candidate.room_number||' accommodation ('||duration||' hours)',base,p_guest);
      if ext>0 then insert into public.room_charges(room_id,reservation_id,kind,description,amount,auth_actor_id) values(chosen,p_reservation,'extension',candidate.room_number||' saved stay extensions',ext,p_guest); end if;
      if extra>0 then insert into public.room_charges(room_id,reservation_id,kind,description,amount,auth_actor_id) values(chosen,p_reservation,'additional_guest',candidate.room_number||' additional guests',extra,p_guest); end if;
      perform public.room_log(chosen,p_reservation,p_guest,'reservation_created','Guest added or changed room accommodation',snapshot);
    end if;
    new_rooms_total:=new_rooms_total+base+ext+extra;
  end loop;
  gross:=t.total_amount+t.discount_amount+new_rooms_total-old_rooms_total+new_services_total-old_services_total;
  if gross<0 or gross>99999999.99 then raise exception 'Contact staff to review the existing bill before changing these rooms' using errcode='22023'; end if;
  -- Apply credits after replacement charges so a valid replacement never creates
  -- a temporarily negative bill. Original charges and snapshots remain intact.
  for old_room in select value from jsonb_array_elements(detail->'rooms') loop
    if not((old_room->>'assignmentId')::uuid=any(kept)) then
      select * into a from public.room_assignments where assignment_id=(old_room->>'assignmentId')::uuid;
      base:=(old_room->>'accommodation')::numeric; ext:=(old_room->>'extensionCharge')::numeric; extra:=(old_room->>'additionalGuestCharge')::numeric;
      insert into public.room_charges(room_id,reservation_id,kind,description,amount,auth_actor_id,discount_basis_adjustment)
        values(a.room_id,p_reservation,'room_adjustment','Credit for removed or changed room - '||(old_room->>'name'),-(base+ext+extra),p_guest,-base);
    end if;
  end loop;
  delete from public.reservation_services where reservation_id=p_reservation and not(service_id=any(service_ids));
  for item in select value from jsonb_array_elements(p_services) loop
    select * into old_service from public.reservation_services where reservation_id=p_reservation and service_id=(item->>'serviceId')::uuid;
    if found then update public.reservation_services set quantity=(item->>'quantity')::integer where reservation_id=p_reservation and service_id=old_service.service_id;
    else select * into s from public.services where service_id=(item->>'serviceId')::uuid;
      insert into public.reservation_services(reservation_id,service_id,quantity,price_at_time,billing_type) values(p_reservation,s.service_id,(item->>'quantity')::integer,s.price,s.billing_type);
    end if;
  end loop;
  update public.reservations set adult_count=case when heads=r.adult_count+r.child_count then r.adult_count else heads end,
    child_count=case when heads=r.adult_count+r.child_count then r.child_count else 0 end,updated_at=clock_timestamp() where reservation_id=p_reservation;
  update public.transactions set total_amount=gross where reservation_id=p_reservation;
  result:=public.reprice_booking_discount(p_reservation);
  if (result->>'totalAmount')::numeric is distinct from p_expected_total then raise exception 'The bill changed. Reload and review the total' using errcode='40001'; end if;
  insert into public.audit_logs(auth_user_id,action,entity_type,entity_id,details)
    values(p_guest,'Guest edited room accommodation','reservation',p_reservation,jsonb_build_object('before',p_expected,'rooms',p_rooms,'services',p_services,'after_total',result->'totalAmount'));
  perform set_config('app.room_guest_edit','',true);
  perform set_config('app.room_bill_change','',true);
  return result||jsonb_build_object('adultCount',case when heads=r.adult_count+r.child_count then r.adult_count else heads end,
    'childCount',case when heads=r.adult_count+r.child_count then r.child_count else 0 end,
    'services',(select coalesce(jsonb_agg(jsonb_build_object('serviceId',rs.service_id,'name',srv.name,'quantity',rs.quantity,'priceAtTime',rs.price_at_time,'billingType',rs.billing_type) order by rs.service_id),'[]'::jsonb)
      from public.reservation_services rs join public.services srv using(service_id) where rs.reservation_id=p_reservation));
end $$;
revoke all on function public.room_guest_change_allowed(uuid),public.room_guard_guest_credit(),public.room_guest_edit_snapshot(uuid),public.room_guest_edit_detail(uuid,uuid),public.edit_guest_room_accommodation(uuid,uuid,jsonb,jsonb,jsonb,numeric) from public,anon,authenticated;
grant execute on function public.room_guest_edit_detail(uuid,uuid),public.edit_guest_room_accommodation(uuid,uuid,jsonb,jsonb,jsonb,numeric) to service_role;
notify pgrst,'reload schema';
commit;

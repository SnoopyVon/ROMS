-- Stage 5: route staff reservation and table writes through the Express API.
-- Apply after the staff API gateway, POS gateway, and reservation/table workflow migrations.

begin;

create or replace function public.enforce_unique_guest_reservation()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  email_value text := nullif(lower(btrim(coalesce(new.email, ''))), '');
  phone_value text := nullif(regexp_replace(coalesce(new.phone, ''), '[^0-9]', '', 'g'), '');
  start_minutes integer;
begin
  if new.status not in ('Pending', 'Confirmed', 'Seated') then
    return new;
  end if;

  if tg_op = 'UPDATE'
     and row(new.email, new.phone, new.reservation_date, new.reservation_time, new.status)
       is not distinct from
       row(old.email, old.phone, old.reservation_date, old.reservation_time, old.status) then
    return new;
  end if;

  start_minutes := public.reservation_time_to_minutes(new.reservation_time);
  if start_minutes is null then
    raise exception 'A valid reservation time is required.'
      using errcode = '23514';
  end if;

  if email_value is not null then
    perform pg_advisory_xact_lock(
      hashtext('reservation-email:' || email_value),
      hashtext(new.reservation_date::text || ':' || start_minutes::text)
    );
  end if;
  if phone_value is not null then
    perform pg_advisory_xact_lock(
      hashtext('reservation-phone:' || phone_value),
      hashtext(new.reservation_date::text || ':' || start_minutes::text)
    );
  end if;

  if exists (
    select 1
    from public.reservations as existing
    where existing.id <> new.id
      and existing.reservation_date = new.reservation_date
      and public.reservation_time_to_minutes(existing.reservation_time) = start_minutes
      and existing.status in ('Pending', 'Confirmed', 'Seated')
      and (
        (email_value is not null and lower(btrim(coalesce(existing.email, ''))) = email_value)
        or (
          phone_value is not null
          and regexp_replace(coalesce(existing.phone, ''), '[^0-9]', '', 'g') = phone_value
        )
      )
  ) then
    raise exception 'An active reservation already exists for this contact at that date and time.'
      using errcode = '23505';
  end if;

  return new;
end;
$$;

drop trigger if exists enforce_unique_guest_reservation on public.reservations;
create trigger enforce_unique_guest_reservation
  before insert or update on public.reservations
  for each row execute function public.enforce_unique_guest_reservation();

create or replace function public.enforce_unique_restaurant_table_id()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  if tg_op = 'UPDATE' and new.id is not distinct from old.id then
    return new;
  end if;

  perform pg_advisory_xact_lock(hashtext('restaurant-table-id:' || lower(btrim(new.id))), 0);
  if exists (
    select 1
    from public.restaurant_tables as existing
    where existing.id <> new.id
      and lower(existing.id) = lower(btrim(new.id))
  ) then
    raise exception 'A table with that name or number already exists.'
      using errcode = '23505';
  end if;
  return new;
end;
$$;

drop trigger if exists enforce_unique_restaurant_table_id on public.restaurant_tables;
create trigger enforce_unique_restaurant_table_id
  before insert or update on public.restaurant_tables
  for each row execute function public.enforce_unique_restaurant_table_id();

create or replace function public.costtrack_api_save_reservation(
  actor_user_id uuid,
  payload jsonb,
  expected_updated_at timestamptz default null
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  saved public.reservations%rowtype;
  reservation_id_value text := nullif(btrim(payload ->> 'id'), '');
  email_value text := nullif(btrim(payload ->> 'email'), '');
  phone_value text := nullif(btrim(payload ->> 'phone'), '');
  reservation_day date;
  guest_count integer;
  adult_count integer;
  senior_count integer;
  child_count integer;
  status_value text;
  type_value text;
  package_item_id text;
  package_tier_id_value text;
  package_pax_count_value integer;
begin
  perform public.costtrack_api_require_staff(
    actor_user_id,
    array['Administrator', 'Manager', 'Receptionist']
  );
  if payload is null or jsonb_typeof(payload) is distinct from 'object' then
    raise exception 'A reservation payload is required.' using errcode = '22023';
  end if;

  reservation_day := (payload ->> 'reservation_date')::date;
  guest_count := (payload ->> 'guests')::integer;
  adult_count := (payload ->> 'adults')::integer;
  senior_count := (payload ->> 'senior_pwd_count')::integer;
  child_count := (payload ->> 'children')::integer;
  status_value := payload ->> 'status';
  type_value := payload ->> 'type';
  package_item_id := nullif(btrim(payload ->> 'package_charge_item_id'), '');
  package_tier_id_value := nullif(btrim(payload ->> 'package_tier_id'), '');
  package_pax_count_value := nullif(payload ->> 'package_pax_count', '')::integer;

  if reservation_id_value is null
     or length(reservation_id_value) > 64
     or reservation_id_value !~ '^[A-Za-z0-9][A-Za-z0-9._:-]*$' then
    raise exception 'A valid reservation ID is required.' using errcode = '22023';
  end if;
  if nullif(btrim(payload ->> 'name'), '') is null
     or length(payload ->> 'name') > 160 then
    raise exception 'A valid reservation name is required.' using errcode = '22023';
  end if;
  if email_value is not null
     and (length(email_value) > 254
       or email_value !~* '^[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}$') then
    raise exception 'A valid email address is required.' using errcode = '22023';
  end if;
  if phone_value is not null
     and (length(phone_value) > 40
       or length(regexp_replace(phone_value, '[^0-9]', '', 'g')) not between 7 and 15) then
    raise exception 'A valid phone number is required.' using errcode = '22023';
  end if;
  if type_value is null or type_value not in ('Reservation', 'Walk-in')
     or status_value is null
     or status_value not in ('Pending', 'Confirmed', 'Cancelled', 'Seated', 'Completed', 'No-show') then
    raise exception 'Choose a valid reservation type and status.' using errcode = '23514';
  end if;
  if type_value <> 'Walk-in' and email_value is null and phone_value is null then
    raise exception 'An email address or phone number is required.' using errcode = '22023';
  end if;
  if guest_count is null or adult_count is null or senior_count is null or child_count is null
     or guest_count < 1 or guest_count > 1000
     or adult_count < 0 or senior_count < 0 or child_count < 0
     or guest_count <> adult_count + senior_count + child_count then
    raise exception 'Guest counts are invalid.' using errcode = '23514';
  end if;
  if expected_updated_at is null
     and reservation_day < (clock_timestamp() at time zone 'Asia/Manila')::date then
    raise exception 'Reservation date cannot be in the past.' using errcode = '23514';
  end if;
  if not public.reservation_time_within_open_hours(payload ->> 'reservation_time') then
    raise exception 'The two-hour reservation window must fit between 10:00 AM and 9:00 PM.'
      using errcode = '23514';
  end if;
  if type_value = 'Reservation' and status_value <> 'Pending' and expected_updated_at is null then
    raise exception 'Reservations must start as Pending.' using errcode = '23514';
  end if;
  if type_value = 'Walk-in' and status_value not in ('Pending', 'Seated') and expected_updated_at is null then
    raise exception 'Walk-ins may start only as Pending or Seated.' using errcode = '23514';
  end if;
  if status_value = 'Seated'
     and coalesce(nullif(payload ->> 'actual_covers', '')::integer, 0) < 1 then
    raise exception 'Actual covers must be greater than zero when seated.' using errcode = '23514';
  end if;
  if package_item_id is null
     and (package_tier_id_value is not null or package_pax_count_value is not null) then
    raise exception 'Select a complete reservation package.' using errcode = '23514';
  end if;
  if package_item_id is not null then
    if package_pax_count_value is null or package_pax_count_value < 1
       or package_pax_count_value > guest_count
       or not exists (
         select 1 from public.pos_charge_items as item
         where item.id = package_item_id
           and item.type = 'package'
           and item.is_package
           and item.is_active
       ) then
      raise exception 'Select an active reservation package and valid package guest count.'
        using errcode = '23514';
    end if;
  end if;

  if expected_updated_at is null then
    insert into public.reservations (
      id, name, email, phone, reservation_date, reservation_time, guests, type,
      adults, senior_pwd_count, children, source, occasion, status, preference,
      request, last_correction_reason, table_id, created_by, actual_covers,
      package_charge_item_id, package_tier_id, package_pax_count, package_override_reason
    ) values (
      reservation_id_value, btrim(payload ->> 'name'), email_value, phone_value,
      reservation_day, payload ->> 'reservation_time', guest_count, type_value,
      adult_count, senior_count, child_count, nullif(payload ->> 'source', ''),
      btrim(coalesce(payload ->> 'occasion', '')), status_value,
      btrim(coalesce(payload ->> 'preference', '')),
      btrim(coalesce(payload ->> 'request', '')),
      btrim(coalesce(payload ->> 'last_correction_reason', '')),
      nullif(payload ->> 'table_id', ''), actor_user_id,
      nullif(payload ->> 'actual_covers', '')::integer,
      package_item_id, package_tier_id_value, package_pax_count_value,
      btrim(coalesce(payload ->> 'package_override_reason', ''))
    )
    returning * into saved;
  else
    update public.reservations as reservation
    set name = btrim(payload ->> 'name'),
        email = email_value,
        phone = phone_value,
        reservation_date = reservation_day,
        reservation_time = payload ->> 'reservation_time',
        guests = guest_count,
        type = type_value,
        adults = adult_count,
        senior_pwd_count = senior_count,
        children = child_count,
        source = nullif(payload ->> 'source', ''),
        occasion = btrim(coalesce(payload ->> 'occasion', '')),
        status = status_value,
        preference = btrim(coalesce(payload ->> 'preference', '')),
        request = btrim(coalesce(payload ->> 'request', '')),
        last_correction_reason = btrim(coalesce(payload ->> 'last_correction_reason', '')),
        table_id = nullif(payload ->> 'table_id', ''),
        actual_covers = nullif(payload ->> 'actual_covers', '')::integer,
        seated_at = case
          when reservation.status is distinct from status_value and status_value = 'Seated' then null
          else reservation.seated_at
        end,
        completed_at = case
          when reservation.status is distinct from status_value and status_value = 'Completed' then null
          else reservation.completed_at
        end,
        package_charge_item_id = package_item_id,
        package_tier_id = package_tier_id_value,
        package_pax_count = package_pax_count_value,
        package_override_reason = btrim(coalesce(payload ->> 'package_override_reason', ''))
    where reservation.id = reservation_id_value
      and reservation.updated_at = expected_updated_at
    returning reservation.* into saved;
    if not found then
      if exists (select 1 from public.reservations where id = reservation_id_value) then
        raise exception 'The reservation changed in another session.' using errcode = '40001';
      end if;
      raise exception 'Reservation not found.' using errcode = 'P0002';
    end if;
  end if;

  return to_jsonb(saved);
end;
$$;

create or replace function public.costtrack_api_delete_reservation(
  actor_user_id uuid,
  reservation_id_value text,
  expected_updated_at timestamptz
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  deleted public.reservations%rowtype;
begin
  perform public.costtrack_api_require_staff(
    actor_user_id,
    array['Administrator', 'Manager']
  );
  delete from public.reservations as reservation
  where reservation.id = reservation_id_value
    and reservation.updated_at = expected_updated_at
  returning reservation.* into deleted;
  if not found then
    if exists (select 1 from public.reservations where id = reservation_id_value) then
      raise exception 'The reservation changed in another session.' using errcode = '40001';
    end if;
    raise exception 'Reservation not found.' using errcode = 'P0002';
  end if;
  return jsonb_build_object('id', deleted.id, 'deleted', true);
end;
$$;

create or replace function public.costtrack_api_save_restaurant_table(
  actor_user_id uuid,
  payload jsonb,
  expected_updated_at timestamptz default null
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  saved public.restaurant_tables%rowtype;
  table_id_value text := btrim(coalesce(payload ->> 'id', ''));
  seats_value integer := (payload ->> 'seats')::integer;
  table_type_value text := payload ->> 'table_type';
  area_value text := payload ->> 'area';
  x_value numeric := (payload ->> 'x')::numeric;
  y_value numeric := (payload ->> 'y')::numeric;
begin
  perform public.costtrack_api_require_staff(
    actor_user_id,
    array['Administrator', 'Manager']
  );
  if payload is null or jsonb_typeof(payload) is distinct from 'object'
     or table_id_value <> btrim(coalesce(payload ->> 'id', ''))
     or table_id_value !~ '^[A-Za-z0-9][A-Za-z0-9 _-]{0,39}$' then
    raise exception 'A valid table payload is required.' using errcode = '22023';
  end if;
  if seats_value < 1 or seats_value > 1000 then
    raise exception 'Table capacity must be between 1 and 1,000.' using errcode = '23514';
  end if;
  if table_type_value is null or table_type_value not in ('Family', 'Casual', 'Unassigned')
     or area_value is null or area_value not in ('Front', 'Back', 'Unassigned') then
    raise exception 'Choose a valid table type and area.' using errcode = '23514';
  end if;
  if x_value is null or y_value is null
     or x_value < 0 or x_value > 1000 or y_value < 0 or y_value > 1000 then
    raise exception 'Table layout coordinates are outside the allowed range.' using errcode = '23514';
  end if;

  if expected_updated_at is null then
    insert into public.restaurant_tables (id, seats, table_type, area, status, x, y, guest)
    values (table_id_value, seats_value, table_type_value, area_value, 'Available', x_value, y_value, '')
    returning * into saved;
  else
    update public.restaurant_tables as restaurant_table
    set seats = seats_value,
        table_type = table_type_value,
        area = area_value,
        x = x_value,
        y = y_value
    where restaurant_table.id = table_id_value
      and restaurant_table.updated_at = expected_updated_at
    returning restaurant_table.* into saved;
    if not found then
      if exists (select 1 from public.restaurant_tables where id = table_id_value) then
        raise exception 'The table changed in another session.' using errcode = '40001';
      end if;
      raise exception 'Table not found.' using errcode = 'P0002';
    end if;
  end if;
  return to_jsonb(saved);
end;
$$;

create or replace function public.costtrack_api_delete_restaurant_table(
  actor_user_id uuid,
  table_id_value text,
  expected_updated_at timestamptz
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  deleted public.restaurant_tables%rowtype;
begin
  perform public.costtrack_api_require_staff(
    actor_user_id,
    array['Administrator', 'Manager']
  );
  delete from public.restaurant_tables as restaurant_table
  where restaurant_table.id = table_id_value
    and restaurant_table.updated_at = expected_updated_at
  returning restaurant_table.* into deleted;
  if not found then
    if exists (select 1 from public.restaurant_tables where id = table_id_value) then
      raise exception 'The table changed in another session.' using errcode = '40001';
    end if;
    raise exception 'Table not found.' using errcode = 'P0002';
  end if;
  return jsonb_build_object('id', deleted.id, 'deleted', true);
end;
$$;

create or replace function public.costtrack_api_mark_table_clean(
  actor_user_id uuid,
  table_id_value text
)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  updated_table_id text;
begin
  perform public.costtrack_api_require_staff(
    actor_user_id,
    array['Administrator', 'Manager', 'Receptionist']
  );
  update public.restaurant_tables
  set status = 'Available'
  where id = table_id_value
    and status = 'Needs cleaning'
  returning id into updated_table_id;
  if updated_table_id is null then
    raise exception 'This table no longer needs cleaning.' using errcode = '55000';
  end if;
  return true;
end;
$$;

create or replace function public.costtrack_api_pos_resolve_stale_booking(
  actor_user_id uuid,
  reservation_id_value text,
  outcome_value text,
  reason_value text,
  confirm_no_meal_value boolean,
  deposit_action_value text,
  deposit_reason_value text,
  idempotency_key_value text
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  perform public.costtrack_api_require_staff(
    actor_user_id,
    array['Administrator', 'Manager']
  );
  return public.pos_resolve_stale_booking(
    reservation_id_value,
    outcome_value,
    reason_value,
    confirm_no_meal_value,
    deposit_action_value,
    deposit_reason_value,
    idempotency_key_value
  );
end;
$$;

revoke all on function public.costtrack_api_save_reservation(uuid, jsonb, timestamptz)
  from public, anon, authenticated;
revoke all on function public.enforce_unique_guest_reservation()
  from public, anon, authenticated;
revoke all on function public.enforce_unique_restaurant_table_id()
  from public, anon, authenticated;
revoke all on function public.costtrack_api_delete_reservation(uuid, text, timestamptz)
  from public, anon, authenticated;
revoke all on function public.costtrack_api_save_restaurant_table(uuid, jsonb, timestamptz)
  from public, anon, authenticated;
revoke all on function public.costtrack_api_delete_restaurant_table(uuid, text, timestamptz)
  from public, anon, authenticated;
revoke all on function public.costtrack_api_mark_table_clean(uuid, text)
  from public, anon, authenticated;
revoke all on function public.costtrack_api_pos_resolve_stale_booking(
  uuid, text, text, text, boolean, text, text, text
) from public, anon, authenticated;

grant execute on function public.costtrack_api_save_reservation(uuid, jsonb, timestamptz)
  to service_role;
grant execute on function public.costtrack_api_delete_reservation(uuid, text, timestamptz)
  to service_role;
grant execute on function public.costtrack_api_save_restaurant_table(uuid, jsonb, timestamptz)
  to service_role;
grant execute on function public.costtrack_api_delete_restaurant_table(uuid, text, timestamptz)
  to service_role;
grant execute on function public.costtrack_api_mark_table_clean(uuid, text)
  to service_role;
grant execute on function public.costtrack_api_pos_resolve_stale_booking(
  uuid, text, text, text, boolean, text, text, text
) to service_role;

revoke all on function public.pos_resolve_stale_booking(
  text, text, text, boolean, text, text, text
) from public, anon, authenticated;
grant execute on function public.pos_resolve_stale_booking(
  text, text, text, boolean, text, text, text
) to service_role;

revoke all on function public.costtrack_mark_table_clean(text)
  from public, anon, authenticated;

revoke insert, update, delete, truncate, references, trigger
  on public.reservations, public.restaurant_tables
  from public, anon, authenticated;

commit;

-- Acceptance checks for 068_reservation_table_api_gateway.sql.
-- Run as the database owner after migrations 065-067 and reservation/table workflow migrations.

do $$
declare
  wrapper_signature text;
  table_name text;
  privilege_name text;
begin
  if to_regprocedure('public.costtrack_api_require_staff(uuid,text[])') is null
     or to_regprocedure('public.pos_resolve_stale_booking(text,text,text,boolean,text,text,text)') is null
     or to_regprocedure('public.reservation_time_to_minutes(text)') is null
     or to_regprocedure('public.reservation_time_within_open_hours(text)') is null then
    raise exception 'Apply the staff, stale-booking, and table workflow prerequisites first.';
  end if;

  foreach wrapper_signature in array array[
    'public.costtrack_api_save_reservation(uuid,jsonb,timestamptz)',
    'public.costtrack_api_delete_reservation(uuid,text,timestamptz)',
    'public.costtrack_api_save_restaurant_table(uuid,jsonb,timestamptz)',
    'public.costtrack_api_delete_restaurant_table(uuid,text,timestamptz)',
    'public.costtrack_api_mark_table_clean(uuid,text)',
    'public.costtrack_api_pos_resolve_stale_booking(uuid,text,text,text,boolean,text,text,text)'
  ]
  loop
    if to_regprocedure(wrapper_signature) is null then
      raise exception 'Required reservation/table API wrapper is missing: %', wrapper_signature;
    end if;
    if has_function_privilege('anon', wrapper_signature, 'execute')
      or has_function_privilege('authenticated', wrapper_signature, 'execute') then
      raise exception 'Browser roles must not execute reservation/table API wrappers: %', wrapper_signature;
    end if;
    if not has_function_privilege('service_role', wrapper_signature, 'execute') then
      raise exception 'The server role cannot execute reservation/table API wrapper: %', wrapper_signature;
    end if;
  end loop;

  if has_function_privilege(
    'authenticated',
    'public.pos_resolve_stale_booking(text,text,text,boolean,text,text,text)',
    'execute'
  ) or has_function_privilege(
    'anon',
    'public.pos_resolve_stale_booking(text,text,text,boolean,text,text,text)',
    'execute'
  ) then
    raise exception 'Browser roles must not call stale-booking resolution directly.';
  end if;
  if not has_function_privilege(
    'service_role',
    'public.pos_resolve_stale_booking(text,text,text,boolean,text,text,text)',
    'execute'
  ) then
    raise exception 'The service role cannot call the stale-booking transaction.';
  end if;

  if has_function_privilege('authenticated', 'public.costtrack_mark_table_clean(text)', 'execute')
     or has_function_privilege('anon', 'public.costtrack_mark_table_clean(text)', 'execute') then
    raise exception 'Browser roles must not call the legacy table-cleaning RPC directly.';
  end if;

  if has_function_privilege('anon', 'public.public_create_reservation(jsonb)', 'execute')
     or has_function_privilege('authenticated', 'public.public_create_reservation(jsonb)', 'execute')
     or not has_function_privilege('service_role', 'public.public_create_reservation(jsonb)', 'execute') then
    raise exception 'Turnstile-protected public reservation creation must remain service-role-only.';
  end if;

  foreach table_name in array array['reservations', 'restaurant_tables']
  loop
    foreach privilege_name in array array[
      'insert', 'update', 'delete', 'truncate', 'references', 'trigger'
    ]
    loop
      if has_table_privilege('anon', 'public.' || table_name, privilege_name)
        or has_table_privilege('authenticated', 'public.' || table_name, privilege_name) then
        raise exception 'Browser roles must not have % on public.%', privilege_name, table_name;
      end if;
    end loop;
  end loop;

  if not has_table_privilege('authenticated', 'public.reservations', 'select')
     or not has_table_privilege('authenticated', 'public.restaurant_tables', 'select') then
    raise exception 'Existing authenticated reservation/table read access must remain available.';
  end if;

  if not exists (
    select 1
    from pg_trigger
    where tgrelid = 'public.reservations'::regclass
      and tgname = 'enforce_reservation_capacity'
      and not tgisinternal
  ) or not exists (
    select 1
    from pg_trigger
    where tgrelid = 'public.reservations'::regclass
      and tgname = 'enforce_reservation_table_overlap'
      and not tgisinternal
  ) or not exists (
    select 1
    from pg_trigger
    where tgrelid = 'public.reservations'::regclass
      and tgname = 'enforce_unique_guest_reservation'
      and not tgisinternal
  ) then
    raise exception 'Reservation capacity, overlap, and duplicate guards must all be installed.';
  end if;
end;
$$;

begin;

create or replace function public.costtrack_api_assert_notification_keys(
  actor_user_id uuid,
  notification_keys text[],
  require_unresolved boolean
)
returns void
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  role_value text := public.current_app_role();
  key_value text;
  exists_value boolean;
begin
  if auth.uid() is distinct from actor_user_id then
    raise exception 'Notification actor context does not match the authenticated staff member.'
      using errcode = '42501';
  end if;
  if coalesce(cardinality(notification_keys), 0) < 1
     or cardinality(notification_keys) > 500 then
    raise exception 'Submit between 1 and 500 notification keys.'
      using errcode = '22023';
  end if;
  if exists (
    select 1
    from unnest(notification_keys) as supplied(notification_key)
    where nullif(btrim(supplied.notification_key), '') is null
       or length(btrim(supplied.notification_key)) > 300
  ) then
    raise exception 'A notification key is empty or too long.'
      using errcode = '22023';
  end if;

  for key_value in
    select distinct btrim(supplied.notification_key)
    from unnest(notification_keys) as supplied(notification_key)
  loop
    exists_value := false;

    if left(key_value, 7) = 'system:' then
      select exists (
        select 1
        from public.notifications as notification
        where notification.id::text = substring(key_value from 8)
          and role_value = any(notification.target_roles)
          and (not require_unresolved or not notification.is_resolved)
      ) into exists_value;
    elsif left(key_value, 4) = 'pos:' then
      select exists (
        select 1
        from public.pos_notifications as notification
        where notification.id = substring(key_value from 5)
          and notification.target_role = role_value
          and role_value in ('Administrator', 'Manager')
      ) into exists_value;
    elsif left(key_value, 6) = 'stock:' then
      select exists (
        select 1
        from public.ingredients as ingredient
        where ingredient.id = substring(key_value from 7)
          and ingredient.stock <= ingredient.minimum
          and (
            role_value in ('Administrator', 'Manager', 'Inventory Clerk')
            or (role_value = 'Chef / Kitchen Staff' and ingredient.stock <= 0)
          )
      ) or exists (
        select 1
        from public.notifications as notification
        where notification.dedupe_key = key_value
          and role_value = any(notification.target_roles)
          and (not require_unresolved or not notification.is_resolved)
      ) into exists_value;
    elsif left(key_value, 7) = 'expiry:' then
      select exists (
        select 1
        from public.inventory_batches as batch
        where batch.id::text = substring(key_value from 8)
          and batch.quantity_remaining > 0
          and batch.status not in ('Depleted', 'Voided')
          and batch.expiration_date <= public.pos_business_date() + 3
          and role_value in ('Administrator', 'Manager', 'Inventory Clerk')
      ) or exists (
        select 1
        from public.notifications as notification
        where notification.dedupe_key = key_value
          and role_value = any(notification.target_roles)
          and (not require_unresolved or not notification.is_resolved)
      ) into exists_value;
    elsif left(key_value, 12) = 'reservation:' then
      select exists (
        select 1
        from public.reservations as reservation
        where role_value in ('Administrator', 'Manager', 'Receptionist')
          and (
            (
              key_value = 'reservation:' || reservation.id
              and reservation.status = 'Pending'
              and reservation.reservation_date >= public.pos_business_date()
            )
            or (
              key_value = 'reservation:' || reservation.id || ':' || reservation.status
              and reservation.status in (
                'Confirmed', 'Cancelled', 'Completed', 'No-show', 'Seated'
              )
            )
          )
      ) into exists_value;
    elsif left(key_value, 11) = 'unresolved:' then
      select exists (
        select 1
        from public.pos_list_unresolved_stale_bookings() as booking
        where booking.reservation_id = substring(key_value from 12)
          and role_value in ('Administrator', 'Manager', 'Receptionist')
      ) into exists_value;
    end if;

    if not exists_value then
      raise exception 'Notification not found.'
        using errcode = 'P0002';
    end if;
  end loop;
end;
$$;

create or replace function public.costtrack_api_notification_read_keys(
  actor_user_id uuid
)
returns text[]
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  perform public.costtrack_api_require_staff(
    actor_user_id,
    array[
      'Administrator', 'Manager', 'Receptionist', 'Inventory Clerk',
      'Chef / Kitchen Staff'
    ]
  );
  return public.costtrack_notification_read_keys();
end;
$$;

create or replace function public.costtrack_api_notification_resolved_keys(
  actor_user_id uuid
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
  return public.costtrack_notification_resolved_keys();
end;
$$;

create or replace function public.costtrack_api_mark_notifications_read(
  actor_user_id uuid,
  notification_keys text[]
)
returns integer
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  perform public.costtrack_api_require_staff(
    actor_user_id,
    array[
      'Administrator', 'Manager', 'Receptionist', 'Inventory Clerk',
      'Chef / Kitchen Staff'
    ]
  );
  perform public.costtrack_api_assert_notification_keys(
    actor_user_id,
    notification_keys,
    false
  );
  return public.costtrack_mark_notifications_read(notification_keys);
end;
$$;

create or replace function public.costtrack_api_mark_notifications_unread(
  actor_user_id uuid,
  notification_keys text[]
)
returns integer
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  perform public.costtrack_api_require_staff(
    actor_user_id,
    array[
      'Administrator', 'Manager', 'Receptionist', 'Inventory Clerk',
      'Chef / Kitchen Staff'
    ]
  );
  perform public.costtrack_api_assert_notification_keys(
    actor_user_id,
    notification_keys,
    false
  );
  return public.costtrack_mark_notifications_unread(notification_keys);
end;
$$;

create or replace function public.costtrack_api_resolve_notifications(
  actor_user_id uuid,
  notification_keys text[]
)
returns integer
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  perform public.costtrack_api_require_staff(
    actor_user_id,
    array['Administrator', 'Manager']
  );
  perform public.costtrack_api_assert_notification_keys(
    actor_user_id,
    notification_keys,
    true
  );
  return public.costtrack_resolve_notifications(notification_keys);
end;
$$;

create or replace function public.costtrack_api_refresh_pos_notifications(
  actor_user_id uuid
)
returns integer
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  perform public.costtrack_api_require_staff(
    actor_user_id,
    array['Administrator', 'Manager']
  );
  return public.pos_refresh_notifications();
end;
$$;

create or replace function public.costtrack_api_update_profile_role(
  actor_user_id uuid,
  target_user_id uuid,
  new_role text,
  reason text
)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  perform public.costtrack_api_require_staff(actor_user_id, array['Administrator']);
  return public.costtrack_update_profile_role(target_user_id, new_role, reason);
end;
$$;

create or replace function public.costtrack_api_update_pos_setting(
  actor_user_id uuid,
  setting_key_value text,
  setting_value_value text
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  setting_number numeric;
  saved_setting public.pos_settings%rowtype;
begin
  perform public.costtrack_api_require_staff(actor_user_id, array['Administrator']);

  if setting_key_value is null
     or setting_key_value not in (
       'pos_max_shift_hours',
       'pos_extra_pax_rate',
       'pos_service_charge_mode',
       'pos_service_charge_percent',
       'pos_service_charge_per_head',
       'business_event_large_sale_threshold',
       'business_event_daily_waste_count_threshold',
       'business_event_production_delay_minutes'
     )
     or setting_value_value is null then
    raise exception 'An editable POS setting and value are required.'
      using errcode = '22023';
  end if;

  if setting_key_value = 'pos_service_charge_mode' then
    if setting_value_value not in ('none', 'percent', 'per_head') then
      raise exception 'The service-charge mode is invalid.'
        using errcode = '22023';
    end if;
  else
    if setting_value_value !~ '^(0|[1-9][0-9]*)([.][0-9]{1,2})?$' then
      raise exception 'The POS setting value has an invalid number format.'
        using errcode = '22023';
    end if;
    setting_number := setting_value_value::numeric;

    if (setting_key_value = 'pos_max_shift_hours'
        and (setting_value_value !~ '^[0-9]+$' or setting_number not between 1 and 72))
       or (setting_key_value = 'pos_extra_pax_rate'
        and setting_number not between 0 and 1000000)
       or (setting_key_value = 'pos_service_charge_percent'
        and setting_number not between 0 and 100)
       or (setting_key_value = 'pos_service_charge_per_head'
        and setting_number not between 0 and 10000)
       or (setting_key_value = 'business_event_large_sale_threshold'
        and setting_number not between 1 and 1000000)
       or (setting_key_value = 'business_event_daily_waste_count_threshold'
        and (setting_value_value !~ '^[0-9]+$' or setting_number not between 1 and 1000))
       or (setting_key_value = 'business_event_production_delay_minutes'
        and (setting_value_value !~ '^[0-9]+$' or setting_number not between 1 and 1440)) then
      raise exception 'The POS setting value is outside its allowed range.'
        using errcode = '22023';
    end if;
  end if;

  update public.pos_settings
  set setting_value = setting_value_value,
      updated_at = clock_timestamp()
  where setting_key = setting_key_value
  returning * into saved_setting;

  if not found then
    raise exception 'The POS setting was not found.'
      using errcode = 'P0002';
  end if;

  return jsonb_build_object(
    'id', saved_setting.id,
    'setting_key', saved_setting.setting_key,
    'setting_value', saved_setting.setting_value,
    'setting_type', saved_setting.setting_type,
    'description', saved_setting.description,
    'is_system', saved_setting.is_system,
    'updated_at', saved_setting.updated_at
  );
end;
$$;

revoke all on function public.costtrack_api_assert_notification_keys(uuid, text[], boolean)
  from public, anon, authenticated, service_role;
revoke all on function public.costtrack_notification_read_keys()
  from public, anon, authenticated, service_role;
revoke all on function public.costtrack_notification_resolved_keys()
  from public, anon, authenticated, service_role;
revoke all on function public.costtrack_mark_notifications_read(text[])
  from public, anon, authenticated, service_role;
revoke all on function public.costtrack_mark_notifications_unread(text[])
  from public, anon, authenticated, service_role;
revoke all on function public.costtrack_resolve_notifications(text[])
  from public, anon, authenticated, service_role;
revoke all on function public.pos_refresh_notifications()
  from public, anon, authenticated, service_role;
revoke all on function public.pos_mark_notification_read(text)
  from public, anon, authenticated, service_role;
revoke all on function public.costtrack_update_profile_role(uuid, text, text)
  from public, anon, authenticated, service_role;
revoke all on function public.costtrack_api_update_pos_setting(uuid, text, text)
  from public, anon, authenticated, service_role;

revoke all on function public.costtrack_api_notification_read_keys(uuid)
  from public, anon, authenticated;
revoke all on function public.costtrack_api_notification_resolved_keys(uuid)
  from public, anon, authenticated;
revoke all on function public.costtrack_api_mark_notifications_read(uuid, text[])
  from public, anon, authenticated;
revoke all on function public.costtrack_api_mark_notifications_unread(uuid, text[])
  from public, anon, authenticated;
revoke all on function public.costtrack_api_resolve_notifications(uuid, text[])
  from public, anon, authenticated;
revoke all on function public.costtrack_api_refresh_pos_notifications(uuid)
  from public, anon, authenticated;
revoke all on function public.costtrack_api_update_profile_role(uuid, uuid, text, text)
  from public, anon, authenticated;
revoke all on function public.costtrack_api_update_pos_setting(uuid, text, text)
  from public, anon, authenticated;
grant execute on function public.costtrack_api_notification_read_keys(uuid)
  to service_role;
grant execute on function public.costtrack_api_notification_resolved_keys(uuid)
  to service_role;
grant execute on function public.costtrack_api_mark_notifications_read(uuid, text[])
  to service_role;
grant execute on function public.costtrack_api_mark_notifications_unread(uuid, text[])
  to service_role;
grant execute on function public.costtrack_api_resolve_notifications(uuid, text[])
  to service_role;
grant execute on function public.costtrack_api_refresh_pos_notifications(uuid)
  to service_role;
grant execute on function public.costtrack_api_update_profile_role(uuid, uuid, text, text)
  to service_role;
grant execute on function public.costtrack_api_update_pos_setting(uuid, text, text)
  to service_role;

revoke insert, update, delete on table public.pos_settings from public, anon, authenticated;

drop policy if exists verification_evidence_admin_insert on storage.objects;
drop policy if exists verification_evidence_admin_update on storage.objects;
drop policy if exists verification_evidence_admin_delete on storage.objects;
drop policy if exists verification_evidence_api_insert_only on storage.objects;
drop policy if exists verification_evidence_api_update_only on storage.objects;
drop policy if exists verification_evidence_api_delete_only on storage.objects;

create policy verification_evidence_api_insert_only
  on storage.objects as restrictive for insert to public
  with check (bucket_id <> 'verification-evidence');
create policy verification_evidence_api_update_only
  on storage.objects as restrictive for update to public
  using (bucket_id <> 'verification-evidence')
  with check (bucket_id <> 'verification-evidence');
create policy verification_evidence_api_delete_only
  on storage.objects as restrictive for delete to public
  using (bucket_id <> 'verification-evidence');

commit;

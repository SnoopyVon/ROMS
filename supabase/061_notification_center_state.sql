begin;

alter table public.notification_read_states
  add column if not exists resolved_at timestamptz,
  add column if not exists resolved_by uuid references auth.users (id) on delete set null;

create or replace function public.costtrack_notification_resolved_keys()
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, public
as $$
declare
  role_value text;
begin
  role_value := public.current_app_role();
  if role_value not in ('Administrator', 'Manager') then
    raise exception 'Only Administrators and Managers may view resolved notification state.'
      using errcode = '42501';
  end if;

  return coalesce((
    select jsonb_agg(jsonb_build_object(
      'key', state.notification_key,
      'resolvedAt', state.resolved_at
    ) order by state.resolved_at desc)
    from public.notification_read_states as state
    where state.target_role = role_value
      and state.resolved_at is not null
  ), '[]'::jsonb);
end;
$$;

create or replace function public.costtrack_mark_notifications_unread(
  p_notification_keys text[]
)
returns integer
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  role_value text;
  normalized_keys text[];
  pos_count integer := 0;
begin
  if not public.has_app_role(array[
    'Administrator', 'Manager', 'Receptionist', 'Inventory Clerk',
    'Chef / Kitchen Staff'
  ]) then
    raise exception 'Your role cannot mark notifications unread.'
      using errcode = '42501';
  end if;
  role_value := public.current_app_role();

  select coalesce(
    array_agg(distinct nullif(btrim(keys.notification_key), ''))
      filter (where nullif(btrim(keys.notification_key), '') is not null),
    array[]::text[]
  )
  into normalized_keys
  from unnest(coalesce(p_notification_keys, array[]::text[])) as keys(notification_key);

  delete from public.notification_read_states
  where target_role = role_value
    and notification_key = any(normalized_keys);

  if role_value in ('Administrator', 'Manager') then
    update public.pos_notifications
    set read_at = null
    where target_role = role_value
      and ('pos:' || id) = any(normalized_keys);
    get diagnostics pos_count = row_count;
  end if;

  return pos_count + cardinality(normalized_keys);
end;
$$;

create or replace function public.costtrack_resolve_notifications(
  p_notification_keys text[]
)
returns integer
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  role_value text;
  normalized_keys text[];
  resolved_count integer := 0;
  notification_ids text[];
  state_count integer := 0;
begin
  role_value := public.current_app_role();
  if role_value not in ('Administrator', 'Manager') then
    raise exception 'Only Administrators and Managers may resolve notifications.'
      using errcode = '42501';
  end if;

  select coalesce(
    array_agg(distinct nullif(btrim(keys.notification_key), ''))
      filter (where nullif(btrim(keys.notification_key), '') is not null),
    array[]::text[]
  )
  into normalized_keys
  from unnest(coalesce(p_notification_keys, array[]::text[])) as keys(notification_key);

  select coalesce(array_agg(distinct substring(key from 8)), array[]::text[])
  into notification_ids
  from unnest(normalized_keys) as keys(key)
  where left(key, 7) = 'system:';

  update public.notifications
  set is_resolved = true,
      resolved_at = clock_timestamp()
  where (id::text = any(notification_ids) or dedupe_key = any(normalized_keys))
    and role_value = any(target_roles)
    and not is_resolved;
  get diagnostics resolved_count = row_count;

  insert into public.notification_read_states (
    target_role, notification_key, read_by, resolved_at, resolved_by
  )
  select role_value, key, auth.uid(), clock_timestamp(), auth.uid()
  from unnest(normalized_keys) as keys(key)
  on conflict (target_role, notification_key)
  do update set
    resolved_at = clock_timestamp(),
    resolved_by = auth.uid();
  get diagnostics state_count = row_count;
  return resolved_count + state_count;
end;
$$;

revoke all on function public.costtrack_notification_resolved_keys()
  from public, anon, authenticated;
revoke all on function public.costtrack_mark_notifications_unread(text[])
  from public, anon, authenticated;
revoke all on function public.costtrack_resolve_notifications(text[])
  from public, anon, authenticated;

grant execute on function public.costtrack_notification_resolved_keys() to authenticated;
grant execute on function public.costtrack_mark_notifications_unread(text[]) to authenticated;
grant execute on function public.costtrack_resolve_notifications(text[]) to authenticated;

commit;

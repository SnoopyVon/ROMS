do $$
declare
  function_signature text;
begin
  foreach function_signature in array array[
    'public.costtrack_notification_read_keys()',
    'public.costtrack_notification_resolved_keys()',
    'public.costtrack_mark_notifications_read(text[])',
    'public.costtrack_mark_notifications_unread(text[])',
    'public.costtrack_resolve_notifications(text[])',
    'public.pos_refresh_notifications()',
    'public.pos_mark_notification_read(text)',
    'public.costtrack_update_profile_role(uuid,text,text)'
  ] loop
    if has_function_privilege('authenticated', function_signature, 'execute') then
      raise exception 'FAIL: authenticated can still execute %.', function_signature;
    end if;
  end loop;

  foreach function_signature in array array[
    'public.costtrack_api_notification_read_keys(uuid)',
    'public.costtrack_api_notification_resolved_keys(uuid)',
    'public.costtrack_api_mark_notifications_read(uuid,text[])',
    'public.costtrack_api_mark_notifications_unread(uuid,text[])',
    'public.costtrack_api_resolve_notifications(uuid,text[])',
    'public.costtrack_api_refresh_pos_notifications(uuid)',
    'public.costtrack_api_update_profile_role(uuid,uuid,text,text)',
    'public.costtrack_api_update_pos_setting(uuid,text,text)'
  ] loop
    if has_function_privilege('authenticated', function_signature, 'execute')
      or not has_function_privilege('service_role', function_signature, 'execute') then
      raise exception 'FAIL: API gateway privilege boundary is incorrect for %.', function_signature;
    end if;
  end loop;

  if has_table_privilege('anon', 'public.pos_settings', 'INSERT')
     or has_table_privilege('anon', 'public.pos_settings', 'UPDATE')
     or has_table_privilege('anon', 'public.pos_settings', 'DELETE')
     or has_table_privilege('authenticated', 'public.pos_settings', 'INSERT')
     or has_table_privilege('authenticated', 'public.pos_settings', 'UPDATE')
     or has_table_privilege('authenticated', 'public.pos_settings', 'DELETE') then
    raise exception 'FAIL: browser roles can still write POS settings directly.';
  end if;

  if not exists (
    select 1 from pg_policies
    where schemaname = 'storage'
      and tablename = 'objects'
      and policyname = 'verification_evidence_api_insert_only'
      and permissive = 'RESTRICTIVE'
  ) or not exists (
    select 1 from pg_policies
    where schemaname = 'storage'
      and tablename = 'objects'
      and policyname = 'verification_evidence_api_update_only'
      and permissive = 'RESTRICTIVE'
  ) or not exists (
    select 1 from pg_policies
    where schemaname = 'storage'
      and tablename = 'objects'
      and policyname = 'verification_evidence_api_delete_only'
      and permissive = 'RESTRICTIVE'
  ) then
    raise exception 'FAIL: verification evidence Storage writes are not backend-only.';
  end if;

  raise notice 'PASS: notification, role, and verification evidence mutations are gateway-only.';
end;
$$;

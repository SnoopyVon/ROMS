begin;

do $$
declare
  actor_id_value uuid;
  notification_id_value uuid;
  duplicate_id_value uuid;
  event_key_value text := 'acceptance:business-event:' || gen_random_uuid()::text;
  notification_row public.notifications%rowtype;
  expected_trigger_names text[] := array[
    'business_events_inventory_threshold',
    'business_events_reservation_status',
    'business_events_production_started',
    'business_events_production_completed',
    'business_events_pos_bill_closed',
    'business_events_pos_shift_opened',
    'business_events_pos_shift_closed',
    'business_events_waste_logs',
    'business_events_prepared_food_waste'
  ];
  trigger_count integer;
begin
  if to_regprocedure('public.costtrack_record_business_event(text,text,text,text[],text,text,text,uuid)') is null
     or to_regprocedure('public.costtrack_check_production_delay_events()') is null then
    raise exception 'FAIL: Business-event functions are missing.';
  end if;

  select count(*) into trigger_count
  from pg_catalog.pg_trigger
  where tgname = any (expected_trigger_names)
    and not tgisinternal;
  if trigger_count <> cardinality(expected_trigger_names) then
    raise exception 'FAIL: One or more business-event triggers are missing.';
  end if;

  if not exists (
    select 1
    from cron.job
    where jobname = 'costtrack-production-delay-events'
      and schedule = '*/5 * * * *'
  ) then
    raise exception 'FAIL: Production-delay cron schedule is missing.';
  end if;

  select id into actor_id_value
  from public.profiles
  where account_status = 'Active'
  order by case role when 'Administrator' then 0 else 1 end
  limit 1;
  if actor_id_value is null then
    raise exception 'An active profile is required for business-event acceptance.';
  end if;
  perform set_config('request.jwt.claim.sub', actor_id_value::text, true);

  notification_id_value := public.costtrack_record_business_event(
    'low-stock-alert',
    'warning',
    'Acceptance fixture low-stock alert.',
    array['Administrator', 'Manager', 'Inventory Clerk'],
    'ingredient',
    'acceptance-ingredient',
    event_key_value,
    actor_id_value
  );
  if notification_id_value is null then
    raise exception 'FAIL: Business-event notification was not stored.';
  end if;

  select * into notification_row
  from public.notifications
  where id = notification_id_value;
  if notification_row.type <> 'low-stock-alert'
     or notification_row.target_roles <> array['Administrator', 'Manager', 'Inventory Clerk']
     or notification_row.reference_id <> 'acceptance-ingredient'
     or notification_row.created_by <> actor_id_value then
    raise exception 'FAIL: Business-event notification metadata is incorrect.';
  end if;

  duplicate_id_value := public.costtrack_record_business_event(
    'low-stock-alert',
    'warning',
    'Duplicate acceptance fixture.',
    array['Administrator', 'Manager', 'Inventory Clerk'],
    'ingredient',
    'acceptance-ingredient',
    event_key_value,
    actor_id_value
  );
  if duplicate_id_value is not null then
    raise exception 'FAIL: Duplicate event deduplication did not work.';
  end if;
end;
$$;

rollback;

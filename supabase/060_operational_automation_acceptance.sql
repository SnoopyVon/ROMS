begin;

do $$
declare
  business_date_value date :=
    (clock_timestamp() at time zone 'Asia/Manila')::date;
  test_prefix text := 'phase5-acceptance-' || gen_random_uuid()::text;
  reservation_id_value text;
  ingredient_id_value text;
  expiring_three_day_id uuid := gen_random_uuid();
  expiring_tomorrow_id uuid := gen_random_uuid();
  expired_batch_id uuid := gen_random_uuid();
  shift_id_value text;
  production_batch_id_value text;
  production_recipe_id_value text;
  production_batch_number integer;
  previous_waste_threshold text;
  previous_shift_threshold text;
  event_count integer;
  routing_row record;
  expected_events text[] := array[
    'reservation-reminder', 'inventory-expiring', 'inventory-expired',
    'low-stock-reminder', 'shift-overdue', 'shift-requires-attention',
    'production-delay-alert', 'production-target-warning',
    'waste-warning', 'high-waste-pattern'
  ];
  event_type_value text;
begin
  perform pg_advisory_xact_lock(
    hashtextextended('costtrack-operational-automations', 0)
  );

  if to_regprocedure('public.costtrack_run_operational_automations()') is null
     or to_regprocedure('public.costtrack_run_reservation_reminders()') is null
     or to_regprocedure('public.costtrack_run_inventory_automations()') is null
     or to_regprocedure('public.costtrack_run_shift_automations()') is null
     or to_regprocedure('public.costtrack_run_production_automations()') is null
     or to_regprocedure('public.costtrack_run_waste_automations()') is null then
    raise exception 'FAIL: One or more Phase 5 automation functions are missing.';
  end if;

  if not exists (
    select 1 from cron.job
    where jobname = 'costtrack-operational-automations'
      and schedule = '*/15 * * * *'
  ) then
    raise exception 'FAIL: The 15-minute operational automation job is missing.';
  end if;

  select setting_value into previous_waste_threshold
  from public.pos_settings
  where setting_key = 'business_event_daily_waste_count_threshold';
  if previous_waste_threshold is null then
    raise exception 'A configured daily waste threshold is required.';
  end if;
  update public.pos_settings
  set setting_value = '1'
  where setting_key = 'business_event_daily_waste_count_threshold';
  select setting_value into previous_shift_threshold
  from public.pos_settings
  where setting_key = 'pos_max_shift_hours';
  if previous_shift_threshold is null then
    raise exception 'A configured maximum shift duration is required.';
  end if;
  update public.pos_settings
  set setting_value = '1'
  where setting_key = 'pos_max_shift_hours';

  reservation_id_value := test_prefix || '-reservation';
  insert into public.reservations (
    id, name, email, reservation_date, reservation_time, guests,
    type, adults, senior_pwd_count, children, source, status
  ) values (
    reservation_id_value, 'Phase 5 Acceptance', 'phase5@example.invalid',
    business_date_value + 1, '11:00 AM', 2, 'Reservation',
    2, 0, 0, 'Phone', 'Pending'
  );

  ingredient_id_value := test_prefix || '-ingredient';
  insert into public.ingredients (
    id, name, category, unit, cost, stock, minimum, track_expiry
  ) values (
    ingredient_id_value, 'Phase 5 Acceptance Ingredient', 'Acceptance',
    'pc', 1, 1, 5, true
  );

  insert into public.inventory_batches (
    id, batch_code, product_id, quantity_received, quantity_remaining,
    unit_cost, received_date, expiration_date, status
  ) values
    (
      expiring_three_day_id, test_prefix || '-three-days', ingredient_id_value,
      1, 1, 1, business_date_value - 10, business_date_value + 3, 'Active'
    ),
    (
      expiring_tomorrow_id, test_prefix || '-tomorrow', ingredient_id_value,
      1, 1, 1, business_date_value - 10, business_date_value + 1, 'Active'
    ),
    (
      expired_batch_id, test_prefix || '-expired', ingredient_id_value,
      1, 1, 1, business_date_value - 10, business_date_value - 1, 'Active'
    );

  shift_id_value := test_prefix || '-shift';
  insert into public.pos_shifts (id, shift_code, opened_by, opened_at, status)
  values (
    shift_id_value, test_prefix || '-shift-code', gen_random_uuid(),
    clock_timestamp() - interval '36 hours', 'Open'
  );

  select id into production_recipe_id_value
  from public.recipes
  where is_active
  order by id
  limit 1;
  if production_recipe_id_value is null then
    raise exception 'An active production recipe is required for Phase 5 acceptance.';
  end if;
  select coalesce(max(batch_number), 0) + 1 into production_batch_number
  from public.production_batches
  where recipe_id = production_recipe_id_value
    and service_date = business_date_value - 1;
  production_batch_id_value := test_prefix || '-production';
  insert into public.production_batches (
    id, recipe_id, service_date, batch_number, batch_count, batch_yield,
    expected_covers, prep_target, status, started_at
  ) values (
    production_batch_id_value, production_recipe_id_value,
    business_date_value - 1, production_batch_number, 1, 1,
    1, 1000000, 'Cooking', clock_timestamp() - interval '48 hours'
  );

  insert into public.prepared_food_waste_logs (
    id, dish_name, quantity, reason, waste_date
  )
  select test_prefix || '-waste-' || entry_number,
    'Phase 5 Acceptance Dish', 1, 'Burned',
    business_date_value - ((entry_number - 1) % 7)
  from generate_series(1, 7) as entry_number;

  event_count := public.costtrack_run_operational_automations();
  if event_count < 10 then
    raise exception 'FAIL: The automation run generated only % new notifications.', event_count;
  end if;

  foreach event_type_value in array expected_events
  loop
    if not exists (
      select 1 from public.notifications
      where type = event_type_value
        and dedupe_key like 'automation:%'
    ) then
      raise exception 'FAIL: No notification was generated for automation type %.', event_type_value;
    end if;
  end loop;

  for routing_row in
    select * from (values
      ('reservation-reminder', array['Receptionist', 'Manager']::text[], reservation_id_value),
      ('inventory-expiring', array['Inventory Clerk', 'Manager']::text[], expiring_three_day_id::text),
      ('inventory-expired', array['Inventory Clerk', 'Manager']::text[], expired_batch_id::text),
      ('low-stock-reminder', array['Inventory Clerk', 'Manager']::text[], ingredient_id_value),
      ('shift-overdue', array['Manager', 'Receptionist']::text[], shift_id_value),
      ('shift-requires-attention', array['Manager', 'Receptionist']::text[], shift_id_value),
      ('production-delay-alert', array['Chef / Kitchen Staff', 'Manager']::text[], production_batch_id_value),
      (
        'production-target-warning',
        array['Chef / Kitchen Staff', 'Manager']::text[],
        production_recipe_id_value || ':' || (business_date_value - 1)::text
      ),
      ('waste-warning', array['Manager', 'Chef / Kitchen Staff']::text[], business_date_value::text),
      ('high-waste-pattern', array['Manager', 'Chef / Kitchen Staff']::text[], md5('burned'))
    ) as expected(event_type, target_roles, reference_id)
  loop
    if not exists (
      select 1 from public.notifications
      where type = routing_row.event_type
        and target_roles = routing_row.target_roles
        and reference_id = routing_row.reference_id
        and dedupe_key like 'automation:%'
    ) then
      raise exception 'FAIL: The % event was not routed to its configured roles.',
        routing_row.event_type;
    end if;
  end loop;

  if not exists (
    select 1 from public.notifications
    where type = 'reservation-reminder'
      and reference_id = reservation_id_value
      and target_roles = array['Receptionist', 'Manager']
  ) then
    raise exception 'FAIL: Reservation reminders were not routed to Receptionist and Manager.';
  end if;
  if not exists (
    select 1 from public.notifications
    where type = 'low-stock-reminder'
      and reference_id = ingredient_id_value
      and target_roles = array['Inventory Clerk', 'Manager']
  ) then
    raise exception 'FAIL: Low-stock reminders were not routed to Inventory Clerk and Manager.';
  end if;
  if not exists (
    select 1 from public.notifications
    where type = 'shift-overdue'
      and reference_id = shift_id_value
      and target_roles = array['Manager', 'Receptionist']
  ) or not exists (
    select 1 from public.notifications
    where type = 'shift-requires-attention'
      and reference_id = shift_id_value
      and target_roles = array['Manager', 'Receptionist']
  ) then
    raise exception 'FAIL: Shift alerts were not generated and role-routed.';
  end if;
  if not exists (
    select 1 from public.notifications
    where type = 'production-delay-alert'
      and reference_id = production_batch_id_value
      and target_roles = array['Chef / Kitchen Staff', 'Manager']
  ) or not exists (
    select 1 from public.notifications
    where type = 'production-target-warning'
      and reference_id = production_recipe_id_value || ':' || (business_date_value - 1)::text
      and target_roles = array['Chef / Kitchen Staff', 'Manager']
  ) then
    raise exception 'FAIL: Production alerts were not generated and role-routed.';
  end if;
  if not exists (
    select 1 from public.notifications
    where type = 'inventory-expiring'
      and reference_id = expiring_three_day_id::text
  ) or not exists (
    select 1 from public.notifications
    where type = 'inventory-expiring'
      and reference_id = expiring_tomorrow_id::text
  ) or not exists (
    select 1 from public.notifications
    where type = 'inventory-expired'
      and reference_id = expired_batch_id::text
  ) then
    raise exception 'FAIL: Inventory expiration reminders were not generated.';
  end if;
  if not exists (
    select 1 from public.notifications
    where type = 'waste-warning'
      and reference_type = 'waste_day'
      and reference_id = business_date_value::text
    and dedupe_key = 'automation:waste-warning:daily:' || business_date_value::text
  ) or not exists (
    select 1 from public.notifications
    where type = 'waste-warning'
      and reference_type = 'waste_week'
    and dedupe_key = 'automation:waste-warning:weekly:'
      || date_trunc('week', business_date_value::timestamp)::date::text
  ) or not exists (
    select 1 from public.notifications
    where type = 'high-waste-pattern'
      and reference_type = 'waste_category'
    and dedupe_key = 'automation:high-waste-pattern:'
      || date_trunc('week', business_date_value::timestamp)::date::text
      || ':' || md5('burned')
  ) then
    raise exception 'FAIL: Daily, weekly, or repeated-category waste alerts were not generated.';
  end if;

  event_count := public.costtrack_run_operational_automations();
  if event_count <> 0 then
    raise exception 'FAIL: A repeated automation run bypassed cooldowns (% new notifications).', event_count;
  end if;

  if exists (
    select 1
    from public.notifications
    where dedupe_key like 'automation:%'
    group by dedupe_key
    having count(*) > 1
  ) then
    raise exception 'FAIL: Automation deduplication allowed duplicate keys.';
  end if;
end;
$$;

rollback;

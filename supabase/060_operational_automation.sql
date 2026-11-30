begin;

create extension if not exists pg_cron with schema pg_catalog;

alter table public.notifications
  drop constraint if exists notifications_type_check;

alter table public.notifications
  add constraint notifications_type_check check (type in (
    'Low stock', 'Out of stock', 'Expiring soon', 'Expired',
    'New product request', 'Missing revenue entry',
    'low-stock-alert', 'out-of-stock-alert',
    'reservation-approved', 'reservation-rejected',
    'reservation-cancelled', 'reservation-completed',
    'production-started', 'production-completed',
    'production-delayed', 'production-target-reached',
    'shift-opened', 'shift-closed', 'bill-completed',
    'large-sale-recorded', 'high-waste-alert',
    'reservation-reminder', 'inventory-expiring', 'inventory-expired',
    'low-stock-reminder', 'shift-overdue', 'shift-requires-attention',
    'production-delay-alert', 'production-target-warning',
    'waste-warning', 'high-waste-pattern'
  ));

create index if not exists pos_shifts_opened_at_automation_idx
  on public.pos_shifts (opened_at)
  where status = 'Open';
create index if not exists prepared_food_waste_logs_business_date_reason_idx
  on public.prepared_food_waste_logs (waste_date, reason);
create index if not exists waste_logs_business_date_reason_idx
  on public.waste_logs (waste_date, reason);

create or replace function public.costtrack_record_business_event(
  event_type_value text,
  severity_value text,
  message_value text,
  target_roles_value text[],
  reference_type_value text,
  reference_id_value text,
  dedupe_key_value text,
  actor_id_value uuid default auth.uid()
)
returns uuid
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  notification_id_value uuid;
begin
  if event_type_value not in (
    'low-stock-alert', 'out-of-stock-alert',
    'reservation-approved', 'reservation-rejected',
    'reservation-cancelled', 'reservation-completed',
    'production-started', 'production-completed',
    'production-delayed', 'production-target-reached',
    'shift-opened', 'shift-closed', 'bill-completed',
    'large-sale-recorded', 'high-waste-alert',
    'reservation-reminder', 'inventory-expiring', 'inventory-expired',
    'low-stock-reminder', 'shift-overdue', 'shift-requires-attention',
    'production-delay-alert', 'production-target-warning',
    'waste-warning', 'high-waste-pattern'
  ) then
    raise exception 'Unsupported business event type.'
      using errcode = '22023';
  end if;
  if severity_value not in ('info', 'warning', 'critical')
     or coalesce(array_length(target_roles_value, 1), 0) = 0
     or nullif(btrim(message_value), '') is null
     or nullif(btrim(dedupe_key_value), '') is null then
    raise exception 'Business event metadata is incomplete.'
      using errcode = '22023';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(dedupe_key_value, 0)
  );
  if exists (
    select 1
    from public.notifications as existing
    where existing.dedupe_key = dedupe_key_value
  ) then
    return null;
  end if;

  insert into public.notifications (
    type, severity, message, target_roles, reference_type, reference_id,
    is_read, is_resolved, dedupe_key, created_by
  )
  values (
    event_type_value, severity_value, left(btrim(message_value), 500),
    target_roles_value, reference_type_value, reference_id_value,
    false, false, dedupe_key_value, actor_id_value
  )
  on conflict (dedupe_key) where (not is_resolved) do nothing
  returning id into notification_id_value;

  return notification_id_value;
end;
$$;

create or replace function public.costtrack_run_reservation_reminders()
returns integer
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  business_now timestamp without time zone :=
    pg_catalog.clock_timestamp() at time zone 'Asia/Manila';
  business_date_value date := business_now::date;
  current_minute integer :=
    extract(hour from business_now)::integer * 60
    + extract(minute from business_now)::integer;
  reservation_row record;
  notification_id_value uuid;
  event_count integer := 0;
begin
  for reservation_row in
    select reservation.id, reservation.reservation_date,
      reservation.reservation_time, 'tomorrow'::text as reminder_stage
    from public.reservations as reservation
    where reservation.type = 'Reservation'
      and reservation.status in ('Pending', 'Confirmed')
      and reservation.reservation_date = business_date_value + 1
    union all
    select reservation.id, reservation.reservation_date,
      reservation.reservation_time, 'today'::text
    from public.reservations as reservation
    where reservation.type = 'Reservation'
      and reservation.status in ('Pending', 'Confirmed')
      and reservation.reservation_date = business_date_value
    union all
    select reservation.id, reservation.reservation_date,
      reservation.reservation_time, 'starting-soon'::text
    from public.reservations as reservation
    where reservation.type = 'Reservation'
      and reservation.status in ('Pending', 'Confirmed')
      and reservation.reservation_date = business_date_value
      and public.reservation_time_to_minutes(reservation.reservation_time)
        > current_minute
      and public.reservation_time_to_minutes(reservation.reservation_time)
        <= current_minute + 120
  loop
    notification_id_value := public.costtrack_record_business_event(
      'reservation-reminder',
      case when reservation_row.reminder_stage = 'starting-soon' then 'warning' else 'info' end,
      format(
        'Reservation %s is %s (%s at %s).',
        reservation_row.id,
        replace(reservation_row.reminder_stage, '-', ' '),
        reservation_row.reservation_date,
        reservation_row.reservation_time
      ),
      array['Receptionist', 'Manager'],
      'reservation',
      reservation_row.id,
      format(
        'automation:reservation-reminder:%s:%s:%s',
        reservation_row.id,
        reservation_row.reservation_date,
        reservation_row.reminder_stage
      )
    );
    if notification_id_value is not null then
      event_count := event_count + 1;
    end if;
  end loop;

  update public.notifications as notification
  set is_resolved = true, resolved_at = pg_catalog.clock_timestamp()
  where notification.type = 'reservation-reminder'
    and notification.reference_type = 'reservation'
    and not notification.is_resolved
    and not exists (
      select 1 from public.reservations as reservation
      where reservation.id = notification.reference_id
        and reservation.type = 'Reservation'
        and reservation.status in ('Pending', 'Confirmed')
        and reservation.reservation_date >= business_date_value
    );

  return event_count;
end;
$$;

create or replace function public.costtrack_run_inventory_automations()
returns integer
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  business_date_value date :=
    (pg_catalog.clock_timestamp() at time zone 'Asia/Manila')::date;
  batch_row record;
  ingredient_row record;
  notification_id_value uuid;
  event_count integer := 0;
begin
  for batch_row in
    select batch.id, batch.batch_code, batch.expiration_date, ingredient.name,
      case
        when batch.expiration_date < business_date_value then 'inventory-expired'
        else 'inventory-expiring'
      end as event_type,
      case
        when batch.expiration_date < business_date_value then 'expired'
        when batch.expiration_date = business_date_value + 1 then 'tomorrow'
        else 'in 3 days'
      end as expiry_stage
    from public.inventory_batches as batch
    join public.ingredients as ingredient on ingredient.id = batch.product_id
    where batch.status = 'Active'
      and batch.quantity_remaining > 0
      and batch.expiration_date is not null
      and (
        batch.expiration_date < business_date_value
        or batch.expiration_date = business_date_value + 1
        or batch.expiration_date = business_date_value + 3
      )
  loop
    notification_id_value := public.costtrack_record_business_event(
      batch_row.event_type,
      case when batch_row.event_type = 'inventory-expired' then 'critical' else 'warning' end,
      format(
        '%s batch %s expires %s (%s).',
        batch_row.name,
        batch_row.batch_code,
        batch_row.expiration_date,
        batch_row.expiry_stage
      ),
      array['Inventory Clerk', 'Manager'],
      'inventory_batch',
      batch_row.id::text,
      format(
        'automation:%s:%s:%s',
        batch_row.event_type,
        batch_row.id,
        batch_row.expiration_date
      )
    );
    if notification_id_value is not null then
      event_count := event_count + 1;
    end if;
  end loop;

  for ingredient_row in
    select id, name, stock, minimum, unit
    from public.ingredients
    where stock <= minimum
  loop
    notification_id_value := public.costtrack_record_business_event(
      'low-stock-reminder',
      'warning',
      format(
        '%s remains low at %s %s (minimum %s %s).',
        ingredient_row.name,
        ingredient_row.stock,
        ingredient_row.unit,
        ingredient_row.minimum,
        ingredient_row.unit
      ),
      array['Inventory Clerk', 'Manager'],
      'ingredient',
      ingredient_row.id,
      format(
        'automation:low-stock-reminder:%s:%s',
        ingredient_row.id,
        business_date_value
      )
    );
    if notification_id_value is not null then
      event_count := event_count + 1;
    end if;
  end loop;

  update public.notifications as notification
  set is_resolved = true, resolved_at = pg_catalog.clock_timestamp()
  where notification.type = 'low-stock-reminder'
    and notification.reference_type = 'ingredient'
    and not notification.is_resolved
    and not exists (
      select 1 from public.ingredients as ingredient
      where ingredient.id = notification.reference_id
        and ingredient.stock <= ingredient.minimum
    );

  update public.notifications as notification
  set is_resolved = true, resolved_at = pg_catalog.clock_timestamp()
  where notification.type in ('inventory-expiring', 'inventory-expired')
    and notification.reference_type = 'inventory_batch'
    and not notification.is_resolved
    and not exists (
      select 1
      from public.inventory_batches as batch
      where batch.id::text = notification.reference_id
        and batch.status = 'Active'
        and batch.quantity_remaining > 0
        and batch.expiration_date is not null
        and (
          (notification.type = 'inventory-expired'
            and batch.expiration_date < business_date_value)
          or (notification.type = 'inventory-expiring'
            and batch.expiration_date >= business_date_value)
        )
    );

  return event_count;
end;
$$;

create or replace function public.costtrack_run_shift_automations()
returns integer
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  business_date_value date :=
    (pg_catalog.clock_timestamp() at time zone 'Asia/Manila')::date;
  maximum_shift_hours integer := 12;
  shift_row record;
  notification_id_value uuid;
  event_count integer := 0;
begin
  select setting_value::integer into maximum_shift_hours
  from public.pos_settings
  where setting_key = 'pos_max_shift_hours';
  if not found then
    maximum_shift_hours := 12;
  end if;

  for shift_row in
    select id, shift_code, opened_at,
      (opened_at at time zone 'Asia/Manila')::date < business_date_value as crossed_business_day
    from public.pos_shifts
    where status = 'Open'
      and opened_at <= pg_catalog.clock_timestamp()
        - pg_catalog.make_interval(hours => maximum_shift_hours)
  loop
    notification_id_value := public.costtrack_record_business_event(
      'shift-overdue',
      'warning',
      format(
        'Cashier shift %s has remained open beyond the configured %s-hour limit.',
        shift_row.shift_code,
        maximum_shift_hours
      ),
      array['Manager', 'Receptionist'],
      'pos_shift',
      shift_row.id,
      'automation:shift-overdue:' || shift_row.id
    );
    if notification_id_value is not null then
      event_count := event_count + 1;
    end if;

    if shift_row.crossed_business_day then
      notification_id_value := public.costtrack_record_business_event(
        'shift-requires-attention',
        'critical',
        format('Cashier shift %s is still open after the Manila business date changed.', shift_row.shift_code),
        array['Manager', 'Receptionist'],
        'pos_shift',
        shift_row.id,
        'automation:shift-requires-attention:' || shift_row.id
      );
      if notification_id_value is not null then
        event_count := event_count + 1;
      end if;
    end if;
  end loop;

  update public.notifications as notification
  set is_resolved = true, resolved_at = pg_catalog.clock_timestamp()
  where notification.type in ('shift-overdue', 'shift-requires-attention')
    and notification.reference_type = 'pos_shift'
    and not notification.is_resolved
    and not exists (
      select 1 from public.pos_shifts as shift
      where shift.id = notification.reference_id and shift.status = 'Open'
    );

  return event_count;
end;
$$;

create or replace function public.costtrack_run_production_automations()
returns integer
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  business_date_value date :=
    (pg_catalog.clock_timestamp() at time zone 'Asia/Manila')::date;
  delay_threshold_minutes integer := 60;
  warning_threshold_minutes integer;
  batch_row record;
  target_row record;
  notification_id_value uuid;
  event_count integer := 0;
begin
  select setting_value::integer into delay_threshold_minutes
  from public.pos_settings
  where setting_key = 'business_event_production_delay_minutes';
  if not found then
    delay_threshold_minutes := 60;
  end if;
  warning_threshold_minutes := greatest(1, ceil(delay_threshold_minutes / 2.0)::integer);

  for batch_row in
    select batch.id, batch.batch_number, recipe.name as recipe_name
    from public.production_batches as batch
    join public.recipes as recipe on recipe.id = batch.recipe_id
    where batch.status = 'Cooking'
      and batch.started_at is not null
      and batch.started_at <= pg_catalog.clock_timestamp()
        - pg_catalog.make_interval(mins => warning_threshold_minutes)
  loop
    notification_id_value := public.costtrack_record_business_event(
      'production-delay-alert',
      'warning',
      format(
        '%s production batch #%s is approaching the configured delay threshold.',
        batch_row.recipe_name,
        batch_row.batch_number
      ),
      array['Chef / Kitchen Staff', 'Manager'],
      'production_batch',
      batch_row.id,
      'automation:production-delay-alert:' || batch_row.id
    );
    if notification_id_value is not null then
      event_count := event_count + 1;
    end if;
  end loop;

  for target_row in
    select batch.recipe_id, batch.service_date, recipe.name as recipe_name,
      max(batch.prep_target) as prep_target,
      coalesce(sum(batch.expected_covers) filter (where batch.status = 'Ready'), 0)::integer as ready_covers
    from public.production_batches as batch
    join public.recipes as recipe on recipe.id = batch.recipe_id
    where batch.service_date = business_date_value - 1
    group by batch.recipe_id, batch.service_date, recipe.name
    having coalesce(sum(batch.expected_covers) filter (where batch.status = 'Ready'), 0)
      < max(batch.prep_target)
  loop
    notification_id_value := public.costtrack_record_business_event(
      'production-target-warning',
      'warning',
      format(
        '%s produced %s of %s target covers for %s.',
        target_row.recipe_name,
        target_row.ready_covers,
        target_row.prep_target,
        target_row.service_date
      ),
      array['Chef / Kitchen Staff', 'Manager'],
      'production_recipe_day',
      target_row.recipe_id || ':' || target_row.service_date::text,
      format(
        'automation:production-target-warning:%s:%s',
        target_row.recipe_id,
        target_row.service_date
      )
    );
    if notification_id_value is not null then
      event_count := event_count + 1;
    end if;
  end loop;

  update public.notifications as notification
  set is_resolved = true, resolved_at = pg_catalog.clock_timestamp()
  where notification.type = 'production-delay-alert'
    and notification.reference_type = 'production_batch'
    and not notification.is_resolved
    and not exists (
      select 1 from public.production_batches as batch
      where batch.id = notification.reference_id and batch.status = 'Cooking'
    );

  update public.notifications as notification
  set is_resolved = true, resolved_at = pg_catalog.clock_timestamp()
  where notification.type = 'production-target-warning'
    and notification.reference_type = 'production_recipe_day'
    and not notification.is_resolved
    and exists (
      select 1
      from public.production_batches as batch
      where batch.recipe_id || ':' || batch.service_date::text = notification.reference_id
      group by batch.recipe_id, batch.service_date
      having coalesce(sum(batch.expected_covers) filter (where batch.status = 'Ready'), 0)
        >= max(batch.prep_target)
    );

  return event_count;
end;
$$;

create or replace function public.costtrack_run_waste_automations()
returns integer
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  business_date_value date :=
    (pg_catalog.clock_timestamp() at time zone 'Asia/Manila')::date;
  daily_threshold integer := 5;
  daily_entry_count integer;
  weekly_entry_count integer;
  category_row record;
  notification_id_value uuid;
  event_count integer := 0;
  week_start_value date;
begin
  select setting_value::integer into daily_threshold
  from public.pos_settings
  where setting_key = 'business_event_daily_waste_count_threshold';
  if not found then
    daily_threshold := 5;
  end if;
  week_start_value := date_trunc('week', business_date_value::timestamp)::date;

  select (
    (select count(*) from public.waste_logs where waste_date = business_date_value)
    + (select count(*) from public.prepared_food_waste_logs where waste_date = business_date_value)
  )::integer into daily_entry_count;

  if daily_entry_count >= daily_threshold then
    notification_id_value := public.costtrack_record_business_event(
      'waste-warning',
      'warning',
      format(
        'Daily waste activity reached %s entries (configured threshold: %s).',
        daily_entry_count,
        daily_threshold
      ),
      array['Manager', 'Chef / Kitchen Staff'],
      'waste_day',
      business_date_value::text,
      'automation:waste-warning:daily:' || business_date_value::text
    );
    if notification_id_value is not null then
      event_count := event_count + 1;
    end if;
  end if;

  select (
    (select count(*) from public.waste_logs
      where waste_date between business_date_value - 6 and business_date_value)
    + (select count(*) from public.prepared_food_waste_logs
      where waste_date between business_date_value - 6 and business_date_value)
  )::integer into weekly_entry_count;

  if weekly_entry_count >= daily_threshold * 7 then
    notification_id_value := public.costtrack_record_business_event(
      'waste-warning',
      'warning',
      format(
        'Weekly waste activity reached %s entries (weekly reference: %s).',
        weekly_entry_count,
        daily_threshold * 7
      ),
      array['Manager', 'Chef / Kitchen Staff'],
      'waste_week',
      week_start_value::text,
      'automation:waste-warning:weekly:' || week_start_value::text
    );
    if notification_id_value is not null then
      event_count := event_count + 1;
    end if;
  end if;

  for category_row in
    select lower(btrim(waste.reason)) as category_key, min(btrim(waste.reason)) as reason,
      count(*)::integer as entry_count
    from (
      select reason, waste_date from public.waste_logs
      union all
      select reason, waste_date from public.prepared_food_waste_logs
    ) as waste
    where waste.waste_date between business_date_value - 6 and business_date_value
      and nullif(btrim(waste.reason), '') is not null
    group by lower(btrim(waste.reason))
    having count(*) >= 3
  loop
    notification_id_value := public.costtrack_record_business_event(
      'high-waste-pattern',
      'warning',
      format(
        'Waste reason "%s" was recorded %s times in the last 7 business dates.',
        category_row.reason,
        category_row.entry_count
      ),
      array['Manager', 'Chef / Kitchen Staff'],
      'waste_category',
      md5(category_row.category_key),
      format(
        'automation:high-waste-pattern:%s:%s',
        week_start_value,
        md5(category_row.category_key)
      )
    );
    if notification_id_value is not null then
      event_count := event_count + 1;
    end if;
  end loop;

  return event_count;
end;
$$;

create or replace function public.costtrack_run_operational_automations()
returns integer
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  event_count integer;
begin
  if not pg_catalog.pg_try_advisory_xact_lock(
    pg_catalog.hashtextextended('costtrack-operational-automations', 0)
  ) then
    return 0;
  end if;

  event_count := public.costtrack_run_reservation_reminders();
  event_count := event_count + public.costtrack_run_inventory_automations();
  event_count := event_count + public.costtrack_run_shift_automations();
  event_count := event_count + public.costtrack_run_production_automations();
  event_count := event_count + public.costtrack_run_waste_automations();
  return event_count;
end;
$$;

revoke all on function public.costtrack_record_business_event(
  text, text, text, text[], text, text, text, uuid
) from public, anon, authenticated;
revoke all on function public.costtrack_run_reservation_reminders()
  from public, anon, authenticated;
revoke all on function public.costtrack_run_inventory_automations()
  from public, anon, authenticated;
revoke all on function public.costtrack_run_shift_automations()
  from public, anon, authenticated;
revoke all on function public.costtrack_run_production_automations()
  from public, anon, authenticated;
revoke all on function public.costtrack_run_waste_automations()
  from public, anon, authenticated;
revoke all on function public.costtrack_run_operational_automations()
  from public, anon, authenticated;

do $$
declare
  existing_job record;
begin
  for existing_job in
    select jobid from cron.job
    where jobname = 'costtrack-operational-automations'
  loop
    perform cron.unschedule(existing_job.jobid);
  end loop;

  perform cron.schedule(
    'costtrack-operational-automations',
    '*/15 * * * *',
    'select public.costtrack_run_operational_automations()'
  );
end;
$$;

commit;

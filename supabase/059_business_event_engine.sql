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
    'large-sale-recorded', 'high-waste-alert'
  ));

create index if not exists notifications_dedupe_key_idx
  on public.notifications (dedupe_key);
create index if not exists notifications_business_event_lookup_idx
  on public.notifications (type, reference_type, reference_id);
create index if not exists waste_logs_business_date_idx
  on public.waste_logs (waste_date);
create index if not exists production_batches_cooking_started_idx
  on public.production_batches (started_at)
  where status = 'Cooking';

insert into public.pos_settings (
  id, setting_key, setting_value, setting_type, description, is_system
)
values
  (
    'pos-setting-business-event-large-sale-threshold',
    'business_event_large_sale_threshold',
    '10000',
    'number',
    'Create a large-sale event when a closed bill reaches this paid total in PHP.',
    true
  ),
  (
    'pos-setting-business-event-daily-waste-count-threshold',
    'business_event_daily_waste_count_threshold',
    '5',
    'number',
    'Create a daily waste event when ingredient and prepared-food waste entry count exceeds this number.',
    true
  ),
  (
    'pos-setting-business-event-production-delay-minutes',
    'business_event_production_delay_minutes',
    '60',
    'number',
    'Create a production delay event when a Cooking batch exceeds this many minutes.',
    true
  )
on conflict (setting_key) do nothing;

create or replace function public.costtrack_validate_business_event_setting()
returns trigger
language plpgsql
set search_path = pg_catalog
as $$
declare
  setting_number numeric;
begin
  if new.setting_key not in (
    'business_event_large_sale_threshold',
    'business_event_daily_waste_count_threshold',
    'business_event_production_delay_minutes'
  ) then
    return new;
  end if;

  if new.setting_value !~ '^[0-9]+([.][0-9]{1,2})?$' then
    raise exception 'Enter a valid positive business-event threshold.'
      using errcode = '22023';
  end if;

  setting_number := new.setting_value::numeric;
  if new.setting_key = 'business_event_large_sale_threshold'
     and setting_number between 1 and 1000000 then
    return new;
  elsif new.setting_key = 'business_event_daily_waste_count_threshold'
        and new.setting_value ~ '^[0-9]+$'
        and setting_number between 1 and 1000 then
    return new;
  elsif new.setting_key = 'business_event_production_delay_minutes'
        and new.setting_value ~ '^[0-9]+$'
        and setting_number between 1 and 1440 then
    return new;
  end if;

  raise exception 'The business-event threshold is outside its allowed range.'
    using errcode = '22023';
end;
$$;

drop trigger if exists validate_business_event_setting on public.pos_settings;
create trigger validate_business_event_setting
  before insert or update on public.pos_settings
  for each row execute function public.costtrack_validate_business_event_setting();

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
    'large-sale-recorded', 'high-waste-alert'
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

create or replace function public.costtrack_emit_inventory_business_events()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  if new.stock = 0 and old.stock > 0 then
    update public.notifications
    set is_resolved = true, resolved_at = clock_timestamp()
    where reference_type = 'ingredient'
      and reference_id = new.id
      and type = 'low-stock-alert'
      and not is_resolved;

    perform public.costtrack_record_business_event(
      'out-of-stock-alert',
      'critical',
      format('%s is out of stock.', new.name),
      array['Administrator', 'Manager', 'Inventory Clerk', 'Chef / Kitchen Staff'],
      'ingredient',
      new.id,
      'business:out-of-stock-alert:' || new.id || ':' || gen_random_uuid()::text
    );
  elsif new.stock > 0
        and new.stock <= new.minimum
        and (old.stock > old.minimum or old.stock <= 0 or new.minimum > old.minimum) then
    perform public.costtrack_record_business_event(
      'low-stock-alert',
      'warning',
      format(
        '%s is low: %s %s remains (minimum %s %s).',
        new.name, new.stock, new.unit, new.minimum, new.unit
      ),
      array['Administrator', 'Manager', 'Inventory Clerk'],
      'ingredient',
      new.id,
      'business:low-stock-alert:' || new.id || ':' || gen_random_uuid()::text
    );
  end if;

  if new.stock > 0 then
    update public.notifications
    set is_resolved = true, resolved_at = clock_timestamp()
    where reference_type = 'ingredient'
      and reference_id = new.id
      and type = 'out-of-stock-alert'
      and not is_resolved;
  end if;
  if new.stock > new.minimum then
    update public.notifications
    set is_resolved = true, resolved_at = clock_timestamp()
    where reference_type = 'ingredient'
      and reference_id = new.id
      and type = 'low-stock-alert'
      and not is_resolved;
  end if;

  return new;
end;
$$;

drop trigger if exists business_events_inventory_threshold on public.ingredients;
create trigger business_events_inventory_threshold
  after update of stock, minimum on public.ingredients
  for each row
  when (old.stock is distinct from new.stock or old.minimum is distinct from new.minimum)
  execute function public.costtrack_emit_inventory_business_events();

create or replace function public.costtrack_emit_reservation_business_events()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  event_type_value text;
  message_value text;
  severity_value text := 'info';
begin
  if old.status = new.status then
    return new;
  end if;

  if old.status = 'Pending' and new.status = 'Confirmed' then
    event_type_value := 'reservation-approved';
    message_value := format('Reservation %s was approved.', new.id);
  elsif old.status = 'Pending' and new.status = 'Cancelled' then
    event_type_value := 'reservation-rejected';
    message_value := format('Pending reservation %s was rejected.', new.id);
    severity_value := 'warning';
  elsif new.status = 'Cancelled' then
    event_type_value := 'reservation-cancelled';
    message_value := format('Reservation %s was cancelled.', new.id);
    severity_value := 'warning';
  elsif new.status = 'Completed' then
    event_type_value := 'reservation-completed';
    message_value := format('Reservation %s was completed.', new.id);
  else
    return new;
  end if;

  perform public.costtrack_record_business_event(
    event_type_value,
    severity_value,
    message_value,
    array['Administrator', 'Manager', 'Receptionist'],
    'reservation',
    new.id,
    'business:' || event_type_value || ':' || new.id || ':' || gen_random_uuid()::text
  );
  return new;
end;
$$;

drop trigger if exists business_events_reservation_status on public.reservations;
create trigger business_events_reservation_status
  after update of status on public.reservations
  for each row
  when (old.status is distinct from new.status)
  execute function public.costtrack_emit_reservation_business_events();

create or replace function public.costtrack_emit_production_started()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  recipe_name_value text;
begin
  if new.status <> 'Cooking' then
    return new;
  end if;

  select recipe.name into recipe_name_value
  from public.recipes as recipe
  where recipe.id = new.recipe_id;

  perform public.costtrack_record_business_event(
    'production-started',
    'info',
    format('%s production batch #%s started.', coalesce(recipe_name_value, 'Recipe'), new.batch_number),
    array['Administrator', 'Manager', 'Chef / Kitchen Staff'],
    'production_batch',
    new.id,
    'business:production-started:' || new.id
  );
  return new;
end;
$$;

drop trigger if exists business_events_production_started on public.production_batches;
create trigger business_events_production_started
  after insert on public.production_batches
  for each row
  when (new.status = 'Cooking')
  execute function public.costtrack_emit_production_started();

create or replace function public.costtrack_emit_production_completed()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  recipe_name_value text;
  ready_covers_before integer;
begin
  if old.status <> 'Cooking' or new.status <> 'Ready' then
    return new;
  end if;

  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(
      'production-target:' || new.recipe_id || ':' || new.service_date::text,
      0
    )
  );

  select recipe.name into recipe_name_value
  from public.recipes as recipe
  where recipe.id = new.recipe_id;

  perform public.costtrack_record_business_event(
    'production-completed',
    'info',
    format('%s production batch #%s completed.', coalesce(recipe_name_value, 'Recipe'), new.batch_number),
    array['Administrator', 'Manager', 'Chef / Kitchen Staff'],
    'production_batch',
    new.id,
    'business:production-completed:' || new.id
  );

  select coalesce(sum(batch.expected_covers), 0)::integer
    into ready_covers_before
  from public.production_batches as batch
  where batch.recipe_id = new.recipe_id
    and batch.service_date = new.service_date
    and batch.status = 'Ready'
    and batch.id <> new.id;

  if ready_covers_before < new.prep_target
     and ready_covers_before + new.expected_covers >= new.prep_target then
    perform public.costtrack_record_business_event(
      'production-target-reached',
      'info',
      format('%s reached its preparation target of %s covers.', coalesce(recipe_name_value, 'Recipe'), new.prep_target),
      array['Administrator', 'Manager', 'Chef / Kitchen Staff'],
      'production_recipe_day',
      new.recipe_id || ':' || new.service_date::text,
      'business:production-target-reached:' || new.recipe_id || ':' || new.service_date::text
    );
  end if;

  return new;
end;
$$;

drop trigger if exists business_events_production_completed on public.production_batches;
create trigger business_events_production_completed
  after update of status on public.production_batches
  for each row
  when (old.status is distinct from new.status)
  execute function public.costtrack_emit_production_completed();

create or replace function public.costtrack_emit_pos_bill_completed()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  large_sale_threshold numeric := 10000;
begin
  if old.status = 'Closed' or new.status <> 'Closed' then
    return new;
  end if;

  perform public.costtrack_record_business_event(
    'bill-completed',
    'info',
    format('Bill %s was completed.', new.bill_number),
    array['Administrator', 'Manager', 'Receptionist'],
    'pos_bill',
    new.id,
    'business:bill-completed:' || new.id
  );

  select setting_value::numeric into large_sale_threshold
  from public.pos_settings
  where setting_key = 'business_event_large_sale_threshold';
  if not found then
    large_sale_threshold := 10000;
  end if;

  if new.paid_total >= large_sale_threshold then
    perform public.costtrack_record_business_event(
      'large-sale-recorded',
      'info',
      format(
        'Bill %s recorded a paid total of PHP %s.',
        new.bill_number,
        to_char(new.paid_total, 'FM999,999,999,990.00')
      ),
      array['Administrator', 'Manager', 'Receptionist'],
      'pos_bill',
      new.id,
      'business:large-sale-recorded:' || new.id
    );
  end if;
  return new;
end;
$$;

drop trigger if exists business_events_pos_bill_closed on public.pos_bills;
create trigger business_events_pos_bill_closed
  after update of status on public.pos_bills
  for each row
  when (old.status is distinct from new.status)
  execute function public.costtrack_emit_pos_bill_completed();

create or replace function public.costtrack_emit_shift_opened()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  if new.status = 'Open' then
    perform public.costtrack_record_business_event(
      'shift-opened',
      'info',
      format('Cashier shift %s was opened.', new.shift_code),
      array['Administrator', 'Manager', 'Receptionist'],
      'pos_shift',
      new.id,
      'business:shift-opened:' || new.id
    );
  end if;
  return new;
end;
$$;

drop trigger if exists business_events_pos_shift_opened on public.pos_shifts;
create trigger business_events_pos_shift_opened
  after insert on public.pos_shifts
  for each row
  when (new.status = 'Open')
  execute function public.costtrack_emit_shift_opened();

create or replace function public.costtrack_emit_shift_closed()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  if old.status = 'Open' and new.status in ('Closed', 'Needs review') then
    perform public.costtrack_record_business_event(
      'shift-closed',
      'info',
      format('Cashier shift %s was closed.', new.shift_code),
      array['Administrator', 'Manager', 'Receptionist'],
      'pos_shift',
      new.id,
      'business:shift-closed:' || new.id
    );
  end if;
  return new;
end;
$$;

drop trigger if exists business_events_pos_shift_closed on public.pos_shifts;
create trigger business_events_pos_shift_closed
  after update of status on public.pos_shifts
  for each row
  when (old.status is distinct from new.status)
  execute function public.costtrack_emit_shift_closed();

create or replace function public.costtrack_emit_high_waste_event()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  business_date_value date := (clock_timestamp() at time zone 'Asia/Manila')::date;
  waste_entry_count integer;
  waste_count_threshold integer := 5;
  dedupe_key_value text;
begin
  if new.waste_date <> business_date_value then
    return new;
  end if;

  select setting_value::integer into waste_count_threshold
  from public.pos_settings
  where setting_key = 'business_event_daily_waste_count_threshold';
  if not found then
    waste_count_threshold := 5;
  end if;

  select (
    (select count(*) from public.waste_logs where waste_date = business_date_value)
    + (select count(*) from public.prepared_food_waste_logs where waste_date = business_date_value)
  )::integer into waste_entry_count;

  if waste_entry_count > waste_count_threshold then
    dedupe_key_value := 'business:high-waste-alert:' || business_date_value::text;
    perform public.costtrack_record_business_event(
      'high-waste-alert',
      'warning',
      format(
        'Today''s waste log count (%s entries) exceeded the configured threshold of %s.',
        waste_entry_count,
        waste_count_threshold
      ),
      array['Administrator', 'Manager', 'Chef / Kitchen Staff'],
      'waste_day',
      business_date_value::text,
      dedupe_key_value
    );
  end if;
  return new;
end;
$$;

drop trigger if exists business_events_waste_logs on public.waste_logs;
create trigger business_events_waste_logs
  after insert on public.waste_logs
  for each row execute function public.costtrack_emit_high_waste_event();

drop trigger if exists business_events_prepared_food_waste on public.prepared_food_waste_logs;
create trigger business_events_prepared_food_waste
  after insert on public.prepared_food_waste_logs
  for each row execute function public.costtrack_emit_high_waste_event();

create or replace function public.costtrack_check_production_delay_events()
returns integer
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  delay_threshold_minutes integer := 60;
  batch_row record;
  event_count integer := 0;
begin
  select setting_value::integer into delay_threshold_minutes
  from public.pos_settings
  where setting_key = 'business_event_production_delay_minutes';
  if not found then
    delay_threshold_minutes := 60;
  end if;

  for batch_row in
    select batch.id, batch.batch_number, batch.started_at, recipe.name as recipe_name
    from public.production_batches as batch
    join public.recipes as recipe on recipe.id = batch.recipe_id
    where batch.status = 'Cooking'
      and batch.started_at is not null
      and batch.started_at <= clock_timestamp()
        - pg_catalog.make_interval(mins => delay_threshold_minutes)
      and not exists (
        select 1
        from public.notifications as notification
        where notification.type = 'production-delayed'
          and notification.reference_type = 'production_batch'
          and notification.reference_id = batch.id
      )
    order by batch.started_at
  loop
    perform public.costtrack_record_business_event(
      'production-delayed',
      'warning',
      format('%s production batch #%s has exceeded the configured cooking time.', batch_row.recipe_name, batch_row.batch_number),
      array['Administrator', 'Manager', 'Chef / Kitchen Staff'],
      'production_batch',
      batch_row.id,
      'business:production-delayed:' || batch_row.id
    );
    event_count := event_count + 1;
  end loop;

  return event_count;
end;
$$;

revoke all on function public.costtrack_validate_business_event_setting()
  from public, anon, authenticated;
revoke all on function public.costtrack_record_business_event(
  text, text, text, text[], text, text, text, uuid
) from public, anon, authenticated;
revoke all on function public.costtrack_emit_inventory_business_events()
  from public, anon, authenticated;
revoke all on function public.costtrack_emit_reservation_business_events()
  from public, anon, authenticated;
revoke all on function public.costtrack_emit_production_started()
  from public, anon, authenticated;
revoke all on function public.costtrack_emit_production_completed()
  from public, anon, authenticated;
revoke all on function public.costtrack_emit_pos_bill_completed()
  from public, anon, authenticated;
revoke all on function public.costtrack_emit_shift_opened()
  from public, anon, authenticated;
revoke all on function public.costtrack_emit_shift_closed()
  from public, anon, authenticated;
revoke all on function public.costtrack_emit_high_waste_event()
  from public, anon, authenticated;
revoke all on function public.costtrack_check_production_delay_events()
  from public, anon, authenticated;

do $$
declare
  existing_job record;
begin
  for existing_job in
    select jobid from cron.job
    where jobname = 'costtrack-production-delay-events'
  loop
    perform cron.unschedule(existing_job.jobid);
  end loop;
  perform cron.schedule(
    'costtrack-production-delay-events',
    '*/5 * * * *',
    'select public.costtrack_check_production_delay_events()'
  );
end;
$$;

do $$
begin
  if exists (select 1 from pg_catalog.pg_publication where pubname = 'supabase_realtime')
     and not exists (
       select 1 from pg_catalog.pg_publication_tables
       where pubname = 'supabase_realtime'
         and schemaname = 'public'
         and tablename = 'notifications'
     ) then
    execute 'alter publication supabase_realtime add table public.notifications';
  end if;
end;
$$;

commit;

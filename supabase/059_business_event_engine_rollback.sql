begin;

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
end;
$$;

drop trigger if exists business_events_inventory_threshold on public.ingredients;
drop trigger if exists business_events_reservation_status on public.reservations;
drop trigger if exists business_events_production_started on public.production_batches;
drop trigger if exists business_events_production_completed on public.production_batches;
drop trigger if exists business_events_pos_bill_closed on public.pos_bills;
drop trigger if exists business_events_pos_shift_opened on public.pos_shifts;
drop trigger if exists business_events_pos_shift_closed on public.pos_shifts;
drop trigger if exists business_events_waste_logs on public.waste_logs;
drop trigger if exists business_events_prepared_food_waste on public.prepared_food_waste_logs;
drop trigger if exists validate_business_event_setting on public.pos_settings;

drop function if exists public.costtrack_check_production_delay_events();
drop function if exists public.costtrack_emit_high_waste_event();
drop function if exists public.costtrack_emit_shift_closed();
drop function if exists public.costtrack_emit_shift_opened();
drop function if exists public.costtrack_emit_pos_bill_completed();
drop function if exists public.costtrack_emit_production_completed();
drop function if exists public.costtrack_emit_production_started();
drop function if exists public.costtrack_emit_reservation_business_events();
drop function if exists public.costtrack_emit_inventory_business_events();
drop function if exists public.costtrack_record_business_event(
  text, text, text, text[], text, text, text, uuid
);
drop function if exists public.costtrack_validate_business_event_setting();

drop index if exists public.notifications_dedupe_key_idx;
drop index if exists public.notifications_business_event_lookup_idx;
drop index if exists public.waste_logs_business_date_idx;
drop index if exists public.production_batches_cooking_started_idx;

-- Keep saved notifications, audit history, threshold values, and the expanded type constraint.
commit;

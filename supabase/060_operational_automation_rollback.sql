begin;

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
end;
$$;

drop function if exists public.costtrack_run_operational_automations();
drop function if exists public.costtrack_run_waste_automations();
drop function if exists public.costtrack_run_production_automations();
drop function if exists public.costtrack_run_shift_automations();
drop function if exists public.costtrack_run_inventory_automations();
drop function if exists public.costtrack_run_reservation_reminders();

drop index if exists public.pos_shifts_opened_at_automation_idx;
drop index if exists public.prepared_food_waste_logs_business_date_reason_idx;
drop index if exists public.waste_logs_business_date_reason_idx;

-- Retain Phase 5 notification history, the expanded type constraint, and the
-- shared Phase 4 notification recorder so saved events remain readable.
commit;

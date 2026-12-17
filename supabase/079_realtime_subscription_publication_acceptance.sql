-- Read-only Stage 8.5 check for the tables subscribed to by the frontend.
-- This verifies publication membership, RLS, authenticated SELECT privileges,
-- and the presence of a SELECT policy. It does not modify database state.

with expected_tables(table_name) as (
  values
    ('profiles'),
    ('ingredients'),
    ('recipes'),
    ('recipe_ingredients'),
    ('inventory_transactions'),
    ('inventory_batches'),
    ('production_logs'),
    ('production_batches'),
    ('waste_logs'),
    ('prepared_food_waste_logs'),
    ('reservations'),
    ('restaurant_tables'),
    ('revenue_records'),
    ('buffet_rates'),
    ('pos_shifts'),
    ('pos_cash_movements'),
    ('pos_bills'),
    ('pos_bill_lines'),
    ('pos_bill_payments'),
    ('pos_bill_approvals'),
    ('pos_reservation_deposits'),
    ('pos_notifications'),
    ('pos_charge_items'),
    ('pos_charge_item_variants'),
    ('pos_package_tiers'),
    ('pos_package_inclusions'),
    ('pos_discounts'),
    ('pos_settings'),
    ('notifications'),
    ('notification_read_states'),
    ('audit_logs')
),
checks as (
  select
    expected.table_name,
    case
      when to_regclass('public.' || expected.table_name) is null then
        'FAIL: table missing'
      when not exists (
        select 1
        from pg_publication_tables
        where pubname = 'supabase_realtime'
          and schemaname = 'public'
          and tablename = expected.table_name
      ) then 'FAIL: table is not in supabase_realtime'
      when not coalesce((
        select relation.relrowsecurity
        from pg_class as relation
        where relation.oid = to_regclass('public.' || expected.table_name)::oid
      ), false) then 'FAIL: RLS is disabled'
      when not coalesce(has_table_privilege(
        'authenticated',
        to_regclass('public.' || expected.table_name)::oid,
        'SELECT'
      ), false) then 'FAIL: authenticated lacks SELECT'
      when not exists (
        select 1
        from pg_policies
        where schemaname = 'public'
          and tablename = expected.table_name
          and cmd in ('SELECT', 'ALL')
          and 'authenticated'::name = any(roles)
      ) then 'FAIL: no authenticated SELECT policy'
      else 'PASS'
    end as status
  from expected_tables as expected
)
select table_name, status
from (
  select 0 as sort_order, table_name, status
  from checks
  union all
  select
    1,
    'OVERALL',
    case when bool_and(status = 'PASS') then 'PASS' else 'FAIL: inspect failed checks' end
  from checks
) as report
order by sort_order, table_name;

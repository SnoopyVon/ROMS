-- Ensure all client-subscribed POS tables are in the Realtime publication.
-- Existing RLS policies and table privileges remain unchanged.

begin;

do $$
declare
  table_name text;
begin
  if not exists (
    select 1
    from pg_publication
    where pubname = 'supabase_realtime'
  ) then
    raise exception 'Required publication supabase_realtime does not exist.';
  end if;

  foreach table_name in array array[
    'pos_bill_lines',
    'pos_bill_payments',
    'pos_charge_items',
    'pos_charge_item_variants',
    'pos_package_tiers',
    'pos_package_inclusions',
    'pos_discounts',
    'pos_settings'
  ] loop
    if to_regclass('public.' || table_name) is null then
      raise exception 'Required Realtime table public.% does not exist.', table_name;
    end if;

    if not exists (
      select 1
      from pg_publication_tables
      where pubname = 'supabase_realtime'
        and schemaname = 'public'
        and tablename = table_name
    ) then
      execute format('alter publication supabase_realtime add table public.%I', table_name);
    end if;
  end loop;
end;
$$;

commit;

begin;

drop policy if exists inventory_batches_read on public.inventory_batches;

create policy inventory_batches_read
  on public.inventory_batches
  for select
  to authenticated
  using (public.has_app_role(array[
    'Administrator',
    'Manager',
    'Inventory Clerk'
  ]));

commit;

begin;

do $$
declare
  policy_roles text;
begin
  select pg_get_expr(polqual, polrelid)
    into policy_roles
  from pg_policy
  where polrelid = 'public.inventory_batches'::regclass
    and polname = 'inventory_batches_read';

  if policy_roles is null
     or position('Chef / Kitchen Staff' in policy_roles) = 0 then
    raise exception 'FAIL: Chef / Kitchen Staff cannot read inventory batches.';
  end if;
end;
$$;

rollback;

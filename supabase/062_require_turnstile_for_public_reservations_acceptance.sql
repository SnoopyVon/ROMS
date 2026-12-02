-- Verify browser roles cannot call the reservation RPC directly.

begin;

do $$
begin
  if has_function_privilege(
    'anon',
    'public.public_create_reservation(jsonb)',
    'EXECUTE'
  ) then
    raise exception 'FAIL: anon can execute public_create_reservation.';
  end if;
  if has_function_privilege(
    'authenticated',
    'public.public_create_reservation(jsonb)',
    'EXECUTE'
  ) then
    raise exception 'FAIL: authenticated can execute public_create_reservation.';
  end if;
  if not has_function_privilege(
    'service_role',
    'public.public_create_reservation(jsonb)',
    'EXECUTE'
  ) then
    raise exception 'FAIL: service_role cannot execute public_create_reservation.';
  end if;
end;
$$;

set local role anon;
do $$
begin
  begin
    perform public.public_create_reservation('{}'::jsonb);
  exception when insufficient_privilege then
    return;
  end;
  raise exception 'FAIL: anon executed public_create_reservation directly.';
end;
$$;

rollback;

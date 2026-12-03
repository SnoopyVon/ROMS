begin;

do $$
declare
  challenge_row record;
  consumed_row record;
  replay_row record;
  expired_challenge record;
  denied boolean := false;
begin
  if has_table_privilege('anon', 'public.face_login_challenges', 'SELECT')
    or has_table_privilege('anon', 'public.face_login_challenges', 'INSERT')
    or has_table_privilege('anon', 'public.face_login_challenges', 'UPDATE')
    or has_table_privilege('anon', 'public.face_login_challenges', 'DELETE')
    or has_table_privilege('authenticated', 'public.face_login_challenges', 'SELECT')
    or has_table_privilege('authenticated', 'public.face_login_challenges', 'INSERT')
    or has_table_privilege('authenticated', 'public.face_login_challenges', 'UPDATE')
    or has_table_privilege('authenticated', 'public.face_login_challenges', 'DELETE')
  then
    raise exception 'FAIL: browser roles have face challenge table access';
  end if;
  if not has_table_privilege(
    'service_role',
    'public.face_login_challenges',
    'SELECT,INSERT,UPDATE,DELETE'
  ) then
    raise exception 'FAIL: service_role cannot manage face login challenges';
  end if;
  if not (
    select relrowsecurity
    from pg_class
    where oid = 'public.face_login_challenges'::regclass
  ) then
    raise exception 'FAIL: face login challenges do not have row-level security enabled';
  end if;
  if has_function_privilege(
    'anon',
    'public.costtrack_create_face_login_challenge(text[],text)',
    'EXECUTE'
  ) then
    raise exception 'FAIL: anon can issue face login challenges';
  end if;
  if has_function_privilege(
    'anon',
    'public.costtrack_consume_face_login_challenge(uuid,text)',
    'EXECUTE'
  ) then
    raise exception 'FAIL: anon can consume face login challenges';
  end if;
  if not has_function_privilege(
    'service_role',
    'public.costtrack_create_face_login_challenge(text[],text)',
    'EXECUTE'
  ) or not has_function_privilege(
    'service_role',
    'public.costtrack_consume_face_login_challenge(uuid,text)',
    'EXECUTE'
  ) then
    raise exception 'FAIL: service_role cannot manage face login challenges';
  end if;

  select *
    into challenge_row
  from public.costtrack_create_face_login_challenge(
    array['blink', 'left', 'farther'],
    repeat('a', 64)
  );
  if challenge_row.challenge_id is null
    or challenge_row.expires_at <= challenge_row.created_at
    or challenge_row.expires_at > challenge_row.created_at + interval '3 minutes'
  then
    raise exception 'FAIL: challenge was not issued with a bounded expiry';
  end if;

  select *
    into replay_row
  from public.costtrack_consume_face_login_challenge(
    challenge_row.challenge_id,
    repeat('b', 64)
  );
  if found then
    raise exception 'FAIL: challenge was accepted from a different IP hash';
  end if;

  select *
    into consumed_row
  from public.costtrack_consume_face_login_challenge(
    challenge_row.challenge_id,
    repeat('a', 64)
  );
  if not found or consumed_row.action_sequence <> array['blink', 'left', 'farther'] then
    raise exception 'FAIL: valid challenge could not be consumed';
  end if;

  select *
    into replay_row
  from public.costtrack_consume_face_login_challenge(
    challenge_row.challenge_id,
    repeat('a', 64)
  );
  if found then
    raise exception 'FAIL: consumed challenge was accepted again';
  end if;

  select *
    into expired_challenge
  from public.costtrack_create_face_login_challenge(
    array['right', 'blink', 'closer'],
    repeat('b', 64)
  );
  update public.face_login_challenges
  set created_at = clock_timestamp() - interval '121 seconds',
      expires_at = clock_timestamp() - interval '1 second'
  where challenge_id = expired_challenge.challenge_id;

  select *
    into replay_row
  from public.costtrack_consume_face_login_challenge(
    expired_challenge.challenge_id,
    repeat('b', 64)
  );
  if found then
    raise exception 'FAIL: expired challenge was accepted';
  end if;

  begin
    perform public.costtrack_create_face_login_challenge(
      array['blink', 'blink', 'left'],
      repeat('c', 64)
    );
  exception when invalid_parameter_value then
    denied := true;
  end;
  if not denied then
    raise exception 'FAIL: challenge with repeated actions was accepted';
  end if;
end;
$$;

rollback;

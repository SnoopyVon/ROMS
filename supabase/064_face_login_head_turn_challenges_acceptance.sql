begin;

do $$
declare
  issued_challenge record;
  consumed_challenge record;
  expired_challenge record;
  replay_challenge record;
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

  if has_function_privilege(
    'anon',
    'public.costtrack_create_face_login_challenge(text[],text)',
    'EXECUTE'
  ) then
    raise exception 'FAIL: anon can issue face login challenges';
  end if;

  if not has_function_privilege(
    'service_role',
    'public.costtrack_create_face_login_challenge(text[],text)',
    'EXECUTE'
  ) then
    raise exception 'FAIL: service_role cannot issue face login challenges';
  end if;

  select *
    into issued_challenge
  from public.costtrack_create_face_login_challenge(
    array['left', 'right'],
    repeat('a', 64)
  );
  if issued_challenge.challenge_id is null
    or issued_challenge.action_sequence <> array['left', 'right']
    or issued_challenge.expires_at <= issued_challenge.created_at
    or issued_challenge.expires_at >
      issued_challenge.created_at + interval '3 minutes'
  then
    raise exception 'FAIL: two-turn challenge was not issued correctly';
  end if;

  select *
    into replay_challenge
  from public.costtrack_consume_face_login_challenge(
    issued_challenge.challenge_id,
    repeat('b', 64)
  );
  if found then
    raise exception 'FAIL: challenge was accepted from a different IP hash';
  end if;

  select *
    into consumed_challenge
  from public.costtrack_consume_face_login_challenge(
    issued_challenge.challenge_id,
    repeat('a', 64)
  );
  if not found or consumed_challenge.action_sequence <>
    array['left', 'right']
  then
    raise exception 'FAIL: valid two-turn challenge could not be consumed';
  end if;

  select *
    into replay_challenge
  from public.costtrack_consume_face_login_challenge(
    issued_challenge.challenge_id,
    repeat('a', 64)
  );
  if found then
    raise exception 'FAIL: consumed challenge was accepted again';
  end if;

  select *
    into expired_challenge
  from public.costtrack_create_face_login_challenge(
    array['right', 'left'],
    repeat('b', 64)
  );
  update public.face_login_challenges
  set created_at = clock_timestamp() - interval '121 seconds',
      expires_at = clock_timestamp() - interval '1 second'
  where challenge_id = expired_challenge.challenge_id;

  select *
    into replay_challenge
  from public.costtrack_consume_face_login_challenge(
    expired_challenge.challenge_id,
    repeat('b', 64)
  );
  if found then
    raise exception 'FAIL: expired challenge was accepted';
  end if;

  begin
    perform public.costtrack_create_face_login_challenge(
      array['left', 'left'],
      repeat('c', 64)
    );
  exception when invalid_parameter_value then
    denied := true;
  end;
  if not denied then
    raise exception 'FAIL: challenge with repeated directions was accepted';
  end if;

  denied := false;
  begin
    perform public.costtrack_create_face_login_challenge(
      array['blink', 'right'],
      repeat('c', 64)
    );
  exception when invalid_parameter_value then
    denied := true;
  end;
  if not denied then
    raise exception 'FAIL: non-head-turn challenge action was accepted';
  end if;
end;
$$;

rollback;

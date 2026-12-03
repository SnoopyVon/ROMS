begin;

delete from public.face_login_challenges;

do $$
declare
  constraint_name text;
begin
  for constraint_name in
    select conname
    from pg_constraint
    where conrelid = 'public.face_login_challenges'::regclass
      and contype = 'c'
      and pg_get_constraintdef(oid) like '%blink%'
  loop
    execute format(
      'alter table public.face_login_challenges drop constraint %I',
      constraint_name
    );
  end loop;
end;
$$;

alter table public.face_login_challenges
  drop constraint if exists face_login_challenges_action_sequence_check;

alter table public.face_login_challenges
  add constraint face_login_challenges_action_sequence_check
  check (
    cardinality(action_sequence) = 2
    and action_sequence <@ array['left', 'right']::text[]
    and array_position(action_sequence, null) is null
    and action_sequence[1] <> action_sequence[2]
  );

create or replace function public.costtrack_create_face_login_challenge(
  p_action_sequence text[],
  p_ip_hash text
)
returns table (
  challenge_id uuid,
  action_sequence text[],
  created_at timestamptz,
  expires_at timestamptz
)
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_now timestamptz := clock_timestamp();
begin
  if p_ip_hash is null
    or p_ip_hash !~ '^[0-9a-f]{64}$'
    or p_action_sequence is null
    or cardinality(p_action_sequence) <> 2
    or not (p_action_sequence <@ array['left', 'right']::text[])
    or array_position(p_action_sequence, null) is not null
    or p_action_sequence[1] = p_action_sequence[2]
  then
    raise exception 'Invalid face login challenge'
      using errcode = '22023';
  end if;

  delete from public.face_login_challenges as challenge
  where challenge.expires_at < v_now;

  return query
  insert into public.face_login_challenges as challenge (
    action_sequence,
    ip_hash,
    created_at,
    expires_at
  ) values (
    p_action_sequence,
    p_ip_hash,
    v_now,
    v_now + interval '120 seconds'
  )
  returning
    challenge.challenge_id,
    challenge.action_sequence,
    challenge.created_at,
    challenge.expires_at;
end;
$$;

revoke all on function public.costtrack_create_face_login_challenge(text[], text)
  from public, anon, authenticated;
grant execute on function public.costtrack_create_face_login_challenge(text[], text)
  to service_role;

commit;

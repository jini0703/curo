-- Non-destructive two-user PostgreSQL/Supabase RLS verification script (wrapped in ROLLBACK).
-- Execute against a REAL PostgreSQL / Supabase database (e.g., Supabase SQL Editor or `psql`)
-- AFTER applying migrations:
--   - 20260531170608_503938a8-7324-40dd-82cf-69638a5b2cf4.sql
--   - 20260531170629_3602177f-74e5-45e3-ae5b-9c8bbb26b42e.sql
--   - 20261230150000_harden_rls_and_idempotency.sql
--   - 20261230153000_chat_request_payload_hash.sql
--
-- Every assertion raises an exception if an RLS policy is missing, overly permissive,
-- or fails to verify parent conversation ownership.

begin;

do $$
declare
  user_a uuid := '11111111-1111-1111-1111-111111111111';
  user_b uuid := '22222222-2222-2222-2222-222222222222';
  conv_a uuid;
  conv_b uuid;
  msg_a  uuid;
  msg_b  uuid;
  req_a  uuid := '33333333-3333-3333-3333-333333333333';
  req_b  uuid := '44444444-4444-4444-4444-444444444444';
  row_count int;
  blocked boolean;
begin
  -- Seed two isolated test auth users inside this rolled-back transaction
  insert into auth.users (id, aud, role, email)
  values
    (user_a, 'authenticated', 'authenticated', 'rls-test-a@curo.local'),
    (user_b, 'authenticated', 'authenticated', 'rls-test-b@curo.local')
  on conflict (id) do nothing;

  -- ==========================================================================
  -- PART 1: Verify User A can SELECT/INSERT/UPDATE their own records
  -- ==========================================================================
  perform set_config('role', 'authenticated', true);
  perform set_config(
    'request.jwt.claims',
    json_build_object('sub', user_a::text, 'role', 'authenticated')::text,
    true
  );

  insert into public.conversations (user_id, mode, robot, title)
  values (user_a, 'companion', 'aria', 'User A Private Chat')
  returning id into conv_a;

  select count(*) into row_count from public.conversations where id = conv_a;
  if row_count <> 1 then
    raise exception 'RLS FAILURE: User A could not SELECT own conversation';
  end if;

  update public.conversations set title = 'User A Updated Chat' where id = conv_a;
  if not found then
    raise exception 'RLS FAILURE: User A could not UPDATE own conversation';
  end if;

  insert into public.messages (conversation_id, user_id, role, content)
  values (conv_a, user_a, 'user', 'Private message from A')
  returning id into msg_a;

  select count(*) into row_count from public.messages where id = msg_a;
  if row_count <> 1 then
    raise exception 'RLS FAILURE: User A could not SELECT own message';
  end if;

  insert into public.chat_requests (request_id, conversation_id, user_id, request_hash, status)
  values (req_a, conv_a, user_a, repeat('a', 64), 'completed');

  select count(*) into row_count from public.chat_requests where request_id = req_a;
  if row_count <> 1 then
    raise exception 'RLS FAILURE: User A could not SELECT own chat_request';
  end if;

  -- ==========================================================================
  -- PART 2: Switch to User B and create User B's own conversation for move tests
  -- ==========================================================================
  perform set_config(
    'request.jwt.claims',
    json_build_object('sub', user_b::text, 'role', 'authenticated')::text,
    true
  );

  insert into public.conversations (user_id, mode, robot, title)
  values (user_b, 'interview', 'leo', 'User B Own Chat')
  returning id into conv_b;

  insert into public.messages (conversation_id, user_id, role, content)
  values (conv_b, user_b, 'user', 'Own message from B')
  returning id into msg_b;

  insert into public.chat_requests (request_id, conversation_id, user_id, request_hash, status)
  values (req_b, conv_b, user_b, repeat('b', 64), 'completed');

  -- ==========================================================================
  -- PART 3: Cross-user CONVERSATIONS tests (SELECT, INSERT, UPDATE, DELETE)
  -- ==========================================================================
  select count(*) into row_count from public.conversations where id = conv_a;
  if row_count <> 0 then
    raise exception 'RLS FAILURE: User B could SELECT User A conversation';
  end if;

  blocked := false;
  begin
    insert into public.conversations (user_id, mode, robot, title)
    values (user_a, 'companion', 'aria', 'Spoofed conversation for A');
  exception when insufficient_privilege then
    blocked := true;
  end;
  if not blocked then
    raise exception 'RLS FAILURE: User B could INSERT conversation owned by User A';
  end if;

  update public.conversations set title = 'Tampered by B' where id = conv_a;
  if found then
    raise exception 'RLS FAILURE: User B could UPDATE User A conversation';
  end if;

  blocked := false;
  begin
    update public.conversations set user_id = user_a where id = conv_b;
  exception when insufficient_privilege then
    blocked := true;
  end;
  if not blocked then
    raise exception 'RLS FAILURE: User B could reassign conversation user_id to User A';
  end if;

  delete from public.conversations where id = conv_a;
  if found then
    raise exception 'RLS FAILURE: User B could DELETE User A conversation';
  end if;

  -- ==========================================================================
  -- PART 4: Cross-user MESSAGES tests (SELECT, INSERT, UPDATE, DELETE)
  -- ==========================================================================
  select count(*) into row_count from public.messages where conversation_id = conv_a;
  if row_count <> 0 then
    raise exception 'RLS FAILURE: User B could SELECT User A messages';
  end if;

  -- Critical parent-conversation check: User B uses own user_id but User A's conversation_id
  blocked := false;
  begin
    insert into public.messages (conversation_id, user_id, role, content)
    values (conv_a, user_b, 'user', 'Injected into A conversation with B user_id');
  exception when insufficient_privilege then
    blocked := true;
  end;
  if not blocked then
    raise exception 'RLS FAILURE: User B inserted a message into User A conversation (missing parent ownership check)';
  end if;

  -- Spoofed user_id = user_a into conv_a must also fail
  blocked := false;
  begin
    insert into public.messages (conversation_id, user_id, role, content)
    values (conv_a, user_a, 'user', 'Injected with spoofed user_a');
  exception when insufficient_privilege then
    blocked := true;
  end;
  if not blocked then
    raise exception 'RLS FAILURE: User B inserted a message spoofing User A user_id';
  end if;

  update public.messages set content = 'Tampered by B' where id = msg_a;
  if found then
    raise exception 'RLS FAILURE: User B could UPDATE User A message';
  end if;

  -- Critical WITH CHECK test: User B tries moving own message into User A's conversation
  blocked := false;
  begin
    update public.messages set conversation_id = conv_a where id = msg_b;
  exception when insufficient_privilege then
    blocked := true;
  end;
  if not blocked then
    raise exception 'RLS FAILURE: User B moved own message into User A conversation via UPDATE';
  end if;

  delete from public.messages where id = msg_a;
  if found then
    raise exception 'RLS FAILURE: User B could DELETE User A message';
  end if;

  -- ==========================================================================
  -- PART 5: Cross-user CHAT_REQUESTS tests (SELECT, INSERT, UPDATE, DELETE)
  -- ==========================================================================
  select count(*) into row_count from public.chat_requests where request_id = req_a;
  if row_count <> 0 then
    raise exception 'RLS FAILURE: User B could SELECT User A chat_request';
  end if;

  blocked := false;
  begin
    insert into public.chat_requests (request_id, conversation_id, user_id, request_hash, status)
    values (gen_random_uuid(), conv_a, user_b, repeat('c', 64), 'pending');
  exception when insufficient_privilege then
    blocked := true;
  end;
  if not blocked then
    raise exception 'RLS FAILURE: User B inserted chat_request referencing User A conversation';
  end if;

  update public.chat_requests set status = 'failed' where request_id = req_a;
  if found then
    raise exception 'RLS FAILURE: User B could UPDATE User A chat_request';
  end if;

  blocked := false;
  begin
    update public.chat_requests set conversation_id = conv_a where request_id = req_b;
  exception when insufficient_privilege then
    blocked := true;
  end;
  if not blocked then
    raise exception 'RLS FAILURE: User B moved own chat_request into User A conversation via UPDATE';
  end if;

  delete from public.chat_requests where request_id = req_a;
  if found then
    raise exception 'RLS FAILURE: User B could DELETE User A chat_request';
  end if;

  -- ==========================================================================
  -- PART 6: Confirm User A's records are completely intact and User A can DELETE own records
  -- ==========================================================================
  perform set_config(
    'request.jwt.claims',
    json_build_object('sub', user_a::text, 'role', 'authenticated')::text,
    true
  );

  select count(*) into row_count from public.conversations where id = conv_a and title = 'User A Updated Chat';
  if row_count <> 1 then
    raise exception 'RLS FAILURE: User A conversation was unexpectedly modified or deleted';
  end if;

  delete from public.messages where id = msg_a;
  if not found then
    raise exception 'RLS FAILURE: User A could not DELETE own message';
  end if;

  delete from public.chat_requests where request_id = req_a;
  if not found then
    raise exception 'RLS FAILURE: User A could not DELETE own chat_request';
  end if;

  delete from public.conversations where id = conv_a;
  if not found then
    raise exception 'RLS FAILURE: User A could not DELETE own conversation';
  end if;

  raise notice 'ALL REAL POSTGRES TWO-USER RLS CHECKS PASSED (conversations, messages, chat_requests)';
end $$;

rollback;

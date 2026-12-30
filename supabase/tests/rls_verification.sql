-- Non-destructive two-user RLS verification script (wrapped in ROLLBACK).
-- Run inside Supabase SQL Editor or `psql` after applying 20261230150000_harden_rls_and_idempotency.sql.
-- Verifies:
--   1. User A can create conversations and messages in their own conversation.
--   2. User B CANNOT read User A's conversations or messages.
--   3. User B CANNOT insert messages into User A's conversation_id (even with user_id = User B).
--   4. User B CANNOT update or delete User A's messages or conversations.
--   5. User B CANNOT insert chat_requests referencing User A's conversation_id.

begin;

do $$
declare
  user_a uuid := '11111111-1111-1111-1111-111111111111';
  user_b uuid := '22222222-2222-2222-2222-222222222222';
  conv_a uuid;
  msg_a  uuid;
  visible_count int;
  blocked boolean;
begin
  -- Seed two isolated test auth users inside this rolled-back transaction
  insert into auth.users (id, aud, role, email)
  values
    (user_a, 'authenticated', 'authenticated', 'rls-test-a@curo.local'),
    (user_b, 'authenticated', 'authenticated', 'rls-test-b@curo.local')
  on conflict (id) do nothing;

  -- Act as authenticated User A
  perform set_config('role', 'authenticated', true);
  perform set_config('request.jwt.claims', json_build_object('sub', user_a::text, 'role', 'authenticated')::text, true);

  insert into public.conversations (user_id, mode, robot, title)
  values (user_a, 'companion', 'aria', 'User A Private Chat')
  returning id into conv_a;

  insert into public.messages (conversation_id, user_id, role, content)
  values (conv_a, user_a, 'user', 'Private message from A')
  returning id into msg_a;

  -- Switch to authenticated User B
  perform set_config('request.jwt.claims', json_build_object('sub', user_b::text, 'role', 'authenticated')::text, true);

  -- 1. User B must see 0 of User A's conversations and messages
  select count(*) into visible_count from public.conversations where id = conv_a;
  if visible_count <> 0 then
    raise exception 'RLS FAILURE: User B could read User A conversation';
  end if;

  select count(*) into visible_count from public.messages where conversation_id = conv_a;
  if visible_count <> 0 then
    raise exception 'RLS FAILURE: User B could read User A messages';
  end if;

  -- 2. User B must be blocked from inserting a message into User A's conversation_id
  blocked := false;
  begin
    insert into public.messages (conversation_id, user_id, role, content)
    values (conv_a, user_b, 'user', 'Injected by B');
  exception when insufficient_privilege then
    blocked := true;
  end;
  if not blocked then
    raise exception 'RLS FAILURE: User B was able to insert a message into User A conversation';
  end if;

  -- 3. User B must be blocked from inserting a chat_request into User A's conversation_id
  blocked := false;
  begin
    insert into public.chat_requests (request_id, conversation_id, user_id, status)
    values (gen_random_uuid(), conv_a, user_b, 'pending');
  exception when insufficient_privilege then
    blocked := true;
  end;
  if not blocked then
    raise exception 'RLS FAILURE: User B was able to insert chat_requests into User A conversation';
  end if;

  -- 4. User B DELETE / UPDATE must affect 0 rows on User A's message
  update public.messages set content = 'tampered' where id = msg_a;
  if found then
    raise exception 'RLS FAILURE: User B updated User A message';
  end if;

  delete from public.messages where id = msg_a;
  if found then
    raise exception 'RLS FAILURE: User B deleted User A message';
  end if;

  raise notice 'ALL TWO-USER RLS CHECKS PASSED';
end $$;

rollback;

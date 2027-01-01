-- Non-destructive security hardening migration:
-- 1. Strengthens RLS on public.messages (SELECT, INSERT, UPDATE, DELETE) so every operation
--    verifies BOTH message ownership (user_id = auth.uid()) AND parent conversation ownership.
-- 2. Strengthens UPDATE policy on public.profiles with explicit WITH CHECK.
-- 3. Adds database-backed message idempotency via public.chat_requests and messages.client_request_id.
-- Preserves all existing conversations, messages, profiles, and login history.

-- ============================================================================
-- 1. Strengthen RLS on public.messages
-- ============================================================================
alter table public.conversations enable row level security;
alter table public.messages enable row level security;

drop policy if exists "own msg all" on public.messages;
drop policy if exists "messages_select_own_conversation" on public.messages;
drop policy if exists "messages_insert_own_conversation" on public.messages;
drop policy if exists "messages_update_own_conversation" on public.messages;
drop policy if exists "messages_delete_own_conversation" on public.messages;

create policy "messages_select_own_conversation"
  on public.messages
  for select
  to authenticated
  using (
    user_id = auth.uid()
    and exists (
      select 1
      from public.conversations c
      where c.id = messages.conversation_id
        and c.user_id = auth.uid()
    )
  );

create policy "messages_insert_own_conversation"
  on public.messages
  for insert
  to authenticated
  with check (
    user_id = auth.uid()
    and exists (
      select 1
      from public.conversations c
      where c.id = messages.conversation_id
        and c.user_id = auth.uid()
    )
  );

create policy "messages_update_own_conversation"
  on public.messages
  for update
  to authenticated
  using (
    user_id = auth.uid()
    and exists (
      select 1
      from public.conversations c
      where c.id = messages.conversation_id
        and c.user_id = auth.uid()
    )
  )
  with check (
    user_id = auth.uid()
    and exists (
      select 1
      from public.conversations c
      where c.id = messages.conversation_id
        and c.user_id = auth.uid()
    )
  );

create policy "messages_delete_own_conversation"
  on public.messages
  for delete
  to authenticated
  using (
    user_id = auth.uid()
    and exists (
      select 1
      from public.conversations c
      where c.id = messages.conversation_id
        and c.user_id = auth.uid()
    )
  );

-- Strengthen profiles UPDATE policy with explicit WITH CHECK
drop policy if exists "own profile update" on public.profiles;
create policy "own profile update"
  on public.profiles
  for update
  to authenticated
  using (id = auth.uid())
  with check (id = auth.uid());

-- ============================================================================
-- 2. Database-backed message idempotency
-- ============================================================================
alter table public.messages
  add column if not exists client_request_id uuid;

create unique index if not exists messages_conv_role_client_request_uidx
  on public.messages (conversation_id, role, client_request_id)
  where client_request_id is not null;

create table if not exists public.chat_requests (
  request_id uuid primary key,
  conversation_id uuid not null references public.conversations(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  status text not null check (status in ('pending', 'completed', 'failed')),
  user_message_id uuid references public.messages(id) on delete set null,
  assistant_message_id uuid references public.messages(id) on delete set null,
  reply text,
  model text,
  error_message text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists chat_requests_conv_user_idx
  on public.chat_requests (conversation_id, user_id, created_at desc);

grant select, insert, update, delete on public.chat_requests to authenticated;
grant all on public.chat_requests to service_role;

alter table public.chat_requests enable row level security;

drop policy if exists "chat_requests_select_own_conversation" on public.chat_requests;
drop policy if exists "chat_requests_insert_own_conversation" on public.chat_requests;
drop policy if exists "chat_requests_update_own_conversation" on public.chat_requests;
drop policy if exists "chat_requests_delete_own_conversation" on public.chat_requests;

create policy "chat_requests_select_own_conversation"
  on public.chat_requests
  for select
  to authenticated
  using (
    user_id = auth.uid()
    and exists (
      select 1
      from public.conversations c
      where c.id = chat_requests.conversation_id
        and c.user_id = auth.uid()
    )
  );

create policy "chat_requests_insert_own_conversation"
  on public.chat_requests
  for insert
  to authenticated
  with check (
    user_id = auth.uid()
    and exists (
      select 1
      from public.conversations c
      where c.id = chat_requests.conversation_id
        and c.user_id = auth.uid()
    )
  );

create policy "chat_requests_update_own_conversation"
  on public.chat_requests
  for update
  to authenticated
  using (
    user_id = auth.uid()
    and exists (
      select 1
      from public.conversations c
      where c.id = chat_requests.conversation_id
        and c.user_id = auth.uid()
    )
  )
  with check (
    user_id = auth.uid()
    and exists (
      select 1
      from public.conversations c
      where c.id = chat_requests.conversation_id
        and c.user_id = auth.uid()
    )
  );

create policy "chat_requests_delete_own_conversation"
  on public.chat_requests
  for delete
  to authenticated
  using (
    user_id = auth.uid()
    and exists (
      select 1
      from public.conversations c
      where c.id = chat_requests.conversation_id
        and c.user_id = auth.uid()
    )
  );

-- Database Rollback Script for:
--   1. supabase/migrations/20261230153000_chat_request_payload_hash.sql
--   2. supabase/migrations/20261230150000_harden_rls_and_idempotency.sql
--
-- IMPORTANT — APPLICATION ROLLBACK vs. DATABASE ROLLBACK:
--   * Application Rollback ONLY (recommended first response):
--     Because both 20261230* migrations are additive and backwards-compatible
--     with `main` (ada2e70), rolling Vercel back to `dpl_AETwye5AnbrNoS7RbdkNdrrtUsJr`
--     does NOT require running this database rollback script. Keeping the
--     hardened RLS policies in place is strictly safer while investigating.
--   * Full Database Rollback (run ONLY if you must revert the database schema
--     and RLS policies back to the pre-20261230 baseline):
--     1. Roll back the Vercel application deployment to `dpl_AETwye5AnbrNoS7RbdkNdrrtUsJr`
--        FIRST (running `audit-fix` against a rolled-back DB returns HTTP 503
--        by design because `chat_requests` / `request_hash` fail closed).
--     2. Execute this script inside a single transaction.
--     3. Preserves all existing rows in public.profiles, public.conversations,
--        public.messages, and public.login_history, and keeps RLS enabled on all tables.
--     4. If you plan to re-apply the 20261230* migrations later via Supabase CLI,
--        also mark them reverted in migration history:
--          supabase migration repair --status reverted 20261230153000 20261230150000 --remote=shiiwucwfkqkjzzpnato

begin;

-- ============================================================================
-- 1. Restore original public.messages RLS policy ("own msg all")
--    from 20260531170608_503938a8-7324-40dd-82cf-69638a5b2cf4.sql
-- ============================================================================
alter table public.messages enable row level security;

drop policy if exists "messages_select_own_conversation" on public.messages;
drop policy if exists "messages_insert_own_conversation" on public.messages;
drop policy if exists "messages_update_own_conversation" on public.messages;
drop policy if exists "messages_delete_own_conversation" on public.messages;
drop policy if exists "own msg all" on public.messages;

create policy "own msg all"
  on public.messages
  for all
  to authenticated
  using (user_id = auth.uid())
  with check (user_id = auth.uid());

-- ============================================================================
-- 2. Restore original public.profiles UPDATE RLS policy ("own profile update")
--    from 20260531170608_503938a8-7324-40dd-82cf-69638a5b2cf4.sql
-- ============================================================================
alter table public.profiles enable row level security;

drop policy if exists "own profile update" on public.profiles;

create policy "own profile update"
  on public.profiles
  for update
  to authenticated
  using (id = auth.uid());

-- ============================================================================
-- 3. Remove public.chat_requests RLS policies, index, and table
--    (includes request_hash column added in 20261230153000)
--    Safe: chat_requests only holds outbound FKs to conversations/messages.
-- ============================================================================
drop policy if exists "chat_requests_select_own_conversation" on public.chat_requests;
drop policy if exists "chat_requests_insert_own_conversation" on public.chat_requests;
drop policy if exists "chat_requests_update_own_conversation" on public.chat_requests;
drop policy if exists "chat_requests_delete_own_conversation" on public.chat_requests;

drop index if exists public.chat_requests_conv_user_idx;
drop table if exists public.chat_requests;

-- ============================================================================
-- 4. Remove public.messages idempotency index and client_request_id column
--    Preserves all existing rows and original columns in public.messages.
-- ============================================================================
drop index if exists public.messages_conv_role_client_request_uidx;

alter table public.messages
  drop column if exists client_request_id;

commit;

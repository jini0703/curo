-- Non-destructive migration: binds each idempotency request_id in public.chat_requests
-- to a SHA-256 hash of (user_id, conversation_id, submitted user message) so reusing
-- a request_id with a different payload can be rejected with HTTP 409 Conflict.
-- Preserves all existing rows in public.chat_requests, public.messages, and public.conversations.

alter table public.chat_requests
  add column if not exists request_hash text;

comment on column public.chat_requests.request_hash is
  'SHA-256 hex digest binding request_id to (user_id, conversation_id, userText) to reject mismatched retries with HTTP 409.';

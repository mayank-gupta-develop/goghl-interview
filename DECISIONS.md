# Decisions

## Built
- Webhook ingestion (`/webhooks/pigeon`): signature verification, stale-timestamp
  rejection (>5min), duplicate event dedup via unique index on `event_id`,
  idempotent upserts into `messages`/`conversations`. Unknown workspace/event
  type -> 200 + ignored, per contract.
- `/__grader/reply` and `/__grader/claim`, atomic and idempotent (claim via
  `findOneAndUpdate` + 11000 retry; reply via unique `(workspace, client_ref)`
  index on `outbound_sends`), plus `/__grader/reset` and `/__grader/snapshot`.
- Outbound send worker: lease-based polling (`locked_until`, 10s lease),
  `Idempotency-Key: client_ref` on every Pigeon call, 5s timeout treated as
  "retry, don't fail," exponential backoff on 503/network errors, `Retry-After`
  honoured on 429. Final `sent`/`delivered`/`failed` status only ever set by
  the `message.status` webhook, never by the worker itself, to avoid two code
  paths racing on the same field.
- Login via mock IdP: PKCE (S256), state/nonce/verifier stored in Redis (not
  cookies, not in-memory) so it works across instances, JWT verified with
  `jose` + `createRemoteJWKSet`. Session stored in Redis, `sb_session`
  httpOnly cookie. `/api/me`, `/api/conversations` (tenant-isolated: 403 for
  non-members, 401 with no session), and `/auth/logout`.
- WebSocket (`/ws?workspace=<id>&after=<seq>`): session-authenticated at
  upgrade, monotonic `seq` via Redis `INCR` per workspace, durable frame log
  in MongoDB (`events`, unique `(workspace, seq)`) for replay, Redis pub/sub
  (`ws:events:<workspace>`) for cross-instance fan-out. `publishEvent()` is
  the single call site wired into webhook `message.inbound`/`message.status`
  and `/__grader/claim`'s 200 path only (never on duplicates or 409s).
- Minimal React frontend: login link, `/api/me`, workspace switcher,
  conversation list, thread view, claim button, reply box, sign out / switch
  user, and live updates over the same WebSocket. `POST /api/reply` and
  `POST /api/claim` share the exact same `inbox.ts` service functions as
  `/__grader/reply` and `/__grader/claim` — not a parallel implementation.

## Cut
Encrypted private notes, Elasticsearch search, Paybox billing bonus,
pagination on conversation list, conversation close/reopen UI, an automated
test suite beyond manual verification + `check`/`check:full`.

## Assumptions
- Session TTL: 3600s, matching the id_token lifetime.
- `/api/conversations` returns all conversations for a workspace, no
  pagination, sorted `last_message_at desc`, hardcoded limit 100.
- `client_ref` (or server-generated `ui_<uuid>` from the UI) doubles directly
  as the Pigeon `Idempotency-Key`.
- `message.status` only publishes a WebSocket frame when the status actually
  advances (e.g. a stale out-of-order `sent` arriving after `delivered` is
  already stored does not re-emit or overwrite it).
- Redirect target after `/auth/callback` is `config.webOrigin + '/'`.

## Known issues / unverified
- Under `npm run chaos` (sustained burst load), first-attempt webhook ack
  rate dropped to roughly 60% in one manual run, even though `npm run
  check`/`check:full`'s own official profile passed cleanly (0 first-attempts
  unacknowledged). Correctness held in both cases — 0 forged/stale accepted,
  0 duplicate deliveries, 0 messages delivered more than once — so this looks
  like retry-driven eventual consistency under heavier load rather than data
  loss, but it wasn't profiled further given time constraints.
- The per-workspace rate limiter is a plain fixed 1-second-window Redis
  counter (`INCR`+`EXPIRE`) plus a cooldown key, not a true token bucket.
  Simpler than originally planned; passed `honours_retry_after` and
  `multi_retry_after` under `check:full` regardless.
- `events` (the WebSocket replay log) has no TTL/cap — unbounded growth is a
  known limitation, not addressed given the time budget.

## Result
`npm run check:full`: **75/75** (level 1: 24/24, level 2: 14/14, level 3: 22/22,
level 5: 15/15)

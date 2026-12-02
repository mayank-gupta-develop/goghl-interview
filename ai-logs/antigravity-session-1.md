# Antigravity Session Log — Switchboard Build

## System / Rules Prompt (given at start of session)

RULES YOU MUST FOLLOW IN EVERY RESPONSE, NO EXCEPTIONS:
1. Do not write code until I approve your plan. Plan first: files, data model, failure modes handled.
2. If unsure about a library's API or behavior, say "not certain, verify this" — never invent function names or config options.
3. Never assume a requirement I haven't stated. Flag ambiguity instead of guessing.
4. Nothing may live only in memory. Everything survives process kill, multiple instances, and duplicate requests, via MongoDB or Redis.
5. Every write that could repeat (retry, duplicate, two instances) must be idempotent via unique index, atomic op, or Redis SET NX/INCR — never read-then-write as separate steps.
6. State explicitly, for every endpoint, what happens on restart mid-request and on two instances hitting it at once.
7. Be precise, not generic ("this ensures reliability" is not an answer).
8. Stop after each step below and wait for my go-ahead before the next one.

PROJECT: Switchboard — a shared team inbox. Build order fixed:
- Step 1: Pigeon webhook (storage + dedup)
- Step 2: /__grader/reply and /__grader/claim
- Step 3: confirm `npm run check` passes level 1
- Step 4: Login (IdP, PKCE) + /api/me + /api/conversations
- Step 5: WebSocket with seq/after replay
- Step 6: Minimal React frontend
- Step 7: Crash/multi-instance hardening (verification, not rewrite)

(Full exact contract for webhook responses, grader endpoints, Pigeon send behavior, and data model guidance was included in the prompt — see PIGEON.md and BRIEF.md in the repo for the authoritative version.)

---

## STEP 1 — Pigeon Webhook (storage + dedup)

### Prompt
Asked for plan only (no code): exact Mongo schema for raw events + parsed messages; exact order of operations (verify signature → check timestamp → parse → check duplicate id → store → respond); confirmation that storage completes before any 2xx; open questions on ambiguity.

### Plan (Antigravity's response, summarized)
- **webhook_events**: `{ event_id, header_event_id, type, workspace, occurred_at, raw_body, payload, status: received|processed|ignored, received_at, processed_at }`, unique index on `event_id`.
- **messages**: `{ workspace, contact, direction, message_id, event_id, text, occurred_at, created_at }`, unique index `{workspace, message_id}`, plus `{workspace, contact, occurred_at, message_id}` for ordered reads.
- **conversations**: `{ workspace, contact, assignee, status, last_message_at, created_at, updated_at }`, unique `{workspace, contact}`.
- **outbound_sends**: unique `{workspace, client_ref}`, status field, monotonic status updates (sent only from queued; delivered/failed from queued|sent).
- Order of ops: raw body via `express.raw()` → verify HMAC signature (401 on mismatch) → check timestamp >300s old (401) → parse JSON + validate domain fields (400 on failure) → atomic `insertOne` into webhook_events keyed by `event_id` (11000 duplicate handling: if status processed/ignored return 200 immediately; if status received, continue through to finish the write) → domain write (messages/conversations upsert) → mark webhook_events processed → respond 200. Any other DB error → 500 (forces Pigeon retry), never 2xx until durably stored.
- Open questions raised: dedup by body.id vs header event-id; reject future timestamps?; missing domain fields → 400 or ignore?; tie-break for identical timestamps.

### Decisions given
1. Dedup by `body.id` only, ignore header event-id matching.
2. Only reject timestamps that are too OLD (>300s). Do not reject future timestamps.
3. Missing/invalid domain fields → 400 (same bucket as unparseable body).
4. Tie-break by `(occurred_at ASC, message_id ASC)`.
5. Drop the writeConcern question, use Mongo defaults.

Plan approved, told to build.

### Build result
- `db.ts`: document interfaces + `ensureIndexes()` for all 4 collections.
- `webhooks.ts`: `POST /webhooks/pigeon` using `express.raw()`, full signature/timestamp/parse/dedup/domain-write pipeline exactly as planned. Unknown workspace/type → ignored + 200. Storage errors → 500.
- `index.ts`: mounted webhook route before `express.json()`, awaits `ensureIndexes()` before listen.
- Verified: `npm run typecheck` passed.
- Live verification (manual): valid inbound → 200, duplicate id → 200 no dup write, forged signature → 401, stale timestamp → 401, bad JSON → 400, unknown type → 200, unknown workspace → 200, status for unsent client_ref → 200. MongoDB confirmed directly via mongosh: correct collections populated, no duplicates.

Confirmed working against real Mongo data, committed.

---

## STEP 2 — /__grader/reply and /__grader/claim

### Prompt
Exact contract given for both endpoints (see repo BRIEF.md). Asked for plan only: exact `findOneAndUpdate` filter/update for the claim race, exact sequence for reply (what's stored before 202, what happens to the Pigeon call after).

### Plan (summarized)
- **Claim**: `findOneAndUpdate({workspace, contact, $or:[{assignee:null},{assignee:agent}]}, {$set:{assignee:agent}, $setOnInsert:{...}}, {upsert:true})`. On 11000 (simultaneous first-insert by 6 agents), retry without upsert — exactly one agent ends up with `assignee===agent` and gets 200, rest get 409.
- **Reply**: validate token/body → upsert conversation → `insertOne` into `outbound_sends` keyed by `(workspace, client_ref)` (11000 → return 202 "duplicate", no re-send) → respond 202 immediately after durable Mongo write, do not wait on Pigeon → background worker (polling `outbound_sends`, Mongo-lease pattern with `locked_until`, Redis-shared rate limit + cool-off) performs the actual Pigeon call, handles 429/503/12s-slow-success without resending.
- Proposed Lua-script rate limiter initially.

### Decision given
Simplify: no Lua script. Plain `ioredis` `INCR` + `EXPIRE` on first increment for the per-workspace rate window; keep cool-off key as `SET ... PX ... NX`. Also: confirm Step 1 is actually storing to Mongo before building more.

### Build result
- Verified Step 1 live against real Pigeon + Mongo (documented above) before continuing.
- `outbound.ts`: plain ioredis rate limiter (`pigeon:rl:<ws>:<sec>` INCR+EXPIRE, limit 4/sec) + `pigeon:cooloff:<ws>` key; Mongo-based worker pool (concurrency 6, poll 200ms) claiming jobs via `findOneAndUpdate` with 25s lock; calls Pigeon with `Idempotency-Key: client_ref`, 20s abort timeout; sets `accepted_at`/`provider_message_id` on 200 without touching `status` (left for webhook); sets cool-off on 429 (Retry-After) and 503 (NX, 800ms) with exponential backoff on repeated failures.
- `grader.ts`: `requireGraderToken` middleware; `/claim` and `/reply` exactly per plan.
- `index.ts`: mounts grader router, starts outbound worker.
- Typecheck passed. Manual curl verification: 401 on bad token, 200 on new claim, 200 on same-agent re-claim, 409 on different agent, 202 on new reply, 202+duplicate on repeated client_ref, 400 on unknown workspace. Confirmed via Pigeon's `/__admin/report` that only one real send happened for the duplicate client_ref.

Fully verified manually, committed.

---

## STEP 3 — /__grader/reset, /__grader/snapshot, npm run check

### Prompt
Exact contract given (see repo BRIEF.md). Asked for plan: what gets deleted, exact Mongo query for snapshot shape, then how to run `npm run check` and read a passing level-1 result.

### Plan (summarized)
- **Reset**: `deleteMany({})` on all 4 collections (not `.drop()`, to preserve indexes); Redis `SCAN`+`DEL` on `pigeon:*` keys only (session keys from Step 4 untouched); respond 200 only after all deletes resolve.
- **Snapshot**: parallel Mongo queries on conversations/messages/outbound_sends, assembled into the exact `{workspaces: {<ws>: {contacts: {<contact>: {inbound, assignee}}, outbound: {<client_ref>: status}}}}` shape, sorted by the existing `(workspace, contact, occurred_at, message_id)` index.

Plan approved, built.

### Build result
- `grader.ts` extended with `/reset` and `/snapshot`.
- Instructed to stop dev server before running `npm run check` (port conflict).
- Ran `npm run check`: **Level 1 passed 24/24** (all sub-checks PASS: inbound_complete, inbound_no_duplicates, inbound_order, isolation, rejects_forged, rejects_stale, ack_speed, outbound_exactly_once, honours_retry_after, status_lifecycle, claim_atomic, outage_recovery).

Confirmed, committed, pushed.

---

## STEP 4 — Login via mock IdP (PKCE)

### Prompt
Exact IdP contract given (issuer, discovery endpoint, PKCE S256-only, client id/secret, 3 registered redirect URIs, RS256 id_token with rotating signing key via /jwks, 1hr token lifetime, single-use 60s-expiry codes, 5 test users with workspace/role claims). Endpoints to build: `GET /auth/login`, `GET /auth/callback`, `GET /api/me`, `GET /api/conversations?workspace=<id>`. Asked for plan only: PKCE verifier storage mechanism (must be Redis-backed, not in-memory, for multi-instance), session storage mechanism (same constraint), JWT verification library choice with explicit uncertainty disclosure if unfamiliar, open questions.

### Plan (summarized)
- PKCE verifier + state + nonce stored in Redis (`oidc:state:<state>`, 5min TTL), not cookies, not in-memory.
- Session stored in Redis (`session:<id>`), httpOnly cookie holding only the session id.
- Proposed either hand-rolled `node:crypto` JWT verification (flagged explicit uncertainty around JWK-to-KeyObject conversion) or `jose` library (not yet installed, would verify its exact API before coding rather than assume).
- Open questions: JWT lib choice; session TTL; /api/conversations response shape/pagination; redirect target after callback.

### Decisions given
1. Use `jose` (`jwtVerify` + `createRemoteJWKSet`) — removes the hand-rolled-crypto uncertainty entirely.
2. Session TTL: 3600s, matching id_token lifetime.
3. `/api/conversations` shape: `{conversations: [{workspace, contact, assignee, status, last_message_at}]}`, sorted by `last_message_at desc`, hardcoded limit 100, no pagination.
4. Redirect after callback: `config.webOrigin + '/'`.
Told: build now, make simplest reasonable assumption on any further ambiguity and note it, stop after Step 4 for manual verification — do not auto-proceed to Step 5.

### Build result
- `jose` added to package.json.
- `auth.ts` middleware: cookie parsing + Redis session lookup + `requireSession`.
- `auth.ts` routes: `/auth/login` (generates PKCE verifier/challenge/state/nonce, stores in Redis, redirects to IdP `/authorize`); `/auth/callback` (atomic `GETDEL` of state from Redis, exchanges code at `/token`, verifies id_token via `jose` `jwtVerify`+`createRemoteJWKSet` with 0 cooldown so key rotation is picked up immediately, checks nonce, creates Redis session, sets `sb_session` httpOnly cookie, redirects to web origin).
- `api.ts`: `/api/me` (401 without session, else returns sub+workspaces), `/api/conversations` (400 missing workspace, 403 not a member, 200 with sorted conversation list, limit 100).
- `index.ts`: mounted both routers.
- Assumptions noted: 0-second JWKS cooldown for immediate key-rotation pickup; sent `client_secret` alongside PKCE; cookie named `sb_session`.
- Typecheck passed. Given exact manual curl verification steps (unauthenticated checks, full PKCE flow via curl simulating `u_ben`, tenant isolation check).

### Manual verification issues encountered and resolved (outside Antigravity, in terminal)
- First attempt: `awk -F': ' '/^location:/I'` — BSD awk on macOS doesn't support the `/I` case-insensitive flag, silently matched every header line instead of just `Location:`, producing garbage `AUTH_URL`/`CB_URL`. **Fix**: switched to `grep -i '^location:' | head -1 | cut -d' ' -f2- | tr -d '\r'`.
- Second attempt (after fixing grep): ran `curl -i -c /tmp/sb_cookies.txt "$CB_URL"` **twice** by accident. First call succeeded (302, cookie set) — proof the flow works. Second call reused the already-consumed single-use code/state, correctly got `400 invalid or expired state` — but `-c` overwrote the cookie jar with an empty/invalid one even on failure, destroying the valid session. Root cause was command sequencing, not a server bug.
- Re-ran the clean sequence exactly once per step: **200** on `/api/me` (`u_ben`, `ws_acme:agent`), **200** then **403** on `/api/conversations` for `ws_acme` then `ws_globex`. Step 4 confirmed working, committed.

Proceed-to-Step-5 given after confirmation.

---

## STEP 5 — WebSocket with seq/after replay

### Prompt
Exact contract given (see repo BRIEF.md: `GET /ws?workspace=<id>&after=<n>`, auth via session cookie at upgrade, monotonic `seq` per workspace via Redis, durable storage for replay, Redis pub/sub for cross-instance fan-out, 3 frame shapes). Fast decisions given up front rather than asked as a plan:
1. Use `ws` package directly, not socket.io (raw JSON frames + exact query params required).
2. `seq` via Redis `INCR workspace:seq:<id>` (shared across instances).
3. Durable event log: new Mongo collection `events`, unique index `(workspace, seq)`.
4. Cross-instance delivery: Redis pub/sub channel `ws:events:<workspace>`; single `publishEvent(workspace, type, payload)` function doing INCR → Mongo insert → PUBLISH; call sites left as `// TODO` if webhook/reply/claim handlers aren't wired yet, but WS plumbing built and testable against a hand-written test event regardless.
5. Exact connection-handling sequence for the upgrade: auth check → refuse upgrade before handshake completes if unauthenticated/not-a-member → subscribe to Redis channel first (buffering) → query Mongo backlog if `after` given → flush backlog → flush buffered live messages deduped against backlog → stream live → unsubscribe on close.
6. Frame shape: `{seq, type, ...payload}`.
7. `events` collection unbounded, no TTL — noted as a known limitation, not to be fixed now.
Told: build now, stop after, do not auto-proceed to wiring/Step 6 — manual verification required first.

### Build result
- `ws`/`@types/ws` added.
- `db.ts`: `EventDoc` + unique index `{workspace:1, seq:1}`.
- `events.ts`: `publishEvent()` exactly as specified (INCR → Mongo insert → PUBLISH).
- `ws.ts`: `attachWebSocketServer()` using `WebSocketServer({noServer:true})`; validates path/workspace/`after`/session/membership on upgrade, refusing via raw socket response + `destroy()` before handshake; per-connection dedicated Redis subscriber; buffers live messages during backlog fetch; flushes backlog then deduped buffer then live stream; cleans up on close.
- `index.ts`: attached WS server.
- `webhooks.ts`/`grader.ts`: left `// TODO: call publishEvent(...)` markers at the three call sites, not wired yet by design (clean WS-only testing first).
- `/__grader/reset` extended to also clear `events` and `workspace:seq:*`.
- Assumptions: one dedicated Redis subscriber connection per WS connection; `after` must be a non-negative integer, `after=0` replays from `seq>=1`.
- Typecheck passed. Given exact manual verification script: obtain a `u_ben` cookie via curl: confirmed unauthenticated connect refused, wrong-workspace (`ws_globex`) connect refused, authenticated `ws_acme` connect succeeds; published two test events directly via `publishEvent()` in a second terminal; confirmed `after=<s1>` replay delivered only the second event, none at or before the replay point resent.

---

## Wiring publishEvent + hardening outbound worker

### Prompt
Fast decisions given:
1. Wire `publishEvent` into exactly three places: webhook `message.inbound` (only after Mongo upsert succeeds, only on first processing of an event id, never on an already-processed duplicate), webhook `message.status` (only when `applyOutboundStatus` returns `'processed'`, never on `'ignored'`), `/__grader/claim` (only on the 200/success path, never on 409). No synthetic `'queued'` event on reply.
2. Outbound worker spec, in detail: lease pattern via `findOneAndUpdate` with `locked_until = now+10s`; `Idempotency-Key: client_ref` on every send; 5s request timeout, and on timeout do NOT treat as failure — leave `status:'queued'`, clear lock, let next poll retry with same idempotency key; on 429 read `Retry-After` and reschedule, status stays queued; on 503/network error, exponential backoff with `attempts++`, status stays queued; on 200, do NOT set `status:'sent'` (that's the webhook's job) — just record `provider_message_id`/an accepted marker so the poller skips the row without racing the webhook; call `kickOutboundWorker()` again after each claim/update if more rows may be pending; call it once on process start for crash-recovery.
3. Do not touch existing rate-limiter/cool-off Redis keys; build a Redis token bucket only if one doesn't already exist.
Told: build now, stop after for manual verification (`npm run inbound`, manual `/__grader/reply`, `npm run chaos`) before Step 6.

### Build result
- `webhooks.ts`: finalizes `webhook_events` atomically via `findOneAndUpdate` keyed on `status:'received'` transitioning to a final status, calling `publishEvent` only when that finalize call actually matched (i.e., first time, never on duplicates). `message.inbound` publishes `{contact, message_id}`. `message.status` publishes `{contact, client_ref, status}` only when `applyOutboundStatus` reports `'processed'` with a transitioned contact (never on `'ignored'`, and never republishing a stale status if an out-of-order webhook arrives after a later one already landed).
- `grader.ts`: `/claim` publishes `conversation.assigned` only on the 200 path.
- `outbound.ts`: lock duration 10s, fetch timeout 5s; timeout/abort → status stays queued, lock cleared, small 200ms re-schedule, no `attempts` increment, retries with same idempotency key; 503/network error → `attempts++` with `min(2^attempts,30)s` backoff; 429 → reads `Retry-After`, sets Redis cool-off + reschedule; 200 → sets `accepted_at`+`provider_message_id`, leaves `status` alone for the webhook to transition; `runSlot()` drains continuously and re-kicks itself; `startOutboundWorker()` kicks once on boot. Existing plain-ioredis rate limiter (fixed 1s window, 4/sec, + cool-off key) kept as-is, not replaced with a token bucket.
- Assumptions noted: `publishEvent` on `message.status` only fires when the status actually advances (prevents a stale out-of-order `sent` frame after `delivered` already landed); included `contact` in the `message.status` frame; kept existing rate limiter design rather than building a new token bucket; 200ms (not 0ms) re-schedule delay after a timeout.
- Typecheck passed. Manual verification commands given: `npm run inbound`, manual `/__grader/reply` via curl, `npm run chaos` + `npm run report`.

---

## DECISIONS.md draft (requested earlier, not yet finalized at this point)

```markdown
# Decisions

## Built
PKCE login via mock IdP, Redis sessions, /api/me, /api/conversations (tenant-isolated).
Webhook ingestion with signature verify + dedup + idempotent upserts.
/__grader/reply and /__grader/claim, idempotent/atomic.
Outbound send worker: lease-based polling, Idempotency-Key, retry/backoff on 429/503/timeout.
WebSocket with seq/after replay via Redis pub/sub + Mongo-backed frame log.

## Cut
Encrypted private notes, Elasticsearch search, Paybox billing, pagination,
close/reopen UI, automated test suite (manual verification only).

## Assumptions
Session TTL 1hr (matches id_token). No pagination on conversation list.
client_ref doubles as Pigeon Idempotency-Key.

## Known issues / unverified
[fill in honestly once you've run check:full — e.g. "didn't get to run
check:full with 3 instances; level 3 behavior under real crash is untested"]
```

Antigravity asked for clarification on whether to proceed to Step 6 or jump straight to Step 7 given this was pasted; was told to proceed to Step 6.

---

## STEP 6 — Minimal React frontend

### Prompt
Build ONLY the minimal frontend in `scaffold/web`:
1. Login link → `http://localhost:4000/auth/login` (full page nav, not fetch).
2. After redirect, call `GET /api/me` with `credentials:'include'`.
3. Workspace picker if more than one workspace.
4. Conversation list via `GET /api/conversations?workspace=<id>`.
5. Click conversation → thread view; add `GET /api/conversations/:contact/messages?workspace=<id>` if it doesn't exist.
6. Reply box → `POST /api/reply {workspace, contact, text}` generating its own `client_ref` server-side, reusing `/__grader/reply`'s internal logic (same idempotent path, not a parallel implementation).
7. Claim button → `POST /api/claim {workspace, contact}` using the logged-in user's `sub`, reusing `/__grader/claim`'s logic.
8. Connect to `GET /ws?workspace=<id>` and update UI live on frames.
No styling, no routing library, no state management library — plain `useState`/`useEffect`/`fetch`.
Told: give a one-paragraph plan, then build directly (no multi-section plan, time critical).

### Plan given (one paragraph)
Extract the atomic claim and reply-queueing logic from `grader.ts` into a shared `inbox.ts` service so both `/__grader/*` and the new session-authenticated `/api/*` routes run through the identical idempotent Mongo/Redis code paths; then build a single-component React UI in `App.tsx` using plain `useState`/`useEffect`/`fetch` (`credentials:'include'`) and a same-origin WebSocket (`/ws?workspace=<id>` with `after=<seq>` reconnect) for login, workspace switching, conversation listing, thread viewing, claiming, and replying.

### Build result
- `inbox.ts`: shared `claimConversation(workspace, contact, agent)` (atomic `findOneAndUpdate` + 11000 retry + `publishEvent` on success) and `queueReply(workspace, contact, text, clientRef)` (conversation upsert + `outbound_sends` insert + `kickOutboundWorker()`), used by both grader and api routes — same code path, no duplicate logic.
- `api.ts`: `GET /api/conversations/:contact/messages?workspace=<id>` (merged inbound+outbound oldest-first, behind `requireSession` + membership check); `POST /api/reply` (generates `ui_<uuid>` server-side, calls `queueReply()`, returns 202); `POST /api/claim` (calls `claimConversation()` with `req.session.sub`, returns 200/409).
- `App.tsx`: unauthenticated state shows login link; loads `/api/me`; workspace switcher if multiple; loads conversation list; opens thread on click; claim button; reply box; WebSocket connection with `after=<lastSeq>` reconnect logic updating inbound messages, outbound status, and assignment live.
- Verified: server typecheck passed, web typecheck passed, `vite build` passed.
- Stopped for manual verification before Step 7 (`npm run check:full` + `DECISIONS.md`).

---

## Manual verification: npm run check:full (outside Antigravity, in terminal)

Ran `npm run check:full` after stopping the dev server. Full result:

```
Switchboard check, profile "full".

Level 1: one instance, a bad network
  PASS  4/4   inbound_complete            169 of 169 genuine messages stored
  PASS  3/3   inbound_no_duplicates       0 duplicate entries
  PASS  3/3   inbound_order               0 out-of-order positions
  PASS  2/2   isolation                   0 messages under wrong workspace/contact
  PASS  2/2   rejects_forged              0 of 6 forged webhooks accepted
  PASS  1/1   rejects_stale               0 of 3 replayed webhooks accepted
  PASS  1/1   ack_speed                   p95 18 ms, 0 first attempts not acked
  PASS  2/2   outbound_exactly_once       12 of 12 reached carrier, 0 more than once
  PASS  1/1   honours_retry_after         0 requests sent inside Retry-After window
  PASS  1/1   status_lifecycle            12 of 12 final statuses match carrier
  PASS  2/2   claim_atomic                5 of 5 exactly one winner out of six
  PASS  2/2   outage_recovery             6 of 6 delivered after 8s outage, 0 duplicates

Level 2: one instance, killed without warning and restarted
  PASS  3/3   crash_inbound_complete      182 of 182 stored (killed at 12s, down 4s)
  PASS  2/2   crash_inbound_no_dupes      0 duplicates
  PASS  2/2   crash_inbound_order         0 out-of-order
  PASS  4/4   crash_sends_delivered       12 of 12 accepted replies reached carrier after restart
  PASS  2/2   crash_sends_once            0 delivered more than once
  PASS  1/1   crash_sends_status          12 of 12 final statuses match carrier

Level 3: 2 instances behind a load balancer
  PASS  2/2   multi_inbound_complete      174 of 174 stored
  PASS  2/2   multi_inbound_no_dupes      0 duplicates
  PASS  2/2   multi_inbound_order         0 out-of-order
  PASS  3/3   multi_claim                 5 of 5 exactly one winner out of six
  PASS  3/3   multi_sends_once            24 of 24 reached carrier, 0 more than once
  PASS  3/3   multi_retry_after           0 requests sent inside Retry-After window (per-workspace, not per-instance)
  PASS  5/5   failover_delivered          12 of 12 reached carrier within 60s of one instance dying, 0 more than once
  PASS  2/2   failover_status             12 of 12 final statuses match carrier

Level 5: login, tenant isolation, real time, 2 instances
  PASS  3/3   login                       signed in as u_ben; /api/me correct
  PASS  1/1   me_needs_session            401 without session
  PASS  3/3   api_tenant_isolation        200 own workspace, 403 other workspace, 401 no session
  PASS  2/2   socket_refuses_strangers    WS refused without session and for non-member workspace
  PASS  3/3   socket_live                 6 of 6 new messages arrived within 5s, seq increasing
  PASS  3/3   socket_replay               4 of 4 messages replayed correctly after reconnect with after=6

Score 75 of 75   level 1: 24/24   level 2: 14/14   level 3: 22/22   level 5: 15/15
Written to CHECK_REPORT.json.
```

All 75/75 points across every automated level passed on this run.
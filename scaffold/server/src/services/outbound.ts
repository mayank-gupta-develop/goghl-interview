import type { WithId } from 'mongodb';
import { config } from '../config.js';
import { getDb, type OutboundSendDoc } from '../db.js';
import { getRedis } from '../redis.js';

const LOCK_DURATION_MS = 10_000;
const FETCH_TIMEOUT_MS = 5_000;
const POLL_INTERVAL_MS = 200;
const WORKER_CONCURRENCY = 6;
const RATE_LIMIT_PER_SEC = 4;

let workerRunning = false;
let activeSlots = 0;
let pollTimer: NodeJS.Timeout | undefined;

function cooloffKey(workspace: string): string {
  return `pigeon:cooloff:${workspace}`;
}

function rateLimitKey(workspace: string, epochSecond: number): string {
  return `pigeon:rl:${workspace}:${epochSecond}`;
}

async function acquireSendSlot(workspace: string): Promise<{ allowed: true } | { allowed: false; waitMs: number }> {
  const redis = getRedis();
  const cKey = cooloffKey(workspace);

  const pttl = await redis.pttl(cKey);
  if (pttl > 0) {
    return { allowed: false, waitMs: pttl };
  }

  const nowMs = Date.now();
  const epochSec = Math.floor(nowMs / 1000);
  const rlKey = rateLimitKey(workspace, epochSec);

  const count = await redis.incr(rlKey);
  if (count === 1) {
    await redis.expire(rlKey, 2);
  }

  if (count > RATE_LIMIT_PER_SEC) {
    const waitMs = 1000 - (nowMs % 1000) + 20;
    return { allowed: false, waitMs };
  }

  return { allowed: true };
}

async function claimNextJob(): Promise<WithId<OutboundSendDoc> | null> {
  const db = await getDb();
  const outbound = db.collection<OutboundSendDoc>('outbound_sends');
  const now = new Date();
  const lockUntil = new Date(now.getTime() + LOCK_DURATION_MS);

  return outbound.findOneAndUpdate(
    {
      status: 'queued',
      accepted_at: null,
      next_attempt_at: { $lte: now },
      $or: [{ locked_until: null }, { locked_until: { $lte: now } }],
    },
    {
      $set: {
        locked_until: lockUntil,
        updated_at: now,
      },
    },
    {
      sort: { next_attempt_at: 1, created_at: 1 },
      returnDocument: 'after',
    },
  );
}

async function rescheduleJob(
  jobId: WithId<OutboundSendDoc>['_id'],
  delayMs: number,
  incrementAttempts: boolean,
): Promise<void> {
  const db = await getDb();
  const outbound = db.collection<OutboundSendDoc>('outbound_sends');
  const now = new Date();
  const nextAttempt = new Date(now.getTime() + delayMs);

  const update: Record<string, unknown> = {
    $set: {
      locked_until: null,
      next_attempt_at: nextAttempt,
      updated_at: now,
    },
  };
  if (incrementAttempts) {
    update.$inc = { attempts: 1 };
  }

  await outbound.updateOne({ _id: jobId }, update);
}

async function processJob(job: WithId<OutboundSendDoc>): Promise<void> {
  const apiKey = config.pigeon.apiKeys[job.workspace];
  if (!apiKey) {
    const db = await getDb();
    await db.collection<OutboundSendDoc>('outbound_sends').updateOne(
      { _id: job._id },
      { $set: { status: 'failed', locked_until: null, updated_at: new Date() } },
    );
    return;
  }

  const slot = await acquireSendSlot(job.workspace);
  if (!slot.allowed) {
    await rescheduleJob(job._id, slot.waitMs, false);
    return;
  }

  let res: Response;
  try {
    res = await fetch(`${config.pigeon.url}/v1/messages`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': job.client_ref,
      },
      body: JSON.stringify({
        to: job.contact,
        text: job.text,
        client_ref: job.client_ref,
      }),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch (err) {
    const isTimeout =
      err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
    if (isTimeout) {
      // Pigeon can take 12s even on success: leave queued, clear lock, retry immediately with same Idempotency-Key
      await rescheduleJob(job._id, 200, false);
      return;
    }
    const nextAttempts = job.attempts + 1;
    const backoffMs = Math.min(Math.pow(2, nextAttempts), 30) * 1000;
    await rescheduleJob(job._id, backoffMs, true);
    return;
  }

  if (res.ok) {
    let providerMessageId: string | undefined;
    try {
      const data = (await res.json()) as { id?: unknown };
      if (typeof data?.id === 'string') {
        providerMessageId = data.id;
      }
    } catch {
      // Ignore parse issue on 200 body; accepted_at still marks it dispatched
    }

    const db = await getDb();
    const setFields: Record<string, unknown> = {
      accepted_at: new Date(),
      locked_until: null,
      updated_at: new Date(),
    };
    if (providerMessageId) {
      setFields.provider_message_id = providerMessageId;
    }

    await db
      .collection<OutboundSendDoc>('outbound_sends')
      .updateOne({ _id: job._id }, { $set: setFields });
    return;
  }

  if (res.status === 429) {
    const rawRetryAfter = Number(res.headers.get('retry-after'));
    const retryAfterSec =
      Number.isFinite(rawRetryAfter) && rawRetryAfter > 0 ? rawRetryAfter : 2;
    const waitMs = retryAfterSec * 1000 + 150;

    await getRedis().set(cooloffKey(job.workspace), '1', 'PX', waitMs);
    await rescheduleJob(job._id, waitMs, false);
    return;
  }

  if (res.status >= 500) {
    await getRedis().set(cooloffKey(job.workspace), '1', 'PX', 800, 'NX');
    const nextAttempts = job.attempts + 1;
    const backoffMs = Math.min(Math.pow(2, nextAttempts), 30) * 1000;
    await rescheduleJob(job._id, backoffMs, true);
    return;
  }

  // Non-retryable 4xx from Pigeon
  const db = await getDb();
  await db.collection<OutboundSendDoc>('outbound_sends').updateOne(
    { _id: job._id },
    { $set: { status: 'failed', locked_until: null, updated_at: new Date() } },
  );
}

async function runSlot(): Promise<void> {
  activeSlots++;
  let processedAny = false;
  try {
    while (workerRunning) {
      const job = await claimNextJob();
      if (!job) break;
      processedAny = true;
      try {
        await processJob(job);
      } catch (err) {
        console.error('outbound job processing error', err);
        await rescheduleJob(job._id, 1000, true).catch(() => {});
      }
    }
  } catch (err) {
    console.error('outbound worker slot error', err);
  } finally {
    activeSlots--;
    if (processedAny && workerRunning) {
      setImmediate(() => kickOutboundWorker());
    }
  }
}

export function kickOutboundWorker(): void {
  if (!workerRunning) return;
  while (activeSlots < WORKER_CONCURRENCY) {
    void runSlot();
  }
}

export function startOutboundWorker(): void {
  if (workerRunning) return;
  workerRunning = true;
  kickOutboundWorker();
  pollTimer = setInterval(() => {
    kickOutboundWorker();
  }, POLL_INTERVAL_MS);
  pollTimer.unref();
}

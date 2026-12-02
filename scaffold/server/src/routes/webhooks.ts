import crypto from 'node:crypto';
import express, { type NextFunction, type Request, type Response, Router } from 'express';
import type { Db } from 'mongodb';
import { config } from '../config.js';
import {
  getDb,
  isDuplicateKeyError,
  type ConversationDoc,
  type MessageDoc,
  type OutboundSendDoc,
  type OutboundStatus,
  type WebhookEventDoc,
} from '../db.js';
import { publishEvent } from '../events.js';

const MAX_SIGNATURE_AGE_SECONDS = 300;

interface ParsedSignature {
  t: string;
  tNum: number;
  v1Buf: Buffer;
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

function isNonEmptyString(val: unknown): val is string {
  return typeof val === 'string' && val.length > 0;
}

function isKnownWorkspace(workspace: string): boolean {
  return Object.prototype.hasOwnProperty.call(config.pigeon.apiKeys, workspace);
}

function parseSignatureHeader(headerValue: unknown): ParsedSignature | null {
  if (typeof headerValue !== 'string' || headerValue.length === 0) {
    return null;
  }

  let t: string | undefined;
  let v1: string | undefined;

  for (const part of headerValue.split(',')) {
    const trimmed = part.trim();
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) return null;
    const key = trimmed.slice(0, eqIdx).trim();
    const val = trimmed.slice(eqIdx + 1).trim();
    if (key === 't') {
      if (t !== undefined) return null;
      t = val;
    } else if (key === 'v1') {
      if (v1 !== undefined) return null;
      v1 = val;
    } else {
      return null;
    }
  }

  if (!t || !v1) return null;
  if (!/^\d+$/.test(t)) return null;
  if (!/^[0-9a-fA-F]{64}$/.test(v1)) return null;

  const tNum = Number(t);
  if (!Number.isSafeInteger(tNum)) return null;

  return {
    t,
    tNum,
    v1Buf: Buffer.from(v1, 'hex'),
  };
}

function verifySignature(rawBody: Buffer, sig: ParsedSignature): boolean {
  const signedPayload = Buffer.concat([Buffer.from(`${sig.t}.`, 'utf8'), rawBody]);
  const expected = crypto
    .createHmac('sha256', config.pigeon.webhookSecret)
    .update(signedPayload)
    .digest();

  if (expected.length !== sig.v1Buf.length) {
    return false;
  }
  return crypto.timingSafeEqual(expected, sig.v1Buf);
}

interface ParsedWebhook {
  id: string;
  type: string;
  workspace: string | null;
  occurredAt: Date | null;
  payload: Record<string, unknown>;
}

function parseAndValidatePayload(rawBody: Buffer): ParsedWebhook | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody.toString('utf8'));
  } catch {
    return null;
  }

  if (!isPlainObject(parsed)) return null;
  if (!isNonEmptyString(parsed.id) || !isNonEmptyString(parsed.type)) {
    return null;
  }

  const workspace =
    parsed.workspace === undefined
      ? null
      : isNonEmptyString(parsed.workspace)
        ? parsed.workspace
        : null;
  if (parsed.workspace !== undefined && workspace === null) {
    return null;
  }

  let occurredAt: Date | null = null;
  if (parsed.occurred_at !== undefined) {
    if (typeof parsed.occurred_at !== 'string') return null;
    const ms = Date.parse(parsed.occurred_at);
    if (Number.isNaN(ms)) return null;
    occurredAt = new Date(ms);
  }

  // Validate required domain fields for known event types (for known workspaces)
  if (parsed.type === 'message.inbound') {
    if (!workspace) return null;
    if (isKnownWorkspace(workspace)) {
      if (!occurredAt) return null;
      if (!isPlainObject(parsed.data)) return null;
      const { message_id, from, text } = parsed.data;
      if (!isNonEmptyString(message_id) || !isNonEmptyString(from) || typeof text !== 'string') {
        return null;
      }
    }
  } else if (parsed.type === 'message.status') {
    if (!workspace) return null;
    if (isKnownWorkspace(workspace)) {
      if (!isPlainObject(parsed.data)) return null;
      const { client_ref, status, message_id } = parsed.data;
      if (!isNonEmptyString(client_ref)) return null;
      if (status !== 'sent' && status !== 'delivered' && status !== 'failed') return null;
      if (message_id !== undefined && typeof message_id !== 'string') return null;
    }
  }

  return {
    id: parsed.id,
    type: parsed.type,
    workspace,
    occurredAt,
    payload: parsed,
  };
}

async function upsertInboundMessage(
  db: Db,
  eventId: string,
  workspace: string,
  occurredAt: Date,
  data: Record<string, unknown>,
  now: Date,
): Promise<void> {
  const messages = db.collection<MessageDoc>('messages');
  const messageId = data.message_id as string;
  const contact = data.from as string;
  const text = data.text as string;

  try {
    await messages.updateOne(
      { workspace, message_id: messageId },
      {
        $setOnInsert: {
          workspace,
          contact,
          direction: 'inbound',
          message_id: messageId,
          event_id: eventId,
          text,
          occurred_at: occurredAt,
          created_at: now,
        },
      },
      { upsert: true },
    );
  } catch (err) {
    if (!isDuplicateKeyError(err)) throw err;
  }

  const conversations = db.collection<ConversationDoc>('conversations');
  try {
    await conversations.updateOne(
      { workspace, contact },
      {
        $setOnInsert: {
          workspace,
          contact,
          assignee: null,
          status: 'open',
          created_at: now,
        },
        $max: {
          last_message_at: occurredAt,
          updated_at: now,
        },
      },
      { upsert: true },
    );
  } catch (err) {
    if (!isDuplicateKeyError(err)) throw err;
    await conversations.updateOne(
      { workspace, contact },
      {
        $max: {
          last_message_at: occurredAt,
          updated_at: now,
        },
      },
    );
  }
}

async function applyOutboundStatus(
  db: Db,
  workspace: string,
  data: Record<string, unknown>,
  now: Date,
): Promise<{ status: 'processed' | 'ignored'; transitionedContact?: string }> {
  const outbound = db.collection<OutboundSendDoc>('outbound_sends');
  const clientRef = data.client_ref as string;
  const nextStatus = data.status as 'sent' | 'delivered' | 'failed';
  const providerMessageId = isNonEmptyString(data.message_id) ? data.message_id : undefined;

  const allowedPrev: OutboundStatus[] =
    nextStatus === 'sent' ? ['queued'] : ['queued', 'sent'];
  const setFields: Record<string, unknown> = {
    status: nextStatus,
    updated_at: now,
  };
  if (providerMessageId) {
    setFields.provider_message_id = providerMessageId;
  }

  const updated = await outbound.findOneAndUpdate(
    { workspace, client_ref: clientRef, status: { $in: allowedPrev } },
    { $set: setFields },
    { returnDocument: 'after' },
  );

  if (updated) {
    return { status: 'processed', transitionedContact: updated.contact };
  }

  const existing = await outbound.findOne({ workspace, client_ref: clientRef });
  if (!existing) {
    return { status: 'ignored' };
  }

  if (providerMessageId && !existing.provider_message_id) {
    await outbound.updateOne(
      { workspace, client_ref: clientRef, provider_message_id: { $exists: false } },
      { $set: { provider_message_id: providerMessageId } },
    );
  }
  return { status: 'processed' };
}

export const webhooksRouter = Router();

webhooksRouter.post(
  '/pigeon',
  express.raw({ type: '*/*', limit: '2mb' }),
  async (req: Request, res: Response) => {
    const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);

    // 1. Verify signature against exact raw body bytes
    const sig = parseSignatureHeader(req.headers['x-pigeon-signature']);
    if (!sig || !verifySignature(rawBody, sig)) {
      return res.status(401).json({ error: 'invalid signature' });
    }

    // 2. Check timestamp age (only reject > 5 min old)
    const nowSec = Math.floor(Date.now() / 1000);
    if (nowSec - sig.tNum > MAX_SIGNATURE_AGE_SECONDS) {
      return res.status(401).json({ error: 'stale timestamp' });
    }

    // 3. Parse JSON body & validate required domain fields
    const parsed = parseAndValidatePayload(rawBody);
    if (!parsed) {
      return res.status(400).json({ error: 'invalid payload' });
    }

    try {
      const db = await getDb();
      const webhookEvents = db.collection<WebhookEventDoc>('webhook_events');
      const now = new Date();
      const headerEventId =
        typeof req.headers['x-pigeon-event-id'] === 'string'
          ? req.headers['x-pigeon-event-id']
          : null;

      // 4. Dedup + durable raw event insert (by body.id only)
      try {
        await webhookEvents.insertOne({
          event_id: parsed.id,
          header_event_id: headerEventId,
          type: parsed.type,
          workspace: parsed.workspace,
          occurred_at: parsed.occurredAt,
          raw_body: rawBody.toString('utf8'),
          payload: parsed.payload,
          status: 'received',
          received_at: now,
          processed_at: null,
        });
      } catch (err) {
        if (!isDuplicateKeyError(err)) {
          throw err;
        }
        const existing = await webhookEvents.findOne({ event_id: parsed.id });
        if (existing && (existing.status === 'processed' || existing.status === 'ignored')) {
          return res.status(200).json({ ok: true, duplicate: true });
        }
        // If existing.status === 'received' (prior crash or concurrent in-flight),
        // fall through to run the idempotent domain write and finalize status before 200.
      }

      // 5. Process event & persist domain records before responding 200
      let finalStatus: 'processed' | 'ignored';
      let eventToPublish:
        | { workspace: string; type: string; payload: Record<string, unknown> }
        | undefined;

      if (!parsed.workspace || !isKnownWorkspace(parsed.workspace)) {
        finalStatus = 'ignored';
      } else if (parsed.type === 'message.inbound') {
        const data = parsed.payload.data as Record<string, unknown>;
        await upsertInboundMessage(
          db,
          parsed.id,
          parsed.workspace,
          parsed.occurredAt as Date,
          data,
          now,
        );
        finalStatus = 'processed';
        eventToPublish = {
          workspace: parsed.workspace,
          type: 'message.inbound',
          payload: {
            contact: data.from as string,
            message_id: data.message_id as string,
          },
        };
      } else if (parsed.type === 'message.status') {
        const data = parsed.payload.data as Record<string, unknown>;
        const outcome = await applyOutboundStatus(db, parsed.workspace, data, now);
        finalStatus = outcome.status;
        if (outcome.status === 'processed' && outcome.transitionedContact) {
          eventToPublish = {
            workspace: parsed.workspace,
            type: 'message.status',
            payload: {
              contact: outcome.transitionedContact,
              client_ref: data.client_ref as string,
              status: data.status as string,
            },
          };
        }
      } else {
        finalStatus = 'ignored';
      }

      const finalized = await webhookEvents.findOneAndUpdate(
        { event_id: parsed.id, status: 'received' },
        { $set: { status: finalStatus, processed_at: new Date() } },
      );

      if (finalized && eventToPublish) {
        await publishEvent(
          eventToPublish.workspace,
          eventToPublish.type,
          eventToPublish.payload,
        );
      }

      return res.status(200).json({ ok: true });
    } catch {
      // Never return 2xx if durable persistence failed; Pigeon will retry.
      return res.status(500).json({ error: 'storage failure' });
    }
  },
);

// Ensure body-reader / unexpected errors never leak an unhandled 5xx for bad signatures or malformed bodies
webhooksRouter.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
  const sig = parseSignatureHeader(req.headers['x-pigeon-signature']);
  if (!sig) {
    return res.status(401).json({ error: 'invalid signature' });
  }
  const type = (err as { type?: string } | null)?.type;
  if (type === 'entity.parse.failed' || type === 'encoding.unsupported' || type === 'entity.too.large') {
    return res.status(400).json({ error: 'invalid body' });
  }
  return res.status(500).json({ error: 'internal error' });
});

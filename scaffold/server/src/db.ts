import { MongoClient, type Db } from 'mongodb';
import { config } from './config.js';

export interface WebhookEventDoc {
  event_id: string;
  header_event_id: string | null;
  type: string;
  workspace: string | null;
  occurred_at: Date | null;
  raw_body: string;
  payload: Record<string, unknown>;
  status: 'received' | 'processed' | 'ignored';
  received_at: Date;
  processed_at: Date | null;
}

export interface MessageDoc {
  workspace: string;
  contact: string;
  direction: 'inbound';
  message_id: string;
  event_id: string;
  text: string;
  occurred_at: Date;
  created_at: Date;
}

export interface ConversationDoc {
  workspace: string;
  contact: string;
  assignee: string | null;
  status: 'open' | 'closed';
  last_message_at: Date;
  created_at: Date;
  updated_at: Date;
}

export type OutboundStatus = 'queued' | 'sent' | 'delivered' | 'failed';

export interface OutboundSendDoc {
  workspace: string;
  contact: string;
  text: string;
  client_ref: string;
  status: OutboundStatus;
  accepted_at: Date | null;
  provider_message_id?: string;
  attempts: number;
  next_attempt_at: Date;
  locked_until: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface EventDoc {
  workspace: string;
  seq: number;
  type: string;
  payload: Record<string, unknown>;
  ts: Date;
}

let client: MongoClient | undefined;
let indexesPromise: Promise<void> | undefined;

// Connects on first use. Call from anywhere: const db = await getDb();
export async function getDb(): Promise<Db> {
  if (!client) {
    client = new MongoClient(config.mongoUrl);
    await client.connect();
  }
  return client.db();
}

export async function ensureIndexes(): Promise<void> {
  if (!indexesPromise) {
    indexesPromise = (async () => {
      const db = await getDb();
      await Promise.all([
        db.collection<WebhookEventDoc>('webhook_events').createIndex(
          { event_id: 1 },
          { unique: true },
        ),
        db.collection<MessageDoc>('messages').createIndex(
          { workspace: 1, message_id: 1 },
          { unique: true },
        ),
        db.collection<MessageDoc>('messages').createIndex({
          workspace: 1,
          contact: 1,
          occurred_at: 1,
          message_id: 1,
        }),
        db.collection<ConversationDoc>('conversations').createIndex(
          { workspace: 1, contact: 1 },
          { unique: true },
        ),
        db.collection<ConversationDoc>('conversations').createIndex({
          workspace: 1,
          last_message_at: -1,
        }),
        db.collection<OutboundSendDoc>('outbound_sends').createIndex(
          { workspace: 1, client_ref: 1 },
          { unique: true },
        ),
        db.collection<OutboundSendDoc>('outbound_sends').createIndex({
          status: 1,
          accepted_at: 1,
          next_attempt_at: 1,
          locked_until: 1,
        }),
        db.collection<EventDoc>('events').createIndex(
          { workspace: 1, seq: 1 },
          { unique: true },
        ),
      ]);
    })().catch((err) => {
      indexesPromise = undefined;
      throw err;
    });
  }
  return indexesPromise;
}

export function isDuplicateKeyError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { code: unknown }).code === 11000
  );
}

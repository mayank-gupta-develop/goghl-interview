import { config } from '../config.js';
import {
  getDb,
  isDuplicateKeyError,
  type ConversationDoc,
  type OutboundSendDoc,
} from '../db.js';
import { publishEvent } from '../events.js';
import { kickOutboundWorker } from './outbound.js';

export function isKnownWorkspace(workspace: string): boolean {
  return Object.prototype.hasOwnProperty.call(config.pigeon.apiKeys, workspace);
}

export async function claimConversation(
  workspace: string,
  contact: string,
  agent: string,
): Promise<
  | { ok: true; workspace: string; contact: string; assignee: string | null }
  | { ok: false }
> {
  const db = await getDb();
  const conversations = db.collection<ConversationDoc>('conversations');
  const now = new Date();
  const filter = {
    workspace,
    contact,
    $or: [{ assignee: null }, { assignee: agent }],
  };

  let doc;
  try {
    doc = await conversations.findOneAndUpdate(
      filter,
      {
        $set: {
          assignee: agent,
          updated_at: now,
        },
        $setOnInsert: {
          workspace,
          contact,
          status: 'open',
          last_message_at: now,
          created_at: now,
        },
      },
      { upsert: true, returnDocument: 'after' },
    );
  } catch (err) {
    if (!isDuplicateKeyError(err)) throw err;
    doc = await conversations.findOneAndUpdate(
      filter,
      {
        $set: {
          assignee: agent,
          updated_at: now,
        },
      },
      { returnDocument: 'after' },
    );
  }

  if (!doc) {
    return { ok: false };
  }

  await publishEvent(doc.workspace, 'conversation.assigned', {
    contact: doc.contact,
    assignee: doc.assignee,
  });

  return {
    ok: true,
    workspace: doc.workspace,
    contact: doc.contact,
    assignee: doc.assignee,
  };
}

export async function queueReply(
  workspace: string,
  contact: string,
  text: string,
  clientRef: string,
): Promise<{ duplicate: boolean; client_ref: string }> {
  const db = await getDb();
  const conversations = db.collection<ConversationDoc>('conversations');
  const outbound = db.collection<OutboundSendDoc>('outbound_sends');
  const now = new Date();

  try {
    await conversations.updateOne(
      { workspace, contact },
      {
        $setOnInsert: {
          workspace,
          contact,
          assignee: null,
          status: 'open',
          last_message_at: now,
          created_at: now,
        },
        $max: { updated_at: now },
      },
      { upsert: true },
    );
  } catch (err) {
    if (!isDuplicateKeyError(err)) throw err;
    await conversations.updateOne({ workspace, contact }, { $max: { updated_at: now } });
  }

  try {
    await outbound.insertOne({
      workspace,
      contact,
      text,
      client_ref: clientRef,
      status: 'queued',
      accepted_at: null,
      attempts: 0,
      next_attempt_at: now,
      locked_until: null,
      created_at: now,
      updated_at: now,
    });
  } catch (err) {
    if (!isDuplicateKeyError(err)) throw err;
    return { duplicate: true, client_ref: clientRef };
  }

  setImmediate(() => {
    kickOutboundWorker();
  });

  return { duplicate: false, client_ref: clientRef };
}

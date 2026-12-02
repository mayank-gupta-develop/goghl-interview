import { type NextFunction, type Request, type Response, Router } from 'express';
import { config } from '../config.js';
import {
  getDb,
  isDuplicateKeyError,
  type ConversationDoc,
  type OutboundSendDoc,
} from '../db.js';
import { kickOutboundWorker } from '../services/outbound.js';

function isNonEmptyString(val: unknown): val is string {
  return typeof val === 'string' && val.length > 0;
}

function isKnownWorkspace(workspace: string): boolean {
  return Object.prototype.hasOwnProperty.call(config.pigeon.apiKeys, workspace);
}

function requireGraderToken(req: Request, res: Response, next: NextFunction): void {
  if (req.headers['x-grader-token'] !== config.graderToken) {
    res.status(401).json({ error: 'unauthorized' });
    return;
  }
  next();
}

export const graderRouter = Router();

graderRouter.use(requireGraderToken);

graderRouter.post('/claim', async (req: Request, res: Response) => {
  const { workspace, contact, agent } = (req.body ?? {}) as Record<string, unknown>;
  if (!isNonEmptyString(workspace) || !isNonEmptyString(contact) || !isNonEmptyString(agent)) {
    return res.status(400).json({ error: 'workspace, contact, and agent are required' });
  }
  if (!isKnownWorkspace(workspace)) {
    return res.status(400).json({ error: 'unknown workspace' });
  }

  try {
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
      // Simultaneous upsert race on a brand-new conversation: retry once without upsert.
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
      return res.status(409).json({ error: 'conversation held by another agent' });
    }

    return res.status(200).json({
      ok: true,
      workspace: doc.workspace,
      contact: doc.contact,
      assignee: doc.assignee,
    });
  } catch (err) {
    console.error('claim error', err);
    return res.status(500).json({ error: 'internal error' });
  }
});

graderRouter.post('/reply', async (req: Request, res: Response) => {
  const { workspace, contact, text, client_ref } = (req.body ?? {}) as Record<string, unknown>;
  if (
    !isNonEmptyString(workspace) ||
    !isNonEmptyString(contact) ||
    !isNonEmptyString(text) ||
    !isNonEmptyString(client_ref)
  ) {
    return res
      .status(400)
      .json({ error: 'workspace, contact, text, and client_ref are required' });
  }
  if (!isKnownWorkspace(workspace)) {
    return res.status(400).json({ error: 'unknown workspace' });
  }

  try {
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
        client_ref,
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
      return res.status(202).json({ ok: true, client_ref, duplicate: true });
    }

    setImmediate(() => {
      kickOutboundWorker();
    });

    return res.status(202).json({ ok: true, client_ref, status: 'queued' });
  } catch (err) {
    console.error('reply error', err);
    return res.status(500).json({ error: 'internal error' });
  }
});

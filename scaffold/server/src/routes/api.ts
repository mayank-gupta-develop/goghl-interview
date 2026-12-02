import crypto from 'node:crypto';
import { type Request, type Response, Router } from 'express';
import {
  getDb,
  type ConversationDoc,
  type MessageDoc,
  type OutboundSendDoc,
} from '../db.js';
import { type AuthenticatedRequest, requireSession } from '../middleware/auth.js';
import { claimConversation, isKnownWorkspace, queueReply } from '../services/inbox.js';

function isNonEmptyString(val: unknown): val is string {
  return typeof val === 'string' && val.length > 0;
}

export const apiRouter = Router();

apiRouter.use(requireSession);

apiRouter.get('/me', (req: Request, res: Response) => {
  const { sub, workspaces } = (req as AuthenticatedRequest).session;
  return res.status(200).json({ sub, workspaces });
});

apiRouter.get('/conversations', async (req: Request, res: Response) => {
  const workspace = typeof req.query.workspace === 'string' ? req.query.workspace : '';
  if (!workspace) {
    return res.status(400).json({ error: 'workspace is required' });
  }

  const { workspaces } = (req as AuthenticatedRequest).session;
  if (!workspaces.some((w) => w.id === workspace)) {
    return res.status(403).json({ error: 'forbidden' });
  }

  try {
    const db = await getDb();
    const docs = await db
      .collection<ConversationDoc>('conversations')
      .find(
        { workspace },
        {
          projection: {
            _id: 0,
            workspace: 1,
            contact: 1,
            assignee: 1,
            status: 1,
            last_message_at: 1,
          },
        },
      )
      .sort({ last_message_at: -1 })
      .limit(100)
      .toArray();

    const conversations = docs.map((c) => ({
      workspace: c.workspace,
      contact: c.contact,
      assignee: c.assignee ?? null,
      status: c.status,
      last_message_at: c.last_message_at,
    }));

    return res.status(200).json({ conversations });
  } catch (err) {
    console.error('conversations error', err);
    return res.status(500).json({ error: 'internal error' });
  }
});

apiRouter.get('/conversations/:contact/messages', async (req: Request, res: Response) => {
  const workspace = typeof req.query.workspace === 'string' ? req.query.workspace : '';
  const contact = typeof req.params.contact === 'string' ? req.params.contact : '';
  if (!workspace || !contact) {
    return res.status(400).json({ error: 'workspace and contact are required' });
  }

  const { workspaces } = (req as AuthenticatedRequest).session;
  if (!workspaces.some((w) => w.id === workspace)) {
    return res.status(403).json({ error: 'forbidden' });
  }

  try {
    const db = await getDb();
    const [inbound, outbound] = await Promise.all([
      db
        .collection<MessageDoc>('messages')
        .find({ workspace, contact })
        .sort({ occurred_at: 1, message_id: 1 })
        .toArray(),
      db
        .collection<OutboundSendDoc>('outbound_sends')
        .find({ workspace, contact })
        .sort({ created_at: 1 })
        .toArray(),
    ]);

    const messages = [
      ...inbound.map((m) => ({
        id: m.message_id,
        direction: 'inbound' as const,
        text: m.text,
        ts: m.occurred_at.toISOString(),
      })),
      ...outbound.map((o) => ({
        id: o.client_ref,
        client_ref: o.client_ref,
        direction: 'outbound' as const,
        text: o.text,
        status: o.status,
        ts: o.created_at.toISOString(),
      })),
    ].sort((a, b) => a.ts.localeCompare(b.ts));

    return res.status(200).json({ messages });
  } catch (err) {
    console.error('messages error', err);
    return res.status(500).json({ error: 'internal error' });
  }
});

apiRouter.post('/reply', async (req: Request, res: Response) => {
  const { workspace, contact, text } = (req.body ?? {}) as Record<string, unknown>;
  if (!isNonEmptyString(workspace) || !isNonEmptyString(contact) || !isNonEmptyString(text)) {
    return res.status(400).json({ error: 'workspace, contact, and text are required' });
  }

  const { workspaces } = (req as AuthenticatedRequest).session;
  if (!workspaces.some((w) => w.id === workspace)) {
    return res.status(403).json({ error: 'forbidden' });
  }
  if (!isKnownWorkspace(workspace)) {
    return res.status(400).json({ error: 'unknown workspace' });
  }

  try {
    const clientRef = `ui_${crypto.randomUUID()}`;
    await queueReply(workspace, contact, text, clientRef);
    return res.status(202).json({ ok: true, client_ref: clientRef, status: 'queued' });
  } catch (err) {
    console.error('api reply error', err);
    return res.status(500).json({ error: 'internal error' });
  }
});

apiRouter.post('/claim', async (req: Request, res: Response) => {
  const { workspace, contact } = (req.body ?? {}) as Record<string, unknown>;
  if (!isNonEmptyString(workspace) || !isNonEmptyString(contact)) {
    return res.status(400).json({ error: 'workspace and contact are required' });
  }

  const { sub, workspaces } = (req as AuthenticatedRequest).session;
  if (!workspaces.some((w) => w.id === workspace)) {
    return res.status(403).json({ error: 'forbidden' });
  }
  if (!isKnownWorkspace(workspace)) {
    return res.status(400).json({ error: 'unknown workspace' });
  }

  try {
    const result = await claimConversation(workspace, contact, sub);
    if (!result.ok) {
      return res.status(409).json({ error: 'conversation held by another agent' });
    }
    return res.status(200).json(result);
  } catch (err) {
    console.error('api claim error', err);
    return res.status(500).json({ error: 'internal error' });
  }
});

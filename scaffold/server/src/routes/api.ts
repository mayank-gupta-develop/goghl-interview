import { type Request, type Response, Router } from 'express';
import { getDb, type ConversationDoc } from '../db.js';
import { type AuthenticatedRequest, requireSession } from '../middleware/auth.js';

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

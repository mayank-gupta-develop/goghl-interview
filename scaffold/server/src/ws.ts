import type { Server } from 'node:http';
import type { Duplex } from 'node:stream';
import WebSocket, { WebSocketServer } from 'ws';
import { getDb, type EventDoc } from './db.js';
import { wsChannelForWorkspace } from './events.js';
import { getSessionFromCookieHeader } from './middleware/auth.js';
import { getRedis } from './redis.js';

function rejectUpgrade(socket: Duplex, statusLine: string): void {
  if (!socket.destroyed) {
    socket.write(`HTTP/1.1 ${statusLine}\r\nConnection: close\r\n\r\n`);
    socket.destroy();
  }
}

async function handleClient(
  ws: WebSocket,
  workspace: string,
  after: number | null,
): Promise<void> {
  const channel = wsChannelForWorkspace(workspace);
  const sub = getRedis().duplicate();

  let closed = false;
  let live = false;
  let lastSentSeq = after ?? -1;
  const buffer: Array<{ seq: number; raw: string }> = [];

  const cleanup = () => {
    if (closed) return;
    closed = true;
    sub.removeAllListeners();
    sub.disconnect();
  };

  ws.on('close', cleanup);
  ws.on('error', cleanup);
  sub.on('error', (err) => {
    console.error('ws redis subscriber error', err);
    cleanup();
    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
      ws.close(1011, 'subscriber error');
    }
  });

  sub.on('message', (msgChannel, raw) => {
    if (msgChannel !== channel || closed) return;
    let seq: unknown;
    try {
      const parsed = JSON.parse(raw) as { seq?: unknown };
      seq = parsed?.seq;
    } catch {
      return;
    }
    if (typeof seq !== 'number') return;

    if (!live) {
      buffer.push({ seq, raw });
      return;
    }

    if (seq > lastSentSeq && ws.readyState === WebSocket.OPEN) {
      lastSentSeq = seq;
      ws.send(raw);
    }
  });

  try {
    await sub.subscribe(channel);
    if (closed || ws.readyState !== WebSocket.OPEN) {
      cleanup();
      return;
    }

    if (after !== null) {
      const db = await getDb();
      const backlog = await db
        .collection<EventDoc>('events')
        .find({ workspace, seq: { $gt: after } })
        .sort({ seq: 1 })
        .toArray();

      if (closed || ws.readyState !== WebSocket.OPEN) {
        cleanup();
        return;
      }

      for (const doc of backlog) {
        if (doc.seq > lastSentSeq) {
          lastSentSeq = doc.seq;
          ws.send(
            JSON.stringify({
              seq: doc.seq,
              type: doc.type,
              ...doc.payload,
            }),
          );
        }
      }
    }

    buffer.sort((a, b) => a.seq - b.seq);
    for (const item of buffer) {
      if (item.seq > lastSentSeq && ws.readyState === WebSocket.OPEN) {
        lastSentSeq = item.seq;
        ws.send(item.raw);
      }
    }
    buffer.length = 0;
    live = true;
  } catch (err) {
    console.error('ws setup error', err);
    cleanup();
    if (ws.readyState === WebSocket.OPEN) {
      ws.close(1011, 'internal error');
    }
  }
}

export function attachWebSocketServer(server: Server): void {
  const wss = new WebSocketServer({ noServer: true });

  server.on('upgrade', async (req, socket, head) => {
    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://localhost');
    } catch {
      rejectUpgrade(socket, '400 Bad Request');
      return;
    }

    if (url.pathname !== '/ws') {
      rejectUpgrade(socket, '404 Not Found');
      return;
    }

    const workspace = url.searchParams.get('workspace') ?? '';
    if (!workspace) {
      rejectUpgrade(socket, '400 Bad Request');
      return;
    }

    let after: number | null = null;
    if (url.searchParams.has('after')) {
      const afterRaw = url.searchParams.get('after') ?? '';
      if (!/^\d+$/.test(afterRaw)) {
        rejectUpgrade(socket, '400 Bad Request');
        return;
      }
      after = Number(afterRaw);
      if (!Number.isSafeInteger(after)) {
        rejectUpgrade(socket, '400 Bad Request');
        return;
      }
    }

    try {
      const session = await getSessionFromCookieHeader(req.headers.cookie);
      if (!session) {
        rejectUpgrade(socket, '401 Unauthorized');
        return;
      }
      if (!session.workspaces.some((w) => w.id === workspace)) {
        rejectUpgrade(socket, '403 Forbidden');
        return;
      }
      if (socket.destroyed) return;

      wss.handleUpgrade(req, socket, head, (ws) => {
        void handleClient(ws, workspace, after);
      });
    } catch (err) {
      console.error('ws upgrade auth error', err);
      rejectUpgrade(socket, '500 Internal Server Error');
    }
  });
}

import type { NextFunction, Request, Response } from 'express';
import { getRedis } from '../redis.js';

export interface WorkspaceMembership {
  id: string;
  role: string;
}

export interface SessionData {
  sub: string;
  workspaces: WorkspaceMembership[];
}

export interface AuthenticatedRequest extends Request {
  session: SessionData;
}

export const SESSION_COOKIE_NAME = 'sb_session';
export const SESSION_TTL_SECONDS = 3600;

export function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (!cookieHeader) return result;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    const rawVal = part.slice(idx + 1).trim();
    if (!name) continue;
    try {
      result[name] = decodeURIComponent(rawVal);
    } catch {
      result[name] = rawVal;
    }
  }
  return result;
}

export async function getSessionFromCookieHeader(
  cookieHeader: string | undefined,
): Promise<SessionData | null> {
  const cookies = parseCookies(cookieHeader);
  const sessionId = cookies[SESSION_COOKIE_NAME];
  if (!sessionId) return null;

  const raw = await getRedis().get(`session:${sessionId}`);
  if (!raw) return null;

  try {
    const parsed = JSON.parse(raw) as { sub?: unknown; workspaces?: unknown };
    if (typeof parsed.sub !== 'string' || !Array.isArray(parsed.workspaces)) {
      return null;
    }
    const workspaces: WorkspaceMembership[] = [];
    for (const w of parsed.workspaces) {
      if (
        typeof w === 'object' &&
        w !== null &&
        typeof (w as { id?: unknown }).id === 'string' &&
        typeof (w as { role?: unknown }).role === 'string'
      ) {
        workspaces.push({
          id: (w as { id: string }).id,
          role: (w as { role: string }).role,
        });
      }
    }
    return { sub: parsed.sub, workspaces };
  } catch {
    return null;
  }
}

export async function requireSession(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const session = await getSessionFromCookieHeader(req.headers.cookie);
    if (!session) {
      res.status(401).json({ error: 'unauthorized' });
      return;
    }
    (req as AuthenticatedRequest).session = session;
    next();
  } catch (err) {
    console.error('session lookup error', err);
    res.status(500).json({ error: 'internal error' });
  }
}

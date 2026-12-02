import crypto from 'node:crypto';
import { type Request, type Response, Router } from 'express';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { config } from '../config.js';
import {
  parseCookies,
  SESSION_COOKIE_NAME,
  SESSION_TTL_SECONDS,
  type WorkspaceMembership,
} from '../middleware/auth.js';
import { getRedis } from '../redis.js';

const PKCE_STATE_TTL_SECONDS = 300;
const JWKS = createRemoteJWKSet(new URL('/jwks', config.oidc.issuer), {
  cooldownDuration: 0,
});

interface StoredPkceState {
  codeVerifier: string;
  nonce: string;
  redirectUri: string;
}

export const authRouter = Router();

authRouter.get('/login', async (_req: Request, res: Response) => {
  try {
    const codeVerifier = crypto.randomBytes(32).toString('base64url');
    const codeChallenge = crypto
      .createHash('sha256')
      .update(codeVerifier)
      .digest('base64url');
    const state = crypto.randomBytes(24).toString('hex');
    const nonce = crypto.randomBytes(16).toString('hex');

    const stored: StoredPkceState = {
      codeVerifier,
      nonce,
      redirectUri: config.oidc.redirectUri,
    };

    await getRedis().set(
      `oidc:state:${state}`,
      JSON.stringify(stored),
      'EX',
      PKCE_STATE_TTL_SECONDS,
    );

    const authorizeUrl = new URL('/authorize', config.oidc.issuer);
    authorizeUrl.searchParams.set('client_id', config.oidc.clientId);
    authorizeUrl.searchParams.set('redirect_uri', config.oidc.redirectUri);
    authorizeUrl.searchParams.set('response_type', 'code');
    authorizeUrl.searchParams.set('scope', 'openid profile email');
    authorizeUrl.searchParams.set('code_challenge', codeChallenge);
    authorizeUrl.searchParams.set('code_challenge_method', 'S256');
    authorizeUrl.searchParams.set('state', state);
    authorizeUrl.searchParams.set('nonce', nonce);

    return res.redirect(302, authorizeUrl.toString());
  } catch (err) {
    console.error('login error', err);
    return res.status(500).json({ error: 'failed to start login' });
  }
});

authRouter.get('/callback', async (req: Request, res: Response) => {
  if (typeof req.query.error === 'string' && req.query.error.length > 0) {
    return res.status(400).json({ error: req.query.error });
  }

  const code = typeof req.query.code === 'string' ? req.query.code : '';
  const state = typeof req.query.state === 'string' ? req.query.state : '';
  if (!code || !state) {
    return res.status(400).json({ error: 'code and state are required' });
  }

  try {
    const rawState = await getRedis().getdel(`oidc:state:${state}`);
    if (!rawState) {
      if (req.headers.accept?.includes('text/html')) {
        return res
          .status(400)
          .type('html')
          .send(
            '<!doctype html><meta charset="utf-8"><body style="font:16px system-ui;max-width:480px;margin:80px auto"><h2>Sign-in link expired or already used</h2><p>Going Back in the browser reuses a one-time login state.</p><p><a href="/auth/login">Start a fresh sign-in</a></p></body>',
          );
      }
      return res.status(400).json({ error: 'invalid or expired state' });
    }

    const stored = JSON.parse(rawState) as StoredPkceState;

    const tokenUrl = new URL('/token', config.oidc.issuer);
    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: stored.redirectUri,
      code_verifier: stored.codeVerifier,
      client_id: config.oidc.clientId,
      client_secret: config.oidc.clientSecret,
    });

    const tokenRes = await fetch(tokenUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      signal: AbortSignal.timeout(10_000),
    });

    if (!tokenRes.ok) {
      return res.status(401).json({ error: 'token exchange failed' });
    }

    const tokenJson = (await tokenRes.json()) as { id_token?: unknown };
    if (typeof tokenJson.id_token !== 'string') {
      return res.status(401).json({ error: 'missing id_token' });
    }

    let verifiedPayload: Record<string, unknown>;
    try {
      const { payload } = await jwtVerify(tokenJson.id_token, JWKS, {
        issuer: config.oidc.issuer,
        audience: config.oidc.clientId,
        algorithms: ['RS256'],
      });
      verifiedPayload = payload as Record<string, unknown>;
    } catch {
      return res.status(401).json({ error: 'invalid id_token' });
    }

    if (verifiedPayload.nonce !== stored.nonce) {
      return res.status(401).json({ error: 'invalid nonce' });
    }

    const sub = verifiedPayload.sub;
    const rawWorkspaces = verifiedPayload.workspaces;
    if (typeof sub !== 'string' || sub.length === 0 || !Array.isArray(rawWorkspaces)) {
      return res.status(401).json({ error: 'invalid id_token claims' });
    }

    const workspaces: WorkspaceMembership[] = [];
    for (const entry of rawWorkspaces) {
      if (
        typeof entry === 'object' &&
        entry !== null &&
        typeof (entry as { id?: unknown }).id === 'string' &&
        typeof (entry as { role?: unknown }).role === 'string'
      ) {
        workspaces.push({
          id: (entry as { id: string }).id,
          role: (entry as { role: string }).role,
        });
      }
    }

    const sessionId = crypto.randomBytes(32).toString('hex');
    await getRedis().set(
      `session:${sessionId}`,
      JSON.stringify({ sub, workspaces }),
      'EX',
      SESSION_TTL_SECONDS,
    );

    const isHttps = req.secure || req.headers['x-forwarded-proto'] === 'https';
    res.cookie(SESSION_COOKIE_NAME, sessionId, {
      httpOnly: true,
      sameSite: 'lax',
      path: '/',
      maxAge: SESSION_TTL_SECONDS * 1000,
      secure: isHttps,
    });

    const redirectTarget = `${config.webOrigin.replace(/\/$/, '')}/`;
    return res.redirect(302, redirectTarget);
  } catch (err) {
    console.error('callback error', err);
    return res.status(500).json({ error: 'callback failed' });
  }
});

authRouter.post('/logout', async (req: Request, res: Response) => {
  try {
    const cookies = parseCookies(req.headers.cookie);
    const sessionId = cookies[SESSION_COOKIE_NAME];
    if (sessionId) {
      await getRedis().del(`session:${sessionId}`);
    }
    res.clearCookie(SESSION_COOKIE_NAME, { path: '/' });
    return res.status(200).json({ ok: true });
  } catch (err) {
    console.error('logout error', err);
    return res.status(500).json({ error: 'logout failed' });
  }
});

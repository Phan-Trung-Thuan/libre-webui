/*
 * Libre WebUI
 * Copyright (C) 2025 Kroonen AI, Inc.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at:
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import {
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type {
  CodexOAuthLoginSessionStatus,
  CodexOAuthLoginSessionView,
  ProviderAccountView,
  QuotaWindow,
} from '../types/index.js';
import { createLogger } from '../utils/logger.js';
import {
  isProviderHttpError,
  providerRequest,
} from '../utils/providerFetch.js';
import {
  parseCodexUsagePayload,
  parseProviderRateLimitHeaders,
} from '../utils/quotaHeaders.js';
import { redactSensitiveError } from '../utils/secretRedaction.js';
import {
  CODEX_OAUTH_CLIENT_ID,
  CODEX_OAUTH_PLUGIN_ID,
  extractCodexTokenIdentity,
  getCodexOAuthTokenUrl,
} from './codexOAuthService.js';
import providerAccountService, {
  ProviderAccountError,
} from './providerAccountService.js';

const logger = createLogger('services:codex-interactive-oauth');

const DEFAULT_AUTHORIZE_URL = 'https://auth.openai.com/oauth/authorize';
const DEFAULT_USAGE_URL = 'https://chatgpt.com/backend-api/wham/usage';
const DEFAULT_CALLBACK_HOST = '127.0.0.1';
const DEFAULT_CALLBACK_PORT = 1455;
const DEFAULT_SESSION_TTL_MS = 10 * 60 * 1000;
const COMPLETED_SESSION_RETENTION_MS = 15 * 60 * 1000;
const CALLBACK_PATH = '/auth/callback';

const getAuthorizeUrlBase = (): string =>
  process.env.CODEX_OAUTH_AUTHORIZE_URL || DEFAULT_AUTHORIZE_URL;

const getUsageUrl = (): string =>
  process.env.CODEX_OAUTH_USAGE_URL || DEFAULT_USAGE_URL;

const getCallbackHost = (): string =>
  process.env.CODEX_OAUTH_CALLBACK_HOST || DEFAULT_CALLBACK_HOST;

const getCallbackPort = (): number => {
  const raw = process.env.CODEX_OAUTH_CALLBACK_PORT;
  if (raw === undefined || raw === '') return DEFAULT_CALLBACK_PORT;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed >= 0 && parsed <= 65535
    ? parsed
    : DEFAULT_CALLBACK_PORT;
};

const getSessionTtlMs = (): number => {
  const raw = Number(process.env.CODEX_OAUTH_SESSION_TTL_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_SESSION_TTL_MS;
};

const isCodexOAuthEnabled = (): boolean =>
  process.env.CODEX_OAUTH_MODELS_ENABLED !== 'false';

function base64UrlSha256(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url');
}

function secureEqual(left: string, right: string): boolean {
  const leftBuf = Buffer.from(left, 'utf8');
  const rightBuf = Buffer.from(right, 'utf8');
  return (
    leftBuf.length === rightBuf.length && timingSafeEqual(leftBuf, rightBuf)
  );
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderCallbackPage(options: {
  title: string;
  heading: string;
  message: string;
  ok: boolean;
}): string {
  const badgeColor = options.ok ? '#15803d' : '#b91c1c';
  const badgeBg = options.ok ? '#dcfce7' : '#fee2e2';
  const badgeText = options.ok ? 'Connected' : 'Sign-in not completed';
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(options.title)}</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; background: #0f172a; color: #f8fafc; margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px; }
    .card { max-width: 440px; width: 100%; background: #1e293b; border: 1px solid #334155; border-radius: 16px; padding: 28px; box-shadow: 0 20px 50px rgba(0,0,0,.35); }
    .badge { display: inline-block; padding: 4px 10px; border-radius: 999px; font-size: 12px; font-weight: 600; color: ${badgeColor}; background: ${badgeBg}; margin-bottom: 14px; }
    h1 { margin: 0 0 10px; font-size: 20px; }
    p { margin: 0; color: #cbd5e1; line-height: 1.5; font-size: 14px; }
  </style>
</head>
<body>
  <main class="card">
    <span class="badge">${escapeHtml(badgeText)}</span>
    <h1>${escapeHtml(options.heading)}</h1>
    <p>${escapeHtml(options.message)}</p>
  </main>
</body>
</html>`;
}

export interface CodexUsageSnapshot {
  ok: boolean;
  httpStatus?: number;
  planName: string | null;
  windows: QuotaWindow[];
  rateLimited: boolean;
  completeWindows?: boolean;
  message?: string;
}

/**
 * Fetches live subscription quota windows from ChatGPT / Codex WHAM usage
 * endpoint. Never propagates raw bearer tokens in returned errors.
 */
export async function fetchCodexUsageSnapshot(
  accessToken: string,
  chatgptAccountId?: string | null,
  signal?: AbortSignal
): Promise<CodexUsageSnapshot> {
  const now = Date.now();
  try {
    const response = await providerRequest<unknown>({
      url: getUsageUrl(),
      method: 'GET',
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${accessToken}`,
        ...(chatgptAccountId ? { 'ChatGPT-Account-Id': chatgptAccountId } : {}),
      },
      timeoutMs: 10_000,
      redirect: 'error',
      signal,
    });

    const headerWindows = parseProviderRateLimitHeaders(response.headers, {
      now,
      httpStatus: response.status,
    });
    const parsed = parseCodexUsagePayload(response.data, now);
    const mergedWindows = [...parsed.windows];
    for (const hw of headerWindows) {
      if (!mergedWindows.some(w => w.windowId === hw.windowId)) {
        mergedWindows.push(hw);
      }
    }

    return {
      ok: !parsed.rateLimited,
      httpStatus: response.status,
      planName: parsed.planName,
      windows: mergedWindows,
      rateLimited: parsed.rateLimited,
      completeWindows: parsed.completeWindows && !parsed.rateLimited,
      message: parsed.rateLimited
        ? 'Provider rate limit active (HTTP 429)'
        : mergedWindows.length > 0
          ? 'Quota and session verified'
          : 'Connected',
    };
  } catch (error) {
    if (isProviderHttpError(error)) {
      const status = error.response.status;
      const headerWindows = parseProviderRateLimitHeaders(
        error.response.headers,
        { now, httpStatus: status }
      );
      const parsed = parseCodexUsagePayload(error.response.data, now);
      const mergedWindows = [...parsed.windows];
      for (const hw of headerWindows) {
        if (!mergedWindows.some(w => w.windowId === hw.windowId)) {
          mergedWindows.push(hw);
        }
      }
      const message = redactSensitiveError(
        status === 401 || status === 403
          ? `Authentication rejected (HTTP ${status})`
          : status === 429
            ? 'Provider rate limit active (HTTP 429)'
            : `Provider error (HTTP ${status})`,
        [accessToken]
      );
      return {
        ok: false,
        httpStatus: status,
        planName: parsed.planName,
        windows: mergedWindows,
        rateLimited: status === 429 || parsed.rateLimited,
        message,
      };
    }

    return {
      ok: false,
      planName: null,
      windows: [],
      rateLimited: false,
      message: redactSensitiveError(
        error instanceof Error ? error.message : 'Unable to reach usage probe',
        [accessToken]
      ),
    };
  }
}

interface PendingOAuthSession {
  sessionId: string;
  userId: string;
  pluginId: string;
  targetAccountId?: string;
  state: string;
  stateConsumed: boolean;
  codeVerifier: string;
  redirectUri: string;
  authorizeUrl: string;
  status: CodexOAuthLoginSessionStatus;
  createdAt: number;
  expiresAt: number;
  action?: 'created' | 'updated';
  account?: ProviderAccountView;
  error?: string | null;
}

class CodexInteractiveOAuthService {
  private readonly sessions = new Map<string, PendingOAuthSession>();
  private server: http.Server | null = null;
  private serverStartPromise: Promise<http.Server> | null = null;
  private boundPort: number | null = null;

  private cleanupExpiredSessions(now = Date.now()): void {
    for (const [id, session] of this.sessions.entries()) {
      if (session.status === 'pending' && session.expiresAt <= now) {
        session.status = 'expired';
        session.error = 'Login session expired. Please try again.';
      }
      if (
        session.status !== 'pending' &&
        session.createdAt + COMPLETED_SESSION_RETENTION_MS <= now
      ) {
        this.sessions.delete(id);
      }
    }
    this.stopServerIfIdle();
  }

  private hasPendingSessions(): boolean {
    for (const session of this.sessions.values()) {
      if (session.status === 'pending') return true;
    }
    return false;
  }

  private stopServerIfIdle(): void {
    if (this.hasPendingSessions() || !this.server) return;
    const srv = this.server;
    this.server = null;
    this.boundPort = null;
    this.serverStartPromise = null;
    srv.close();
  }

  private async ensureCallbackServer(): Promise<number> {
    if (this.server && this.boundPort !== null) {
      return this.boundPort;
    }
    if (this.serverStartPromise) {
      await this.serverStartPromise;
      if (this.boundPort !== null) return this.boundPort;
    }

    const host = getCallbackHost();
    const port = getCallbackPort();

    const startPromise = new Promise<http.Server>((resolve, reject) => {
      const server = http.createServer((req, res) => {
        void this.handleCallbackHttp(req, res);
      });

      const onError = (err: NodeJS.ErrnoException) => {
        server.removeListener('listening', onListening);
        this.server = null;
        this.boundPort = null;
        this.serverStartPromise = null;
        if (err.code === 'EADDRINUSE') {
          reject(
            new ProviderAccountError(
              `OAuth callback port ${port} is already in use on ${host}. Close the conflicting listener or set CODEX_OAUTH_CALLBACK_PORT.`,
              503
            )
          );
          return;
        }
        reject(
          new ProviderAccountError(
            `Unable to start local OAuth callback listener: ${err.message}`,
            503
          )
        );
      };

      const onListening = () => {
        server.removeListener('error', onError);
        const addr = server.address() as AddressInfo | null;
        this.server = server;
        this.boundPort = addr?.port ?? port;
        this.serverStartPromise = null;
        resolve(server);
      };

      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, host);
    });

    this.serverStartPromise = startPromise;
    await startPromise;
    return this.boundPort!;
  }

  private findSessionByState(state: string): PendingOAuthSession | null {
    for (const session of this.sessions.values()) {
      if (secureEqual(session.state, state)) {
        return session;
      }
    }
    return null;
  }

  private async handleCallbackHttp(
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<void> {
    const sendHtml = (
      status: number,
      title: string,
      heading: string,
      message: string,
      ok: boolean
    ) => {
      if (res.writableEnded) return;
      res.statusCode = status;
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.end(renderCallbackPage({ title, heading, message, ok }));
    };

    try {
      const requestUrl = new URL(
        req.url || '/',
        `http://localhost:${this.boundPort ?? getCallbackPort()}`
      );
      if (requestUrl.pathname !== CALLBACK_PATH) {
        sendHtml(
          404,
          'Libre WebUI OAuth',
          'Unknown callback path',
          'Return to Libre WebUI to manage your provider connections.',
          false
        );
        return;
      }

      const state = requestUrl.searchParams.get('state') || '';
      const code = requestUrl.searchParams.get('code') || '';
      const oauthError = requestUrl.searchParams.get('error') || '';
      const errorDescription =
        requestUrl.searchParams.get('error_description') || '';

      this.cleanupExpiredSessions();

      const session = state ? this.findSessionByState(state) : null;
      if (!session || session.status !== 'pending' || session.stateConsumed) {
        sendHtml(
          400,
          'Libre WebUI OAuth',
          'Login session expired or invalid',
          'This sign-in link has already been used, cancelled, or expired. Return to Libre WebUI and start a new sign-in.',
          false
        );
        return;
      }

      if (session.expiresAt <= Date.now()) {
        session.status = 'expired';
        session.error = 'Login session expired before callback completed.';
        this.stopServerIfIdle();
        sendHtml(
          400,
          'Libre WebUI OAuth',
          'Login session expired',
          'The sign-in window timed out. Return to Libre WebUI and try signing in again.',
          false
        );
        return;
      }

      // Consume state single-use before async exchange.
      session.stateConsumed = true;

      if (oauthError) {
        const normalized = oauthError.toLowerCase();
        const cancelled =
          normalized === 'access_denied' ||
          normalized === 'cancelled' ||
          normalized === 'user_cancelled';
        session.status = cancelled ? 'cancelled' : 'failed';
        session.error = redactSensitiveError(
          errorDescription ||
            (cancelled
              ? 'Sign-in cancelled before authorization completed.'
              : `Provider returned OAuth error: ${oauthError}`)
        );
        this.stopServerIfIdle();
        sendHtml(
          cancelled ? 200 : 400,
          'Libre WebUI OAuth',
          cancelled ? 'Sign-in cancelled' : 'Authorization failed',
          session.error ||
            'You can close this tab and return to Libre WebUI to retry.',
          false
        );
        return;
      }

      if (!code) {
        session.status = 'failed';
        session.error = 'OAuth callback did not include an authorization code.';
        this.stopServerIfIdle();
        sendHtml(
          400,
          'Libre WebUI OAuth',
          'Missing authorization code',
          'Return to Libre WebUI and try signing in again.',
          false
        );
        return;
      }

      let accessToken = '';
      let refreshToken = '';
      try {
        const tokenResponse = await providerRequest<{
          id_token?: string;
          access_token?: string;
          refresh_token?: string;
          expires_in?: number;
        }>({
          url: getCodexOAuthTokenUrl(),
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            grant_type: 'authorization_code',
            code,
            redirect_uri: session.redirectUri,
            client_id: CODEX_OAUTH_CLIENT_ID,
            code_verifier: session.codeVerifier,
          }).toString(),
          timeoutMs: 15_000,
          redirect: 'error',
        });

        accessToken = tokenResponse.data?.access_token?.trim() || '';
        refreshToken = tokenResponse.data?.refresh_token?.trim() || '';
        const idToken = tokenResponse.data?.id_token?.trim() || null;

        if (!accessToken) {
          throw new Error('Token exchange did not return an access token.');
        }

        const identity = extractCodexTokenIdentity({
          accessToken,
          idToken,
        });
        const expiresAtMs =
          identity.expiresAtMs ??
          (typeof tokenResponse.data?.expires_in === 'number'
            ? Date.now() + tokenResponse.data.expires_in * 1000
            : null);

        const usage = await fetchCodexUsageSnapshot(
          accessToken,
          identity.chatgptAccountId
        ).catch(() => null);

        const result = await providerAccountService.upsertCodexOAuthAccount(
          session.userId,
          {
            ...(session.targetAccountId
              ? { targetAccountId: session.targetAccountId }
              : {}),
            accessToken,
            ...(refreshToken ? { refreshToken } : {}),
            expiresAtMs,
            identity,
            planName: usage?.planName ?? identity.planName,
            observedWindows: usage?.windows ?? [],
            rateLimited: usage?.rateLimited ?? false,
          }
        );

        session.status = 'completed';
        session.action = result.action;
        session.account = result.account;
        session.error = null;
        this.stopServerIfIdle();

        const accountLabel =
          result.account.metadata.providerEmail || result.account.displayName;
        sendHtml(
          200,
          'Libre WebUI — ChatGPT connected',
          'ChatGPT account connected',
          `${accountLabel} is now connected in Libre WebUI. You can close this browser tab and return to Settings.`,
          true
        );
      } catch (exchangeError) {
        const message = redactSensitiveError(
          exchangeError instanceof Error
            ? exchangeError.message
            : 'Failed to exchange authorization code',
          [accessToken, refreshToken, session.codeVerifier]
        );
        logger.error('Codex OAuth exchange failed:', message);
        session.status = 'failed';
        session.error = message;
        this.stopServerIfIdle();
        sendHtml(
          500,
          'Libre WebUI OAuth',
          'Could not complete sign-in',
          `${message}. Return to Libre WebUI to retry.`,
          false
        );
      }
    } catch (error) {
      logger.error('Unexpected error handling OAuth callback:', error);
      sendHtml(
        500,
        'Libre WebUI OAuth',
        'Unexpected callback error',
        'Return to Libre WebUI and try signing in again.',
        false
      );
    }
  }

  private toView(session: PendingOAuthSession): CodexOAuthLoginSessionView {
    return {
      sessionId: session.sessionId,
      pluginId: session.pluginId,
      status: session.status,
      flowType: 'pkce_loopback',
      ...(session.status === 'pending'
        ? {
            authorizeUrl: session.authorizeUrl,
            redirectUri: session.redirectUri,
          }
        : {}),
      expiresAt: session.expiresAt,
      ...(session.action ? { action: session.action } : {}),
      ...(session.account ? { account: session.account } : {}),
      ...(session.error !== undefined ? { error: session.error } : {}),
    };
  }

  async startLoginSession(
    userId: string,
    options: { pluginId?: string; targetAccountId?: string } = {}
  ): Promise<CodexOAuthLoginSessionView> {
    const pluginId = (options.pluginId || CODEX_OAUTH_PLUGIN_ID).trim();
    if (pluginId !== CODEX_OAUTH_PLUGIN_ID) {
      throw new ProviderAccountError(
        `Interactive ChatGPT OAuth login is only supported for ${CODEX_OAUTH_PLUGIN_ID}`,
        400
      );
    }
    if (!isCodexOAuthEnabled()) {
      throw new ProviderAccountError(
        'Codex OAuth login is disabled by server configuration (CODEX_OAUTH_MODELS_ENABLED=false)',
        403
      );
    }

    const targetAccountId = options.targetAccountId?.trim() || undefined;
    if (targetAccountId) {
      const existing = await providerAccountService.getAccount(
        targetAccountId,
        userId
      );
      if (!existing || existing.pluginId !== CODEX_OAUTH_PLUGIN_ID) {
        throw new ProviderAccountError(
          'Target Codex provider account not found',
          404
        );
      }
    }

    this.cleanupExpiredSessions();
    const port = await this.ensureCallbackServer();
    const redirectUri =
      process.env.CODEX_OAUTH_REDIRECT_URI ||
      `http://localhost:${port}${CALLBACK_PATH}`;

    const sessionId = randomUUID();
    const state = randomBytes(32).toString('base64url');
    const codeVerifier = randomBytes(48).toString('base64url');
    const codeChallenge = base64UrlSha256(codeVerifier);

    const authorizeUrl = new URL(getAuthorizeUrlBase());
    authorizeUrl.searchParams.set('response_type', 'code');
    authorizeUrl.searchParams.set('client_id', CODEX_OAUTH_CLIENT_ID);
    authorizeUrl.searchParams.set('redirect_uri', redirectUri);
    authorizeUrl.searchParams.set(
      'scope',
      'openid profile email offline_access'
    );
    authorizeUrl.searchParams.set('code_challenge', codeChallenge);
    authorizeUrl.searchParams.set('code_challenge_method', 'S256');
    authorizeUrl.searchParams.set('state', state);
    authorizeUrl.searchParams.set('id_token_add_organizations', 'true');
    authorizeUrl.searchParams.set('codex_cli_simplified_flow', 'true');
    authorizeUrl.searchParams.set('originator', 'codex_cli_rs');

    const now = Date.now();
    const session: PendingOAuthSession = {
      sessionId,
      userId,
      pluginId,
      ...(targetAccountId ? { targetAccountId } : {}),
      state,
      stateConsumed: false,
      codeVerifier,
      redirectUri,
      authorizeUrl: authorizeUrl.toString(),
      status: 'pending',
      createdAt: now,
      expiresAt: now + getSessionTtlMs(),
    };
    this.sessions.set(sessionId, session);
    return this.toView(session);
  }

  getSessionStatus(
    sessionId: string,
    userId: string
  ): CodexOAuthLoginSessionView {
    this.cleanupExpiredSessions();
    const session = this.sessions.get(sessionId);
    if (!session || session.userId !== userId) {
      throw new ProviderAccountError('OAuth login session not found', 404);
    }
    return this.toView(session);
  }

  cancelSession(sessionId: string, userId: string): CodexOAuthLoginSessionView {
    this.cleanupExpiredSessions();
    const session = this.sessions.get(sessionId);
    if (!session || session.userId !== userId) {
      throw new ProviderAccountError('OAuth login session not found', 404);
    }
    if (session.status === 'pending') {
      session.status = 'cancelled';
      session.stateConsumed = true;
      session.error = 'Sign-in cancelled before authorization completed.';
      this.stopServerIfIdle();
    }
    return this.toView(session);
  }

  shutdown(): void {
    for (const session of this.sessions.values()) {
      if (session.status === 'pending') {
        session.status = 'cancelled';
        session.stateConsumed = true;
      }
    }
    this.sessions.clear();
    if (this.server) {
      this.server.close();
      this.server = null;
    }
    this.boundPort = null;
    this.serverStartPromise = null;
  }
}

export const codexInteractiveOAuthService = new CodexInteractiveOAuthService();
export default codexInteractiveOAuthService;

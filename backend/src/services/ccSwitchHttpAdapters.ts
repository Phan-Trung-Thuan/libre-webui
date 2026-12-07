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
import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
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
  parseCodebuddyQuotaPayload,
  parseDeepSeekWalletsPayload,
} from '../utils/quotaHeaders.js';
import { redactSensitiveError } from '../utils/secretRedaction.js';
import {
  assertValidOAuthEndpointUrl,
  CODEBUDDY_OAUTH_PLUGIN_ID,
  DEEPSEEK_OAUTH_PLUGIN_ID,
  WORKBUDDY_ACCOUNT_PLUGIN_ID,
} from './oauthProviderAdapters.js';
import providerAccountService, {
  ProviderAccountError,
} from './providerAccountService.js';

const logger = createLogger('services:cc-switch-http');

const DEFAULT_DSH_ORIGIN = 'https://platform.deepseek.com';
const DSH_CALLBACK_PATH = '/oauth/callback';
const DSH_LOGIN_TIMEOUT_MS = 10 * 60 * 1000;
const COMPLETED_SESSION_RETENTION_MS = 15 * 60 * 1000;

const CODEBUDDY_CREDENTIAL_FILE = 'Tencent-Cloud.coding-copilot.info';
const WORKBUDDY_INFO_FILE = 'workbuddy-desktop.info';
const WORKBUDDY_OBSERVATION_PREFIX = 'workbuddy-desktop.info.';
const WORKBUDDY_OBSERVATION_SUFFIX = '.observation.json';

const ALLOWED_CODEBUDDY_DOMAIN_SUFFIXES = [
  'codebuddy.cn',
  'codebuddy.ai',
  'workbuddy.cn',
  'copilot.tencent.com',
  'copilot-staging.tencent.com',
  'copilot.qq.com',
  'copilot-staging.qq.com',
] as const;

function isLoopbackUrl(candidate: string): boolean {
  try {
    const parsed = new URL(candidate);
    return (
      parsed.hostname === '127.0.0.1' ||
      parsed.hostname === 'localhost' ||
      parsed.hostname === '::1' ||
      parsed.hostname === '[::1]'
    );
  } catch {
    return false;
  }
}

export function getDeepSeekPlatformOrigin(): string {
  const override = process.env.DEEPSEEK_OAUTH_PLATFORM_ORIGIN?.trim();
  const raw = override || DEFAULT_DSH_ORIGIN;
  return assertValidOAuthEndpointUrl(
    raw,
    Boolean(override && isLoopbackUrl(raw)),
    'DeepSeek platform origin'
  );
}

function dshIdentityHeaders(): Record<string, string> {
  const offsetSeconds = String(-new Date().getTimezoneOffset() * 60);
  return {
    'x-client-platform': 'web',
    'x-client-bundle-id': '',
    'x-client-locale': 'en_US',
    'x-client-timezone-offset': offsetSeconds,
  };
}

function parseDshEnvelope(payload: unknown): Record<string, unknown> {
  if (!payload || typeof payload !== 'object') {
    throw new Error('DeepSeek platform returned an empty response');
  }
  const root = payload as {
    code?: unknown;
    msg?: unknown;
    data?: {
      biz_code?: unknown;
      biz_msg?: unknown;
      biz_data?: unknown;
    } | null;
  };
  if (root.code !== undefined) {
    if (root.code !== 0) {
      if (root.code === 40003) {
        throw new Error('unauthorized');
      }
      throw new Error(
        `DeepSeek platform error code ${String(root.code)}${root.msg ? `: ${String(root.msg)}` : ''}`
      );
    }
    const data = root.data;
    if (!data || typeof data !== 'object') {
      throw new Error('DeepSeek platform response missing data');
    }
    if (data.biz_code !== undefined && data.biz_code !== 0) {
      throw new Error(
        `DeepSeek platform business error ${String(data.biz_code)}${data.biz_msg ? `: ${String(data.biz_msg)}` : ''}`
      );
    }
    if (data.biz_data && typeof data.biz_data === 'object') {
      return data.biz_data as Record<string, unknown>;
    }
    return data as Record<string, unknown>;
  }
  return payload as Record<string, unknown>;
}

function validateDshAuthorizeUrl(
  rawUrl: unknown,
  origin: string
): string | null {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  try {
    const parsed = new URL(rawUrl.trim());
    if (
      parsed.origin !== origin ||
      parsed.pathname !== '/dsh/authorize' ||
      parsed.username ||
      parsed.password ||
      parsed.hash
    ) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

function secureEqual(left: string, right: string): boolean {
  const a = Buffer.from(left, 'utf8');
  const b = Buffer.from(right, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

function dshDeviceModel(): { deviceModel: string; osVersion: string } {
  const platformMap: Record<string, string> = {
    win32: 'win32',
    darwin: 'darwin',
    linux: 'linux',
  };
  const archMap: Record<string, string> = {
    x64: 'x64',
    arm64: 'arm64',
    ia32: 'ia32',
  };
  const p = platformMap[process.platform] || process.platform;
  const a = archMap[process.arch] || process.arch;
  return {
    deviceModel: `${p}-${a}`,
    osVersion: `${p} ${os.release()}`.trim(),
  };
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderDshCallbackPage(ok: boolean, message: string): string {
  const badgeColor = ok ? '#15803d' : '#b91c1c';
  const badgeBg = ok ? '#dcfce7' : '#fee2e2';
  const badgeText = ok ? 'Connected' : 'Sign-in not completed';
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><title>DeepSeek Account Sign-in</title>
<style>
  body { font-family: system-ui, -apple-system, sans-serif; background: #0f172a; color: #f8fafc; margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px; }
  .card { max-width: 440px; width: 100%; background: #1e293b; border: 1px solid #334155; border-radius: 16px; padding: 28px; }
  .badge { display: inline-block; padding: 4px 10px; border-radius: 999px; font-size: 12px; font-weight: 600; color: ${badgeColor}; background: ${badgeBg}; margin-bottom: 14px; }
  h1 { margin: 0 0 10px; font-size: 20px; }
  p { margin: 0; color: #cbd5e1; line-height: 1.5; font-size: 14px; }
</style></head>
<body><main class="card"><span class="badge">${escapeHtml(badgeText)}</span><h1>${ok ? 'DeepSeek Connected' : 'Sign-in Issue'}</h1><p>${escapeHtml(message)}</p></main></body>
</html>`;
}

export interface DeepSeekStatusResult {
  ok: boolean;
  expired: boolean;
  externalAccountId: string | null;
  displayName: string | null;
  email: string | null;
  windows: QuotaWindow[];
  message: string;
}

export async function fetchDeepSeekAccountStatus(
  token: string,
  issuer: string,
  signal?: AbortSignal
): Promise<DeepSeekStatusResult> {
  const expectedOrigin = getDeepSeekPlatformOrigin();
  const trimmedIssuer = issuer.trim().replace(/\/+$/, '');
  if (trimmedIssuer !== expectedOrigin) {
    return {
      ok: false,
      expired: false,
      externalAccountId: null,
      displayName: null,
      email: null,
      windows: [],
      message:
        'DeepSeek credential issuer does not match the official platform',
    };
  }

  let expired = false;
  let externalAccountId: string | null = null;
  let displayName: string | null = null;
  let email: string | null = null;
  let windows: QuotaWindow[] = [];
  const errors: string[] = [];

  const commonHeaders = {
    Accept: 'application/json',
    'x-dsh-auth-token': token,
    ...dshIdentityHeaders(),
  };

  try {
    const profileRes = await providerRequest<unknown>({
      url: `${expectedOrigin}/auth-api/v0/users/current`,
      method: 'GET',
      headers: commonHeaders,
      timeoutMs: 10_000,
      redirect: 'manual',
      signal,
    });
    const profile = parseDshEnvelope(profileRes.data);
    externalAccountId =
      typeof profile.id === 'string' && profile.id.trim()
        ? profile.id.trim()
        : null;
    const idProfile =
      profile.id_profile && typeof profile.id_profile === 'object'
        ? (profile.id_profile as Record<string, unknown>)
        : null;
    displayName =
      typeof idProfile?.name === 'string' && idProfile.name.trim()
        ? idProfile.name.trim()
        : null;
    const contactRaw = profile.mobile ?? profile.mobile_number ?? profile.email;
    email =
      typeof contactRaw === 'string' && contactRaw.trim()
        ? contactRaw.trim()
        : null;
  } catch (error) {
    if (isProviderHttpError(error) && error.response.status === 401) {
      expired = true;
    } else if (error instanceof Error && error.message === 'unauthorized') {
      expired = true;
    } else {
      errors.push(
        error instanceof Error ? error.message : 'Profile fetch failed'
      );
    }
  }

  try {
    const summaryRes = await providerRequest<unknown>({
      url: `${expectedOrigin}/api/v0/users/get_user_summary`,
      method: 'GET',
      headers: commonHeaders,
      timeoutMs: 10_000,
      redirect: 'manual',
      signal,
    });
    const summary = parseDshEnvelope(summaryRes.data);
    windows = parseDeepSeekWalletsPayload(summary).windows;
  } catch (error) {
    if (isProviderHttpError(error) && error.response.status === 401) {
      expired = true;
    } else if (error instanceof Error && error.message === 'unauthorized') {
      expired = true;
    } else {
      errors.push(
        error instanceof Error ? error.message : 'Wallet fetch failed'
      );
    }
  }

  if (expired) {
    return {
      ok: false,
      expired: true,
      externalAccountId,
      displayName,
      email,
      windows: [],
      message: 'DeepSeek account session expired or rejected (HTTP 401)',
    };
  }

  const ok =
    errors.length === 0 || Boolean(externalAccountId || windows.length);
  return {
    ok,
    expired: false,
    externalAccountId,
    displayName: displayName || email,
    email,
    windows,
    message:
      errors.length > 0 && !ok
        ? redactSensitiveError(errors.join('; '), [token])
        : windows.length > 0
          ? 'DeepSeek wallet verified'
          : 'Connected',
  };
}

interface PendingDeepSeekSession {
  sessionId: string;
  userId: string;
  targetAccountId?: string;
  authorizeUrl: string;
  redirectUri: string;
  authorizeId: string;
  origin: string;
  state: string;
  verifier: string;
  status: CodexOAuthLoginSessionStatus;
  createdAt: number;
  expiresAt: number;
  server?: http.Server;
  timer?: ReturnType<typeof setTimeout>;
  action?: 'created' | 'updated';
  account?: ProviderAccountView;
  error?: string | null;
}

class DeepSeekOAuthSessionManager {
  private readonly sessions = new Map<string, PendingDeepSeekSession>();

  private cleanupExpired(now = Date.now()): void {
    for (const [id, session] of this.sessions.entries()) {
      if (session.status === 'pending' && session.expiresAt <= now) {
        session.status = 'expired';
        session.error = 'DeepSeek OAuth sign-in timed out. Please try again.';
        this.closeResources(session);
      }
      if (
        session.status !== 'pending' &&
        session.createdAt + COMPLETED_SESSION_RETENTION_MS <= now
      ) {
        this.sessions.delete(id);
      }
    }
  }

  private closeResources(session: PendingDeepSeekSession): void {
    if (session.timer) {
      clearTimeout(session.timer);
      session.timer = undefined;
    }
    if (session.server) {
      try {
        session.server.close();
      } catch {
        // ignore close errors
      }
      session.server = undefined;
    }
  }

  private toView(session: PendingDeepSeekSession): CodexOAuthLoginSessionView {
    return {
      sessionId: session.sessionId,
      pluginId: DEEPSEEK_OAUTH_PLUGIN_ID,
      status: session.status,
      flowType: 'pkce_loopback',
      authorizeUrl: session.authorizeUrl,
      redirectUri: session.redirectUri,
      expiresAt: session.expiresAt,
      ...(session.action ? { action: session.action } : {}),
      ...(session.account ? { account: session.account } : {}),
      ...(session.error ? { error: session.error } : {}),
    };
  }

  async startSession(
    userId: string,
    targetAccountId?: string
  ): Promise<CodexOAuthLoginSessionView> {
    this.cleanupExpired();
    const origin = getDeepSeekPlatformOrigin();
    const sessionId = randomUUID();
    const verifier = randomBytes(32).toString('base64url');
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const state = randomBytes(24).toString('base64url');

    const callbackHost =
      process.env.DEEPSEEK_OAUTH_CALLBACK_HOST?.trim() || '127.0.0.1';
    const portEnv = Number(process.env.DEEPSEEK_OAUTH_CALLBACK_PORT ?? 0);
    const listenPort =
      Number.isInteger(portEnv) && portEnv >= 0 && portEnv <= 65535
        ? portEnv
        : 0;

    let session!: PendingDeepSeekSession;
    const server = http.createServer((req, res) => {
      void this.handleCallback(session, req, res);
    });

    await new Promise<void>((resolve, reject) => {
      const onErr = (err: Error) => {
        server.removeListener('listening', onListen);
        reject(err);
      };
      const onListen = () => {
        server.removeListener('error', onErr);
        resolve();
      };
      server.once('error', onErr);
      server.once('listening', onListen);
      server.listen(listenPort, callbackHost);
    });

    const address = server.address() as AddressInfo;
    const redirectHost =
      callbackHost === '0.0.0.0' || callbackHost === '::'
        ? '127.0.0.1'
        : callbackHost;
    const redirectUri = `http://${redirectHost}:${address.port}${DSH_CALLBACK_PATH}`;

    let initData: Record<string, unknown>;
    try {
      const res = await providerRequest<unknown>({
        url: `${origin}/auth-api/v0/dsh/auth_init`,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          ...dshIdentityHeaders(),
        },
        body: JSON.stringify({
          code_challenge: challenge,
          code_challenge_method: 'S256',
          state,
          redirect_uri: redirectUri,
          locale: 'en_US',
          login_source: 'web',
        }),
        timeoutMs: 10_000,
        redirect: 'manual',
      });
      initData = parseDshEnvelope(res.data);
    } catch (error) {
      try {
        server.close();
      } catch {
        // ignore
      }
      throw new ProviderAccountError(
        `DeepSeek sign-in init failed: ${error instanceof Error ? error.message : String(error)}`,
        502
      );
    }

    const authorizeUrl = validateDshAuthorizeUrl(
      initData.authorize_url,
      origin
    );
    const authorizeId =
      typeof initData.authorize_id === 'string' && initData.authorize_id.trim()
        ? initData.authorize_id.trim()
        : '';
    if (!authorizeUrl || !authorizeId) {
      try {
        server.close();
      } catch {
        // ignore
      }
      throw new ProviderAccountError(
        'DeepSeek platform returned an unexpected authorization URL or id',
        502
      );
    }

    const expiresInSec =
      typeof initData.expires_in === 'number' && initData.expires_in > 0
        ? initData.expires_in
        : 600;
    const ttlMs = Math.min(expiresInSec * 1000, DSH_LOGIN_TIMEOUT_MS);
    const createdAt = Date.now();
    const expiresAt = createdAt + ttlMs;

    session = {
      sessionId,
      userId,
      targetAccountId,
      authorizeUrl,
      redirectUri,
      authorizeId,
      origin,
      state,
      verifier,
      status: 'pending',
      createdAt,
      expiresAt,
      server,
    };

    session.timer = setTimeout(() => {
      if (session.status === 'pending') {
        session.status = 'expired';
        session.error = 'DeepSeek OAuth sign-in timed out. Please try again.';
        this.closeResources(session);
      }
    }, ttlMs);
    session.timer.unref?.();

    this.sessions.set(sessionId, session);
    return this.toView(session);
  }

  private async handleCallback(
    session: PendingDeepSeekSession,
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<void> {
    if (session.status !== 'pending') {
      res.writeHead(409, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        renderDshCallbackPage(
          false,
          'This sign-in session is no longer active. Return to Libre WebUI.'
        )
      );
      return;
    }

    const parsedUrl = new URL(
      req.url || '/',
      session.redirectUri || 'http://127.0.0.1'
    );
    if (parsedUrl.pathname !== DSH_CALLBACK_PATH) {
      res.writeHead(404);
      res.end();
      return;
    }

    const returnedState = parsedUrl.searchParams.get('state') || '';
    const code = parsedUrl.searchParams.get('code') || '';
    const errParam = parsedUrl.searchParams.get('error') || '';

    if (errParam) {
      session.status = 'cancelled';
      session.error = `DeepSeek sign-in was cancelled (${errParam}).`;
      this.closeResources(session);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(renderDshCallbackPage(false, session.error));
      return;
    }

    if (!returnedState || !secureEqual(returnedState, session.state)) {
      res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(renderDshCallbackPage(false, 'Invalid OAuth state parameter.'));
      return;
    }

    if (!code) {
      res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(renderDshCallbackPage(false, 'Missing authorization code.'));
      return;
    }

    try {
      const { deviceModel, osVersion } = dshDeviceModel();
      const exchangeRes = await providerRequest<unknown>({
        url: `${session.origin}/auth-api/v0/dsh/auth_exchange`,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          ...dshIdentityHeaders(),
        },
        body: JSON.stringify({
          authorize_id: session.authorizeId,
          code,
          code_verifier: session.verifier,
          redirect_uri: session.redirectUri,
          device_model: deviceModel,
          os_version: osVersion,
        }),
        timeoutMs: 10_000,
        redirect: 'manual',
      });
      const exchange = parseDshEnvelope(exchangeRes.data);
      const token =
        typeof exchange.token === 'string' && exchange.token.trim()
          ? exchange.token.trim()
          : '';
      const issuer =
        typeof exchange.issuer === 'string' && exchange.issuer.trim()
          ? exchange.issuer.trim().replace(/\/+$/, '')
          : session.origin;
      if (!token) {
        throw new Error('DeepSeek auth_exchange did not return a token');
      }
      if (issuer !== session.origin) {
        throw new Error(
          'DeepSeek credential issuer does not match the official platform'
        );
      }

      const status = await fetchDeepSeekAccountStatus(token, issuer);
      const tokenHash = createHash('sha256').update(token).digest('hex');
      const stableIdentityKey = status.externalAccountId
        ? `dsh:${status.externalAccountId}`
        : `dsh:${tokenHash.slice(0, 24)}`;

      const upserted = await providerAccountService.upsertOAuthAccount(
        session.userId,
        {
          pluginId: DEEPSEEK_OAUTH_PLUGIN_ID,
          targetAccountId: session.targetAccountId,
          authType: 'oauth',
          displayName: status.displayName || status.email || 'DeepSeek Account',
          accessToken: token,
          expiresAtMs: null,
          tokenUrl: issuer,
          identity: {
            stableIdentityKey,
            externalAccountId: status.externalAccountId,
            email: status.email,
            displayName: status.displayName || status.email,
          },
          metadata: {
            apiBaseUrl: issuer,
            oauthTokenUrl: issuer,
          },
          observedWindows: status.windows,
          successMessage: status.message,
        }
      );

      session.status = 'completed';
      session.account = upserted.account;
      session.action = upserted.action;
      this.closeResources(session);

      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        renderDshCallbackPage(
          true,
          'DeepSeek account connected. You can close this window and return to Libre WebUI.'
        )
      );
    } catch (error) {
      session.status = 'failed';
      session.error =
        error instanceof Error ? error.message : 'DeepSeek login failed';
      this.closeResources(session);
      logger.warn(`DeepSeek OAuth exchange failed: ${session.error}`);
      res.writeHead(500, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(renderDshCallbackPage(false, session.error));
    }
  }

  getSession(
    sessionId: string,
    userId: string
  ): CodexOAuthLoginSessionView | null {
    this.cleanupExpired();
    const session = this.sessions.get(sessionId);
    if (!session || session.userId !== userId) return null;
    return this.toView(session);
  }

  async cancelSession(
    sessionId: string,
    userId: string
  ): Promise<CodexOAuthLoginSessionView | null> {
    const session = this.sessions.get(sessionId);
    if (!session || session.userId !== userId) return null;
    if (session.status === 'pending') {
      session.status = 'cancelled';
      session.error = 'Sign-in cancelled by user.';
      this.closeResources(session);
      providerRequest({
        url: `${session.origin}/auth-api/v0/dsh/auth_cancel`,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          ...dshIdentityHeaders(),
        },
        body: JSON.stringify({ authorize_id: session.authorizeId }),
        timeoutMs: 3_000,
        redirect: 'manual',
      }).catch(() => {});
    }
    return this.toView(session);
  }

  shutdown(): void {
    for (const session of this.sessions.values()) {
      this.closeResources(session);
    }
    this.sessions.clear();
  }
}

export const deepseekOAuthService = new DeepSeekOAuthSessionManager();

// ---------------------------------------------------------------------------
// CodeBuddy (Tencent Cloud Coding Copilot) Local Snapshot + Read-only Quota
// ---------------------------------------------------------------------------

export function getCodebuddyAuthDir(): string {
  const override = process.env.CODEBUDDY_AUTH_DIR?.trim();
  if (override) return override;
  const home = os.homedir();
  if (process.platform === 'darwin') {
    return path.join(
      home,
      'Library',
      'Application Support',
      'CodeBuddyExtension',
      'Data',
      'Public',
      'auth'
    );
  }
  if (process.platform === 'win32') {
    const localAppData =
      process.env.LOCALAPPDATA?.trim() || path.join(home, 'AppData', 'Local');
    return path.join(
      localAppData,
      'CodeBuddyExtension',
      'Data',
      'Public',
      'auth'
    );
  }
  const xdgData =
    process.env.XDG_DATA_HOME?.trim() || path.join(home, '.local', 'share');
  return path.join(xdgData, 'CodeBuddyExtension', 'Data', 'Public', 'auth');
}

interface ParsedCodebuddySnapshot {
  uid: string;
  domain: string | null;
  nickname: string | null;
  enterpriseId: string | null;
  accessToken: string;
  accessExpiresAtMs: number | null;
  refreshExpiresAtMs: number | null;
}

function parseTimestampMs(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw > 1e12 ? Math.round(raw) : Math.round(raw * 1000);
  }
  if (typeof raw === 'string' && raw.trim()) {
    const n = Number(raw);
    if (Number.isFinite(n) && n > 0) {
      return n > 1e12 ? Math.round(n) : Math.round(n * 1000);
    }
    const ms = Date.parse(raw);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

export function parseCodebuddySnapshot(
  rawJson: string
): ParsedCodebuddySnapshot | null {
  let doc: Record<string, unknown>;
  try {
    doc = JSON.parse(rawJson) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (!doc || typeof doc !== 'object' || '$wbEncrypted' in doc) {
    return null;
  }
  const auth =
    doc.auth && typeof doc.auth === 'object'
      ? (doc.auth as Record<string, unknown>)
      : null;
  const account =
    doc.account && typeof doc.account === 'object'
      ? (doc.account as Record<string, unknown>)
      : null;
  if (!auth || !account) return null;

  const uidRaw = account.uid;
  const uid =
    typeof uidRaw === 'string'
      ? uidRaw.trim()
      : typeof uidRaw === 'number'
        ? String(uidRaw)
        : '';
  const accessToken =
    typeof auth.accessToken === 'string' ? auth.accessToken.trim() : '';
  if (!uid || !accessToken) return null;

  const domain =
    typeof auth.domain === 'string' && auth.domain.trim()
      ? auth.domain.trim()
      : null;
  const nickname =
    typeof account.nickname === 'string' && account.nickname.trim()
      ? account.nickname.trim()
      : null;
  const enterpriseId =
    typeof account.enterpriseId === 'string' && account.enterpriseId.trim()
      ? account.enterpriseId.trim()
      : null;

  let accessExpiresAtMs = parseTimestampMs(auth.expiresAt);
  if (accessExpiresAtMs === null) {
    const refreshed = parseTimestampMs(auth.lastRefreshTime);
    const expiresIn =
      typeof auth.expiresIn === 'number'
        ? auth.expiresIn
        : Number(auth.expiresIn);
    if (refreshed !== null && Number.isFinite(expiresIn) && expiresIn > 0) {
      accessExpiresAtMs = refreshed + Math.round(expiresIn * 1000);
    }
  }

  let refreshExpiresAtMs = parseTimestampMs(auth.refreshExpiresAt);
  if (refreshExpiresAtMs === null) {
    const refreshed = parseTimestampMs(auth.lastRefreshTime);
    const refreshIn =
      typeof auth.refreshExpiresIn === 'number'
        ? auth.refreshExpiresIn
        : Number(auth.refreshExpiresIn);
    if (refreshed !== null && Number.isFinite(refreshIn) && refreshIn > 0) {
      refreshExpiresAtMs = refreshed + Math.round(refreshIn * 1000);
    }
  }

  return {
    uid,
    domain,
    nickname,
    enterpriseId,
    accessToken,
    accessExpiresAtMs,
    refreshExpiresAtMs,
  };
}

export function resolveCodebuddyBaseUrl(domain?: string | null): string | null {
  const testOverride = process.env.CODEBUDDY_QUOTA_BASE_URL?.trim();
  if (testOverride) {
    return assertValidOAuthEndpointUrl(
      testOverride,
      isLoopbackUrl(testOverride),
      'CodeBuddy quota endpoint'
    );
  }
  const host = (domain || '').trim().replace(/\.+$/, '').toLowerCase();
  if (!host || !/^[a-z0-9-.]+$/.test(host)) {
    return null;
  }
  const allowed = ALLOWED_CODEBUDDY_DOMAIN_SUFFIXES.some(
    suffix => host === suffix || host.endsWith(`.${suffix}`)
  );
  return allowed ? `https://${host}` : null;
}

export async function hasLocalCodebuddySession(): Promise<boolean> {
  try {
    const filePath = path.join(
      getCodebuddyAuthDir(),
      CODEBUDDY_CREDENTIAL_FILE
    );
    const raw = await fs.readFile(filePath, 'utf8');
    return parseCodebuddySnapshot(raw) !== null;
  } catch {
    return false;
  }
}

export async function fetchCodebuddyQuota(
  rawSnapshotJson: string,
  signal?: AbortSignal
): Promise<{
  ok: boolean;
  expired: boolean;
  refreshPending: boolean;
  planName: string | null;
  windows: QuotaWindow[];
  message: string;
}> {
  const snap = parseCodebuddySnapshot(rawSnapshotJson);
  if (!snap) {
    return {
      ok: false,
      expired: false,
      refreshPending: false,
      planName: null,
      windows: [],
      message: 'Unrecognized CodeBuddy credential snapshot',
    };
  }

  const now = Date.now();
  if (snap.refreshExpiresAtMs !== null && snap.refreshExpiresAtMs <= now) {
    return {
      ok: false,
      expired: true,
      refreshPending: false,
      planName: null,
      windows: [],
      message: 'CodeBuddy refresh token expired; sign in via CodeBuddy CLI',
    };
  }
  if (snap.accessExpiresAtMs !== null && snap.accessExpiresAtMs <= now) {
    return {
      ok: false,
      expired: false,
      refreshPending: true,
      planName: null,
      windows: [],
      message:
        'CodeBuddy access token awaiting renewal by the native CodeBuddy client',
    };
  }

  const baseUrl = resolveCodebuddyBaseUrl(snap.domain);
  if (!baseUrl) {
    return {
      ok: false,
      expired: false,
      refreshPending: false,
      planName: null,
      windows: [],
      message: `Refusing CodeBuddy quota query for unallowlisted domain: ${snap.domain || 'missing'}`,
    };
  }

  const endpointPath = snap.enterpriseId
    ? '/v2/billing/meter/get-enterprise-user-usage'
    : '/billing/meter/get-user-resource-summary';

  try {
    const res = await providerRequest<unknown>({
      url: `${baseUrl}${endpointPath}`,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${snap.accessToken}`,
        'X-User-Id': snap.uid,
        ...(snap.domain ? { 'X-Domain': snap.domain } : {}),
        'X-Product': 'codebuddy',
      },
      body: '{}',
      timeoutMs: 10_000,
      redirect: 'error',
      signal,
    });
    const parsed = parseCodebuddyQuotaPayload(res.data, now);
    return {
      ok: true,
      expired: false,
      refreshPending: false,
      planName: parsed.planName,
      windows: parsed.windows,
      message:
        parsed.windows.length > 0 ? 'CodeBuddy quota verified' : 'Connected',
    };
  } catch (error) {
    if (isProviderHttpError(error)) {
      const status = error.response.status;
      return {
        ok: false,
        expired: status === 401 || status === 403,
        refreshPending: false,
        planName: null,
        windows: [],
        message: redactSensitiveError(
          status === 401 || status === 403
            ? `CodeBuddy authentication rejected (HTTP ${status})`
            : `CodeBuddy quota check returned HTTP ${status}`,
          [snap.accessToken]
        ),
      };
    }
    return {
      ok: false,
      expired: false,
      refreshPending: false,
      planName: null,
      windows: [],
      message: redactSensitiveError(
        error instanceof Error
          ? error.message
          : 'Unable to reach CodeBuddy API',
        [snap.accessToken]
      ),
    };
  }
}

export async function importLocalCodebuddyAccount(
  userId: string
): Promise<{ account: ProviderAccountView; action: 'created' | 'updated' }> {
  const authDir = getCodebuddyAuthDir();
  const filePath = path.join(authDir, CODEBUDDY_CREDENTIAL_FILE);
  let rawJson: string;
  try {
    rawJson = await fs.readFile(filePath, 'utf8');
  } catch {
    throw new ProviderAccountError(
      `CodeBuddy credential file not found at ${filePath}. Sign in using CodeBuddy CLI or IDE first.`,
      404
    );
  }

  const snap = parseCodebuddySnapshot(rawJson);
  if (!snap) {
    throw new ProviderAccountError(
      'CodeBuddy credential file is missing valid uid/accessToken fields or is encrypted by WorkBuddy.',
      400
    );
  }

  const quota = await fetchCodebuddyQuota(rawJson);
  const stableIdentityKey = `codebuddy:${snap.uid}@${snap.domain || 'default'}`;

  return providerAccountService.upsertOAuthAccount(userId, {
    pluginId: CODEBUDDY_OAUTH_PLUGIN_ID,
    authType: 'oauth',
    displayName: snap.nickname || snap.uid,
    accessToken: rawJson,
    expiresAtMs: snap.refreshExpiresAtMs ?? snap.accessExpiresAtMs,
    identity: {
      stableIdentityKey,
      externalAccountId: snap.uid,
      displayName: snap.nickname || snap.uid,
      planName: quota.planName,
    },
    metadata: {
      codebuddyDomain: snap.domain,
      enterpriseId: snap.enterpriseId,
    },
    observedWindows: quota.windows,
    successMessage: 'Imported CodeBuddy local credential snapshot',
  });
}

// ---------------------------------------------------------------------------
// WorkBuddy Desktop Snapshot Import (preserves $wbEncrypted envelopes)
// ---------------------------------------------------------------------------

export function getWorkbuddyPaths(): {
  authDir: string;
  dataDir: string;
  infoFile: string;
  keyblobFile: string;
  profileSnapshotFile: string;
} {
  const home = os.homedir();
  const defaultDataDir =
    process.env.WORKBUDDY_DATA_DIR?.trim() || path.join(home, '.workbuddy');
  let defaultSharedAuth: string;
  if (process.platform === 'darwin') {
    defaultSharedAuth = path.join(
      home,
      'Library',
      'Application Support',
      'CodeBuddyExtension',
      'Data',
      'Public',
      'auth'
    );
  } else if (process.platform === 'win32') {
    const localAppData =
      process.env.LOCALAPPDATA?.trim() || path.join(home, 'AppData', 'Local');
    defaultSharedAuth = path.join(
      localAppData,
      'CodeBuddyExtension',
      'Data',
      'Public',
      'auth'
    );
  } else {
    const xdgData =
      process.env.XDG_DATA_HOME?.trim() || path.join(home, '.local', 'share');
    defaultSharedAuth = path.join(
      xdgData,
      'CodeBuddyExtension',
      'Data',
      'Public',
      'auth'
    );
  }
  const authDir = process.env.WORKBUDDY_AUTH_DIR?.trim() || defaultSharedAuth;
  return {
    authDir,
    dataDir: defaultDataDir,
    infoFile: path.join(authDir, WORKBUDDY_INFO_FILE),
    keyblobFile: path.join(defaultDataDir, 'keyblob'),
    profileSnapshotFile: path.join(
      defaultDataDir,
      'storage',
      'skeleton',
      'account-snapshot.json'
    ),
  };
}

export async function hasLocalWorkbuddySession(): Promise<boolean> {
  try {
    const { infoFile } = getWorkbuddyPaths();
    const raw = await fs.readFile(infoFile, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    return Boolean(parsed && typeof parsed === 'object');
  } catch {
    return false;
  }
}

export async function importLocalWorkbuddyAccount(
  userId: string
): Promise<{ account: ProviderAccountView; action: 'created' | 'updated' }> {
  const paths = getWorkbuddyPaths();
  let infoBytes: Buffer;
  try {
    infoBytes = await fs.readFile(paths.infoFile);
  } catch {
    throw new ProviderAccountError(
      `WorkBuddy credential file not found at ${paths.infoFile}. Sign in via the WorkBuddy desktop app first.`,
      404
    );
  }

  let infoDoc: Record<string, unknown>;
  try {
    infoDoc = JSON.parse(infoBytes.toString('utf8')) as Record<string, unknown>;
  } catch {
    throw new ProviderAccountError(
      'WorkBuddy credential file is not valid JSON.',
      400
    );
  }

  const observations: Record<string, string> = {};
  try {
    const entries = await fs.readdir(paths.authDir);
    for (const entry of entries) {
      if (
        entry.startsWith(WORKBUDDY_OBSERVATION_PREFIX) &&
        entry.endsWith(WORKBUDDY_OBSERVATION_SUFFIX)
      ) {
        const obsBytes = await fs.readFile(path.join(paths.authDir, entry));
        observations[entry] = obsBytes.toString('base64');
      }
    }
  } catch {
    // optional observation files
  }

  let keyblob: string | null = null;
  try {
    const kbBytes = await fs.readFile(paths.keyblobFile);
    keyblob = kbBytes.toString('base64');
  } catch {
    // optional keyblob
  }

  let profileDoc: Record<string, unknown> | null = null;
  try {
    const snapRaw = await fs.readFile(paths.profileSnapshotFile, 'utf8');
    profileDoc = JSON.parse(snapRaw) as Record<string, unknown>;
  } catch {
    // optional profile snapshot
  }

  const accountObj =
    infoDoc.account && typeof infoDoc.account === 'object'
      ? (infoDoc.account as Record<string, unknown>)
      : null;
  const authObj =
    infoDoc.auth && typeof infoDoc.auth === 'object'
      ? (infoDoc.auth as Record<string, unknown>)
      : null;

  const extractString = (...candidates: unknown[]): string | null => {
    for (const c of candidates) {
      if (typeof c === 'string' && c.trim() && !c.includes('$wbEncrypted')) {
        return c.trim();
      }
      if (typeof c === 'number' && Number.isFinite(c)) {
        return String(c);
      }
    }
    return null;
  };

  const uid = extractString(
    profileDoc?.uid,
    profileDoc?.userId,
    accountObj?.uid,
    infoDoc.uid
  );
  const nickname = extractString(
    profileDoc?.nickname,
    profileDoc?.name,
    accountObj?.nickname,
    infoDoc.nickname
  );
  const planName = extractString(
    profileDoc?.planName,
    profileDoc?.plan,
    profileDoc?.edition
  );
  const domain = extractString(authObj?.domain);
  const expiresAtMs = parseTimestampMs(
    authObj?.refreshExpiresAt ?? authObj?.expiresAt
  );

  const infoDigest = createHash('sha256')
    .update(infoBytes)
    .digest('hex')
    .slice(0, 24);
  const stableId = uid ? `workbuddy:${uid}` : `workbuddy:snap-${infoDigest}`;

  const bundlePayload = JSON.stringify({
    version: 1,
    info: infoBytes.toString('base64'),
    observations,
    ...(keyblob ? { keyblob } : {}),
  });

  return providerAccountService.upsertOAuthAccount(userId, {
    pluginId: WORKBUDDY_ACCOUNT_PLUGIN_ID,
    authType: 'local_cli',
    displayName: nickname || uid || `WorkBuddy (${infoDigest.slice(0, 8)})`,
    accessToken: bundlePayload,
    expiresAtMs,
    identity: {
      stableIdentityKey: stableId,
      externalAccountId: uid ?? infoDigest,
      displayName: nickname || uid || 'WorkBuddy Account',
      planName,
    },
    metadata: {
      codebuddyDomain: domain,
    },
    successMessage: 'Imported WorkBuddy desktop snapshot',
  });
}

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

import { providerRequest } from '../utils/providerFetch.js';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createLogger } from '../utils/logger.js';

const logger = createLogger('codex-oauth');

/**
 * Reuses the Codex CLI's ChatGPT sign-in for the bundled "codex-oauth"
 * provider plugin. Tokens live in the CLI's own auth file; this service only
 * reads them, refreshes them through the same public OAuth client the CLI
 * uses, and writes refreshed tokens back so the CLI keeps working too.
 * Token values are never logged.
 */

export const CODEX_OAUTH_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann';
/** Overridable for tests only; production always talks to auth.openai.com. */
export const getCodexOAuthTokenUrl = (): string =>
  process.env.CODEX_OAUTH_TOKEN_URL || 'https://auth.openai.com/oauth/token';
/** Refresh slightly early so an in-flight request never carries a dead token. */
const EXPIRY_MARGIN_MS = 60_000;

export const CODEX_OAUTH_PLUGIN_ID = 'codex-oauth';

interface CodexAuthFile {
  OPENAI_API_KEY?: string | null;
  tokens?: {
    id_token?: string;
    access_token?: string;
    refresh_token?: string;
    account_id?: string;
  };
  last_refresh?: string;
}

interface JwtClaims {
  exp?: number;
  sub?: string;
  email?: string;
  name?: string;
  chatgpt_account_id?: string;
  chatgpt_plan_type?: string;
  chatgpt_user_id?: string;
  'https://api.openai.com/auth'?: {
    chatgpt_account_id?: string;
    chatgpt_plan_type?: string;
    chatgpt_user_id?: string;
    user_id?: string;
  };
  'https://api.openai.com/profile'?: {
    email?: string;
    name?: string;
  };
}

export interface CodexTokenIdentity {
  chatgptAccountId: string | null;
  subject: string | null;
  email: string | null;
  displayName: string | null;
  planName: string | null;
  expiresAtMs: number | null;
  stableIdentityKey: string | null;
}

export interface CodexCliSessionMetadata {
  available: boolean;
  externalAccountId: string | null;
  email: string | null;
  displayName: string | null;
  planName: string | null;
  expiresAtMs: number | null;
}

export interface CodexSessionSnapshot {
  accessToken: string;
  accountId: string | null;
  email: string | null;
  displayName: string | null;
  planName: string | null;
  expiresAtMs: number;
}

const codexEnabled = (): boolean =>
  process.env.CODEX_OAUTH_MODELS_ENABLED !== 'false';

function authFilePath(): string {
  const home = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  return path.join(home, 'auth.json');
}

export function decodeJwtClaims(token: string): JwtClaims | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    return JSON.parse(
      Buffer.from(parts[1], 'base64url').toString('utf8')
    ) as JwtClaims;
  } catch {
    return null;
  }
}

function accountIdFromClaims(claims: JwtClaims | null): string | undefined {
  return (
    claims?.chatgpt_account_id ||
    claims?.['https://api.openai.com/auth']?.chatgpt_account_id
  );
}

const PLAN_LABELS: Readonly<Record<string, string>> = {
  plus: 'Plus',
  pro: 'Pro',
  team: 'Team',
  enterprise: 'Enterprise',
  free: 'Free',
  go: 'Go',
  edu: 'Edu',
};

export function normalizeCodexPlanName(
  raw: string | null | undefined
): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const normalized = PLAN_LABELS[trimmed.toLowerCase()];
  if (normalized) return normalized;
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
}

export function extractCodexTokenIdentity(tokens: {
  accessToken?: string | null;
  idToken?: string | null;
  fallbackAccountId?: string | null;
}): CodexTokenIdentity {
  const accessClaims = tokens.accessToken
    ? decodeJwtClaims(tokens.accessToken)
    : null;
  const idClaims = tokens.idToken ? decodeJwtClaims(tokens.idToken) : null;

  const chatgptAccountId =
    accountIdFromClaims(accessClaims) ||
    accountIdFromClaims(idClaims) ||
    tokens.fallbackAccountId?.trim() ||
    null;

  const subject =
    idClaims?.sub?.trim() ||
    accessClaims?.sub?.trim() ||
    accessClaims?.chatgpt_user_id?.trim() ||
    accessClaims?.['https://api.openai.com/auth']?.chatgpt_user_id?.trim() ||
    accessClaims?.['https://api.openai.com/auth']?.user_id?.trim() ||
    idClaims?.chatgpt_user_id?.trim() ||
    null;

  const email =
    idClaims?.email?.trim() ||
    idClaims?.['https://api.openai.com/profile']?.email?.trim() ||
    accessClaims?.email?.trim() ||
    accessClaims?.['https://api.openai.com/profile']?.email?.trim() ||
    null;

  const displayName =
    idClaims?.name?.trim() ||
    idClaims?.['https://api.openai.com/profile']?.name?.trim() ||
    accessClaims?.name?.trim() ||
    email ||
    null;

  const rawPlan =
    accessClaims?.chatgpt_plan_type ||
    accessClaims?.['https://api.openai.com/auth']?.chatgpt_plan_type ||
    idClaims?.chatgpt_plan_type ||
    idClaims?.['https://api.openai.com/auth']?.chatgpt_plan_type ||
    null;
  const planName = normalizeCodexPlanName(rawPlan);

  const expiresAtMs =
    typeof accessClaims?.exp === 'number' && Number.isFinite(accessClaims.exp)
      ? accessClaims.exp * 1000
      : null;

  const stableIdentityKey =
    chatgptAccountId && subject
      ? `${chatgptAccountId}:${subject}`
      : chatgptAccountId || subject || (email ? email.toLowerCase() : null);

  return {
    chatgptAccountId,
    subject,
    email,
    displayName,
    planName,
    expiresAtMs,
    stableIdentityKey,
  };
}

export class CodexOAuthService {
  private cachedAccessToken: string | null = null;
  private cachedAccountId: string | undefined;
  private cachedExpiryMs = 0;
  private cachedEmail: string | null = null;
  private cachedDisplayName: string | null = null;
  private cachedPlanName: string | null = null;
  private refreshFlight: {
    controller: AbortController;
    promise: Promise<void>;
    settled: boolean;
    waiters: number;
  } | null = null;

  /** Whether the Codex CLI sign-in exists on this server. */
  isAvailable(): boolean {
    if (!codexEnabled()) return false;
    try {
      const parsed = JSON.parse(
        fs.readFileSync(authFilePath(), 'utf8')
      ) as CodexAuthFile;
      return Boolean(parsed.tokens?.refresh_token);
    } catch {
      return false;
    }
  }

  /**
   * Returns only non-sensitive metadata describing the server's active Codex
   * CLI session (`~/.codex/auth.json`). Never returns raw tokens.
   */
  getCliSessionInfo(): CodexCliSessionMetadata {
    if (!codexEnabled()) {
      return {
        available: false,
        externalAccountId: null,
        email: null,
        displayName: null,
        planName: null,
        expiresAtMs: null,
      };
    }
    try {
      const parsed = JSON.parse(
        fs.readFileSync(authFilePath(), 'utf8')
      ) as CodexAuthFile;
      const hasSession = Boolean(
        parsed.tokens?.refresh_token || parsed.tokens?.access_token
      );
      if (!hasSession) {
        return {
          available: false,
          externalAccountId: null,
          email: null,
          displayName: null,
          planName: null,
          expiresAtMs: null,
        };
      }
      const identity = extractCodexTokenIdentity({
        accessToken: parsed.tokens?.access_token,
        idToken: parsed.tokens?.id_token,
        fallbackAccountId: parsed.tokens?.account_id,
      });
      return {
        available: true,
        externalAccountId: identity.chatgptAccountId,
        email: identity.email,
        displayName: identity.displayName,
        planName: identity.planName,
        expiresAtMs: identity.expiresAtMs,
      };
    } catch {
      return {
        available: false,
        externalAccountId: null,
        email: null,
        displayName: null,
        planName: null,
        expiresAtMs: null,
      };
    }
  }

  /**
   * Last known access token, for synchronous header building. Call
   * ensureFreshToken() on the async request path first.
   */
  getCachedAccessToken(): string | null {
    if (!this.cachedAccessToken) this.loadFromDisk();
    return this.cachedAccessToken;
  }

  getCachedAccountId(): string | undefined {
    if (!this.cachedAccessToken) this.loadFromDisk();
    return this.cachedAccountId;
  }

  /** Refresh the access token when missing or near expiry (single flight). */
  ensureFreshToken(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      return Promise.reject(
        signal.reason instanceof Error
          ? signal.reason
          : new Error('Codex token refresh was cancelled')
      );
    }
    if (!codexEnabled()) return Promise.resolve();
    // Returned as is: callers join the shared refresh without an extra hop.
    return this.ensureValidFor(EXPIRY_MARGIN_MS, signal);
  }

  /**
   * Captures a consistent, immutable snapshot of the active Codex CLI session
   * for the duration of a single run so external CLI switches mid-run never
   * mix two accounts in one request.
   */
  async getFreshSessionSnapshot(
    signal?: AbortSignal
  ): Promise<CodexSessionSnapshot> {
    throwIfAborted(signal);
    if (!codexEnabled()) {
      throw new Error('Codex OAuth is disabled on this server.');
    }
    if (!this.refreshFlight) {
      this.loadFromDisk();
    }
    await this.ensureValidFor(EXPIRY_MARGIN_MS, signal);
    if (!this.cachedAccessToken) {
      throw new Error(
        'Codex sign-in not found on this server. Run "codex login" as the server user.'
      );
    }
    return {
      accessToken: this.cachedAccessToken,
      accountId: this.cachedAccountId ?? null,
      email: this.cachedEmail,
      displayName: this.cachedDisplayName,
      planName: this.cachedPlanName,
      expiresAtMs: this.cachedExpiryMs,
    };
  }

  /**
   * The CLI's ChatGPT sign-in, valid for at least `minValidityMs`. Work uses
   * this whether or not the Codex (ChatGPT) models are offered in Chat,
   * because it runs the Codex CLI itself rather than this provider.
   */
  async signIn(
    minValidityMs: number,
    signal?: AbortSignal
  ): Promise<{ accessToken: string; accountId?: string; expiresAtMs: number }> {
    throwIfAborted(signal);
    await this.ensureValidFor(minValidityMs, signal);
    if (!this.cachedAccessToken) {
      throw new Error(
        'Codex sign-in not found on this server. Run "codex login" as the server user.'
      );
    }
    return {
      accessToken: this.cachedAccessToken,
      ...(this.cachedAccountId ? { accountId: this.cachedAccountId } : {}),
      expiresAtMs: this.cachedExpiryMs,
    };
  }

  private async ensureValidFor(
    marginMs: number,
    signal?: AbortSignal
  ): Promise<void> {
    const fresh = () =>
      this.cachedAccessToken && Date.now() < this.cachedExpiryMs - marginMs;
    if (fresh()) return;
    // The CLI may have refreshed on its own since this process last looked.
    this.loadFromDisk();
    if (fresh()) return;
    if (!this.refreshFlight) {
      const controller = new AbortController();
      const flight = {
        controller,
        promise: Promise.resolve(),
        settled: false,
        waiters: 0,
      };
      flight.promise = this.refresh(controller.signal).finally(() => {
        flight.settled = true;
        if (this.refreshFlight === flight) this.refreshFlight = null;
      });
      this.refreshFlight = flight;
    }
    const flight = this.refreshFlight;
    flight.waiters += 1;
    try {
      await waitForSharedRefresh(flight.promise, signal);
    } finally {
      flight.waiters = Math.max(0, flight.waiters - 1);
      if (
        flight.waiters === 0 &&
        !flight.settled &&
        this.refreshFlight === flight
      ) {
        // Every interested generation has gone away. Keep the aborted flight
        // registered until Axios settles so an immediate retry cannot overlap
        // a refresh-token exchange that is still tearing down.
        flight.controller.abort(new Error('Codex token refresh was cancelled'));
      }
    }
  }

  private loadFromDisk(): void {
    try {
      const parsed = JSON.parse(
        fs.readFileSync(authFilePath(), 'utf8')
      ) as CodexAuthFile;
      const accessToken = parsed.tokens?.access_token;
      if (!accessToken) {
        this.cachedAccessToken = null;
        this.cachedAccountId = undefined;
        this.cachedExpiryMs = 0;
        this.cachedEmail = null;
        this.cachedDisplayName = null;
        this.cachedPlanName = null;
        return;
      }
      const identity = extractCodexTokenIdentity({
        accessToken,
        idToken: parsed.tokens?.id_token,
        fallbackAccountId: parsed.tokens?.account_id,
      });
      this.cachedAccessToken = accessToken;
      this.cachedAccountId = identity.chatgptAccountId ?? undefined;
      this.cachedExpiryMs = identity.expiresAtMs ?? 0;
      this.cachedEmail = identity.email;
      this.cachedDisplayName = identity.displayName;
      this.cachedPlanName = identity.planName;
    } catch {
      // Unavailable or unreadable; isAvailable() reports this state.
    }
  }

  private async refresh(signal?: AbortSignal): Promise<void> {
    const file = authFilePath();
    let parsed: CodexAuthFile;
    try {
      parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as CodexAuthFile;
    } catch {
      throw new Error(
        'Codex sign-in not found on this server. Run "codex login" as the server user.'
      );
    }
    const refreshToken = parsed.tokens?.refresh_token;
    if (!refreshToken) {
      throw new Error(
        'Codex auth file has no refresh token. Run "codex login" as the server user.'
      );
    }

    const response = await providerRequest({
      url: getCodexOAuthTokenUrl(),
      method: 'POST',
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
        client_id: CODEX_OAUTH_CLIENT_ID,
      }).toString(),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      timeoutMs: 30_000,
      signal,
      redirect: 'follow',
    });
    const tokens = response.data as {
      id_token?: string;
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
    };
    if (!tokens.access_token) {
      throw new Error('Codex token refresh returned no access token.');
    }

    const identity = extractCodexTokenIdentity({
      accessToken: tokens.access_token,
      idToken: tokens.id_token ?? parsed.tokens?.id_token,
      fallbackAccountId: parsed.tokens?.account_id,
    });
    this.cachedAccessToken = tokens.access_token;
    this.cachedAccountId = identity.chatgptAccountId ?? undefined;
    this.cachedExpiryMs =
      identity.expiresAtMs ?? Date.now() + (tokens.expires_in ?? 3600) * 1000;
    this.cachedEmail = identity.email;
    this.cachedDisplayName = identity.displayName;
    this.cachedPlanName = identity.planName;

    const updated: CodexAuthFile = {
      ...parsed,
      tokens: {
        ...parsed.tokens,
        id_token: tokens.id_token ?? parsed.tokens?.id_token,
        access_token: tokens.access_token,
        refresh_token: tokens.refresh_token ?? refreshToken,
        ...(this.cachedAccountId ? { account_id: this.cachedAccountId } : {}),
      },
      last_refresh: new Date().toISOString(),
    };
    try {
      fs.writeFileSync(file, JSON.stringify(updated, null, 2), { mode: 0o600 });
    } catch (error) {
      // The in-memory token still works for this process.
      logger.warn('Could not persist refreshed Codex tokens:', error);
    }
    logger.info('Refreshed Codex OAuth access token.');
  }
}

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  throw signal.reason instanceof Error
    ? signal.reason
    : new Error('Codex token refresh was cancelled');
}

function waitForSharedRefresh(
  promise: Promise<void>,
  signal?: AbortSignal
): Promise<void> {
  if (!signal) return promise;
  throwIfAborted(signal);
  return new Promise<void>((resolve, reject) => {
    const cleanup = () => signal.removeEventListener('abort', abort);
    const abort = () => {
      cleanup();
      reject(
        signal.reason instanceof Error
          ? signal.reason
          : new Error('Codex token refresh was cancelled')
      );
    };
    signal.addEventListener('abort', abort, { once: true });
    promise.then(
      () => {
        cleanup();
        resolve();
      },
      error => {
        cleanup();
        reject(error);
      }
    );
  });
}

const codexOAuthService = new CodexOAuthService();
export default codexOAuthService;

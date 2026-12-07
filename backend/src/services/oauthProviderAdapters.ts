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

import type { QuotaWindow } from '../types/index.js';
import {
  isProviderHttpError,
  providerRequest,
} from '../utils/providerFetch.js';
import {
  parseCopilotUsagePayload,
  parseKimiUsagePayload,
  parseProviderRateLimitHeaders,
} from '../utils/quotaHeaders.js';
import { redactSensitiveError } from '../utils/secretRedaction.js';
import { CODEX_OAUTH_PLUGIN_ID, decodeJwtClaims } from './codexOAuthService.js';

export const GITHUB_COPILOT_PLUGIN_ID = 'github-copilot';
export const XAI_OAUTH_PLUGIN_ID = 'xai-oauth';
export const KIMI_OAUTH_PLUGIN_ID = 'kimi-oauth';
export const CLAUDE_OAUTH_PLUGIN_ID = 'claude-oauth';
export const ANTIGRAVITY_OAUTH_PLUGIN_ID = 'antigravity-oauth';
export const DEEPSEEK_OAUTH_PLUGIN_ID = 'deepseek-oauth';
export const GEMINI_OAUTH_PLUGIN_ID = 'gemini-oauth';
export const QODER_OAUTH_PLUGIN_ID = 'qoder-oauth';
export const CODEBUDDY_OAUTH_PLUGIN_ID = 'codebuddy-oauth';
export const WORKBUDDY_ACCOUNT_PLUGIN_ID = 'workbuddy-account';

export const OAUTH_ONLY_PLUGIN_IDS: ReadonlySet<string> = new Set([
  CODEX_OAUTH_PLUGIN_ID,
  GITHUB_COPILOT_PLUGIN_ID,
  XAI_OAUTH_PLUGIN_ID,
  KIMI_OAUTH_PLUGIN_ID,
  CLAUDE_OAUTH_PLUGIN_ID,
  ANTIGRAVITY_OAUTH_PLUGIN_ID,
  DEEPSEEK_OAUTH_PLUGIN_ID,
  GEMINI_OAUTH_PLUGIN_ID,
  QODER_OAUTH_PLUGIN_ID,
  CODEBUDDY_OAUTH_PLUGIN_ID,
  WORKBUDDY_ACCOUNT_PLUGIN_ID,
]);

export const CLI_CHAT_PLUGIN_IDS: ReadonlySet<string> = new Set([
  CLAUDE_OAUTH_PLUGIN_ID,
  ANTIGRAVITY_OAUTH_PLUGIN_ID,
  GEMINI_OAUTH_PLUGIN_ID,
  QODER_OAUTH_PLUGIN_ID,
  CODEBUDDY_OAUTH_PLUGIN_ID,
]);

export const GITHUB_COPILOT_CLIENT_ID = 'Iv1.b507a08c87ecfe98';
export const GITHUB_COPILOT_GHES_CLIENT_ID = 'Ov23li8tweQw6odWQebz';
export const XAI_OAUTH_CLIENT_ID = 'b1a00492-073a-47ea-816f-4c329264a828';
export const XAI_OAUTH_SCOPE =
  'openid profile email offline_access grok-cli:access api:access';
export const KIMI_OAUTH_CLIENT_ID = '17e5f671-d194-4dfb-9706-5516cb48c098';

export const COPILOT_INTEGRATION_HEADERS: Readonly<Record<string, string>> =
  Object.freeze({
    'Editor-Version': 'vscode/1.110.1',
    'Editor-Plugin-Version': 'copilot-chat/0.38.2',
    'Copilot-Integration-Id': 'vscode-chat',
    'User-Agent': 'GitHubCopilotChat/0.38.2',
  });

export const DEFAULT_GITHUB_DOMAIN = 'github.com';

export function normalizeGithubDomain(raw?: string | null): string {
  const s = (raw || '')
    .trim()
    .replace(/^https?:\/\//i, '')
    .split(/[/?#]/)[0]
    ?.trim();
  if (!s || s.includes('@')) return DEFAULT_GITHUB_DOMAIN;
  return s.toLowerCase();
}

export function getGithubClientId(domain: string): string {
  return normalizeGithubDomain(domain) === DEFAULT_GITHUB_DOMAIN
    ? GITHUB_COPILOT_CLIENT_ID
    : GITHUB_COPILOT_GHES_CLIENT_ID;
}

export function getGithubOAuthBase(domain = DEFAULT_GITHUB_DOMAIN): string {
  if (process.env.GITHUB_OAUTH_BASE_URL) {
    return process.env.GITHUB_OAUTH_BASE_URL.replace(/\/+$/, '');
  }
  return `https://${normalizeGithubDomain(domain)}`;
}

export function getGithubApiBase(domain = DEFAULT_GITHUB_DOMAIN): string {
  if (process.env.GITHUB_API_BASE_URL) {
    return process.env.GITHUB_API_BASE_URL.replace(/\/+$/, '');
  }
  const normalized = normalizeGithubDomain(domain);
  return normalized === DEFAULT_GITHUB_DOMAIN
    ? 'https://api.github.com'
    : `https://${normalized}/api/v3`;
}

export function getDefaultCopilotApiBase(domain?: string | null): string {
  if (process.env.COPILOT_API_BASE_URL) {
    return process.env.COPILOT_API_BASE_URL.replace(/\/+$/, '');
  }
  const normalized = normalizeGithubDomain(domain);
  return normalized === DEFAULT_GITHUB_DOMAIN
    ? 'https://api.githubcopilot.com'
    : `https://copilot-api.${normalized}`;
}

export function assertValidOAuthEndpointUrl(
  candidate: string,
  allowLocalHttp: boolean,
  label: string
): string {
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error(`Invalid ${label}: ${candidate}`);
  }
  if (parsed.protocol === 'https:') {
    return candidate.replace(/\/+$/, '');
  }
  if (allowLocalHttp && parsed.protocol === 'http:') {
    return candidate.replace(/\/+$/, '');
  }
  throw new Error(`Refusing insecure ${label}: must use HTTPS`);
}

function validateCopilotEndpointCandidate(
  candidate: string | null | undefined,
  domain: string
): string {
  const fallback = getDefaultCopilotApiBase(domain);
  if (!candidate) return fallback;
  const trimmed = candidate.trim().replace(/\/+$/, '');
  try {
    const allowHttp = Boolean(process.env.COPILOT_API_BASE_URL);
    return assertValidOAuthEndpointUrl(
      trimmed,
      allowHttp,
      'Copilot API endpoint'
    );
  } catch {
    return fallback;
  }
}

export interface CopilotSessionTokenResult {
  token: string;
  expiresAtMs: number;
  apiEndpoint: string;
}

export async function fetchCopilotSessionToken(
  githubToken: string,
  domain = DEFAULT_GITHUB_DOMAIN,
  signal?: AbortSignal
): Promise<CopilotSessionTokenResult> {
  const apiBase = getGithubApiBase(domain);
  const response = await providerRequest<{
    token?: string;
    expires_at?: number;
    endpoints?: { api?: string };
  }>({
    url: `${apiBase}/copilot_internal/v2/token`,
    method: 'GET',
    headers: {
      Accept: 'application/json',
      Authorization: `token ${githubToken}`,
      ...COPILOT_INTEGRATION_HEADERS,
    },
    timeoutMs: 15_000,
    redirect: 'error',
    signal,
  });

  const token = response.data?.token?.trim();
  if (!token) {
    throw new Error('GitHub Copilot token exchange did not return a token');
  }
  const expiresAtSec = Number(response.data?.expires_at);
  const expiresAtMs =
    Number.isFinite(expiresAtSec) && expiresAtSec > 0
      ? expiresAtSec * 1000
      : Date.now() + 25 * 60_000;
  const apiEndpoint = validateCopilotEndpointCandidate(
    response.data?.endpoints?.api,
    domain
  );

  return { token, expiresAtMs, apiEndpoint };
}

export interface OAuthQuotaProbeResult {
  ok: boolean;
  httpStatus?: number;
  planName: string | null;
  windows: QuotaWindow[];
  rateLimited: boolean;
  apiEndpoint?: string | null;
  message: string;
}

export async function fetchCopilotUsageSnapshot(
  githubToken: string,
  domain = DEFAULT_GITHUB_DOMAIN,
  signal?: AbortSignal
): Promise<OAuthQuotaProbeResult> {
  const now = Date.now();
  const apiBase = getGithubApiBase(domain);
  try {
    const response = await providerRequest<unknown>({
      url: `${apiBase}/copilot_internal/user`,
      method: 'GET',
      headers: {
        Accept: 'application/json',
        Authorization: `token ${githubToken}`,
        ...COPILOT_INTEGRATION_HEADERS,
      },
      timeoutMs: 10_000,
      redirect: 'error',
      signal,
    });
    const parsed = parseCopilotUsagePayload(response.data, now);
    const headerWindows = parseProviderRateLimitHeaders(response.headers, {
      now,
      httpStatus: response.status,
    });
    const windows = [...parsed.windows];
    for (const hw of headerWindows) {
      if (!windows.some(w => w.windowId === hw.windowId)) {
        windows.push(hw);
      }
    }
    return {
      ok: true,
      httpStatus: response.status,
      planName: parsed.planName,
      windows,
      rateLimited: false,
      apiEndpoint: parsed.apiEndpoint
        ? validateCopilotEndpointCandidate(parsed.apiEndpoint, domain)
        : null,
      message: windows.length > 0 ? 'Copilot quota verified' : 'Connected',
    };
  } catch (error) {
    if (isProviderHttpError(error)) {
      const status = error.response.status;
      return {
        ok: false,
        httpStatus: status,
        planName: null,
        windows: parseProviderRateLimitHeaders(error.response.headers, {
          now,
          httpStatus: status,
        }),
        rateLimited: status === 429,
        message: redactSensitiveError(
          status === 401 || status === 403
            ? `GitHub authentication rejected (HTTP ${status})`
            : status === 429
              ? 'GitHub Copilot rate limit active (HTTP 429)'
              : `Copilot usage check returned HTTP ${status}`,
          [githubToken]
        ),
      };
    }
    return {
      ok: false,
      planName: null,
      windows: [],
      rateLimited: false,
      message: redactSensitiveError(
        error instanceof Error ? error.message : 'Unable to reach GitHub API',
        [githubToken]
      ),
    };
  }
}

export async function fetchCopilotModels(
  copilotToken: string,
  apiBase: string,
  signal?: AbortSignal
): Promise<string[]> {
  const response = await providerRequest<{
    data?: Array<{ id?: unknown; model_picker_enabled?: unknown }>;
  }>({
    url: `${apiBase.replace(/\/+$/, '')}/models`,
    method: 'GET',
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${copilotToken}`,
      ...COPILOT_INTEGRATION_HEADERS,
    },
    timeoutMs: 10_000,
    redirect: 'error',
    signal,
  });
  const list = Array.isArray(response.data?.data) ? response.data.data : [];
  return Array.from(
    new Set(
      list
        .filter(
          item =>
            item &&
            typeof item.id === 'string' &&
            item.id.trim().length > 0 &&
            item.model_picker_enabled !== false
        )
        .map(item => (item.id as string).trim())
    )
  );
}

// ---------------------------------------------------------------------------
// xAI (Grok OAuth)
// ---------------------------------------------------------------------------

export interface XaiOidcEndpoints {
  deviceAuthorizationEndpoint: string;
  tokenEndpoint: string;
}

const xaiDiscoveryCache = new Map<string, XaiOidcEndpoints>();

export function getXaiDiscoveryUrl(): string {
  return (
    process.env.XAI_OAUTH_DISCOVERY_URL ||
    'https://auth.x.ai/.well-known/openid-configuration'
  );
}

export function getXaiApiBaseUrl(): string {
  return (process.env.XAI_API_BASE_URL || 'https://api.x.ai/v1').replace(
    /\/+$/,
    ''
  );
}

export async function discoverXaiOAuthEndpoints(
  signal?: AbortSignal
): Promise<XaiOidcEndpoints> {
  const discoveryUrl = getXaiDiscoveryUrl();
  const cached = xaiDiscoveryCache.get(discoveryUrl);
  if (cached) return cached;

  const allowHttp = Boolean(process.env.XAI_OAUTH_DISCOVERY_URL);
  const response = await providerRequest<{
    device_authorization_endpoint?: string;
    token_endpoint?: string;
  }>({
    url: discoveryUrl,
    method: 'GET',
    headers: {
      Accept: 'application/json',
      'User-Agent': 'libre-webui-xai-oauth',
    },
    timeoutMs: 15_000,
    redirect: 'error',
    signal,
  });

  const deviceAuthorizationEndpoint = assertValidOAuthEndpointUrl(
    response.data?.device_authorization_endpoint || '',
    allowHttp,
    'xAI device_authorization_endpoint'
  );
  const tokenEndpoint = assertValidOAuthEndpointUrl(
    response.data?.token_endpoint || '',
    allowHttp,
    'xAI token_endpoint'
  );
  const resolved = { deviceAuthorizationEndpoint, tokenEndpoint };
  xaiDiscoveryCache.set(discoveryUrl, resolved);
  return resolved;
}

export function extractXaiTokenIdentity(params: {
  accessToken: string;
  idToken?: string | null;
}): {
  subject: string | null;
  email: string | null;
  displayName: string | null;
  expiresAtMs: number | null;
  stableIdentityKey: string | null;
} {
  const idClaims = params.idToken ? decodeJwtClaims(params.idToken) : null;
  const accessClaims = decodeJwtClaims(params.accessToken);
  const subject =
    (idClaims?.sub && String(idClaims.sub).trim()) ||
    (accessClaims?.sub && String(accessClaims.sub).trim()) ||
    null;
  const email =
    (typeof idClaims?.email === 'string' && idClaims.email.trim()) ||
    (typeof accessClaims?.email === 'string' && accessClaims.email.trim()) ||
    null;
  const displayName =
    (typeof idClaims?.name === 'string' && idClaims.name.trim()) ||
    (typeof accessClaims?.name === 'string' && accessClaims.name.trim()) ||
    null;
  const exp = accessClaims?.exp ?? idClaims?.exp;
  const expiresAtMs =
    typeof exp === 'number' && Number.isFinite(exp) && exp > 0
      ? exp * 1000
      : null;

  const stableIdentityKey = subject
    ? `xai:${subject}`
    : email
      ? `xai:${email.toLowerCase()}`
      : null;

  return { subject, email, displayName, expiresAtMs, stableIdentityKey };
}

export async function refreshXaiOAuthToken(
  refreshToken: string,
  tokenEndpoint?: string | null,
  signal?: AbortSignal
): Promise<{
  accessToken: string;
  refreshToken?: string;
  expiresAtMs?: number;
}> {
  const endpoint = tokenEndpoint
    ? assertValidOAuthEndpointUrl(
        tokenEndpoint,
        Boolean(process.env.XAI_OAUTH_DISCOVERY_URL),
        'xAI token endpoint'
      )
    : (await discoverXaiOAuthEndpoints(signal)).tokenEndpoint;

  const response = await providerRequest<{
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
  }>({
    url: endpoint,
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'User-Agent': 'libre-webui-xai-oauth',
    },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: XAI_OAUTH_CLIENT_ID,
      refresh_token: refreshToken,
    }).toString(),
    timeoutMs: 15_000,
    redirect: 'error',
    signal,
  });

  if (!response.data?.access_token) {
    throw new Error('xAI OAuth refresh did not return an access token');
  }
  return {
    accessToken: response.data.access_token,
    refreshToken: response.data.refresh_token,
    expiresAtMs:
      typeof response.data.expires_in === 'number'
        ? Date.now() + response.data.expires_in * 1000
        : undefined,
  };
}

// ---------------------------------------------------------------------------
// Kimi Code OAuth
// ---------------------------------------------------------------------------

export type KimiRegion = 'mainland-cn' | 'global';

export function resolveKimiEndpoints(
  region?: string | null,
  customOAuthHost?: string | null,
  customApiBaseUrl?: string | null
): { region: KimiRegion; oauthHost: string; apiBaseUrl: string } {
  const normalizedRegion: KimiRegion =
    region === 'global' ? 'global' : 'mainland-cn';
  const defaultOAuthHost =
    normalizedRegion === 'global'
      ? 'https://auth.kimi.ai'
      : 'https://auth.kimi.com';
  const defaultApiBase =
    normalizedRegion === 'global'
      ? 'https://api.kimi.ai/coding/v1'
      : 'https://api.kimi.com/coding/v1';

  const oauthHost = (
    customOAuthHost ||
    process.env.KIMI_OAUTH_HOST ||
    defaultOAuthHost
  ).replace(/\/+$/, '');
  const apiBaseUrl = (
    customApiBaseUrl ||
    process.env.KIMI_API_BASE_URL ||
    defaultApiBase
  ).replace(/\/+$/, '');

  return { region: normalizedRegion, oauthHost, apiBaseUrl };
}

export function buildKimiDeviceHeaders(
  deviceId: string
): Record<string, string> {
  return {
    'User-Agent': 'KimiCLI/1.0 LibreWebUI',
    'X-Msh-Platform': 'kimi_code_cli',
    'X-Msh-Version': '1.0.0',
    'X-Msh-Device-Id': deviceId,
    'X-Msh-Device-Name': 'LibreWebUI',
    'X-Msh-Device-Model': process.platform,
    'X-Msh-Os-Version': process.platform,
  };
}

export function extractKimiIdentity(params: {
  accessToken: string;
  region: KimiRegion;
  deviceId: string;
}): {
  subject: string | null;
  email: string | null;
  displayName: string | null;
  expiresAtMs: number | null;
  stableIdentityKey: string;
} {
  const claims = decodeJwtClaims(params.accessToken) as
    | (Record<string, unknown> & {
        sub?: string;
        email?: string;
        name?: string;
        user_id?: string;
        exp?: number;
      })
    | null;
  const subject =
    (typeof claims?.sub === 'string' && claims.sub.trim()) ||
    (typeof claims?.user_id === 'string' && claims.user_id.trim()) ||
    null;
  const email =
    (typeof claims?.email === 'string' && claims.email.trim()) || null;
  const displayName =
    (typeof claims?.name === 'string' && claims.name.trim()) || null;
  const expiresAtMs =
    typeof claims?.exp === 'number' && Number.isFinite(claims.exp)
      ? claims.exp * 1000
      : null;

  const uniquePart = subject || email?.toLowerCase() || params.deviceId;
  return {
    subject,
    email,
    displayName,
    expiresAtMs,
    stableIdentityKey: `kimi:${params.region}:${uniquePart}`,
  };
}

export async function fetchKimiUsageSnapshot(
  accessToken: string,
  apiBaseUrl: string,
  deviceId: string,
  signal?: AbortSignal
): Promise<OAuthQuotaProbeResult> {
  const now = Date.now();
  try {
    const response = await providerRequest<unknown>({
      url: `${apiBaseUrl.replace(/\/+$/, '')}/usages`,
      method: 'GET',
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${accessToken}`,
        ...buildKimiDeviceHeaders(deviceId),
      },
      timeoutMs: 10_000,
      redirect: 'error',
      signal,
    });
    const parsed = parseKimiUsagePayload(response.data, now);
    const headerWindows = parseProviderRateLimitHeaders(response.headers, {
      now,
      httpStatus: response.status,
    });
    const windows = [...parsed.windows];
    for (const hw of headerWindows) {
      if (!windows.some(w => w.windowId === hw.windowId)) {
        windows.push(hw);
      }
    }
    return {
      ok: true,
      httpStatus: response.status,
      planName: null,
      windows,
      rateLimited: false,
      message: windows.length > 0 ? 'Kimi quota verified' : 'Connected',
    };
  } catch (error) {
    if (isProviderHttpError(error)) {
      const status = error.response.status;
      return {
        ok: false,
        httpStatus: status,
        planName: null,
        windows: parseProviderRateLimitHeaders(error.response.headers, {
          now,
          httpStatus: status,
        }),
        rateLimited: status === 429,
        message: redactSensitiveError(
          status === 401 || status === 403
            ? `Kimi authentication rejected (HTTP ${status})`
            : status === 429
              ? 'Kimi rate limit active (HTTP 429)'
              : `Kimi usage check returned HTTP ${status}`,
          [accessToken]
        ),
      };
    }
    return {
      ok: false,
      planName: null,
      windows: [],
      rateLimited: false,
      message: redactSensitiveError(
        error instanceof Error ? error.message : 'Unable to reach Kimi API',
        [accessToken]
      ),
    };
  }
}

export async function fetchKimiModels(
  accessToken: string,
  apiBaseUrl: string,
  deviceId: string,
  signal?: AbortSignal
): Promise<string[]> {
  const response = await providerRequest<{
    data?: Array<{ id?: unknown }>;
    models?: Array<{ id?: unknown }>;
  }>({
    url: `${apiBaseUrl.replace(/\/+$/, '')}/models`,
    method: 'GET',
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${accessToken}`,
      ...buildKimiDeviceHeaders(deviceId),
    },
    timeoutMs: 10_000,
    redirect: 'error',
    signal,
  });
  const list = Array.isArray(response.data?.data)
    ? response.data.data
    : Array.isArray(response.data?.models)
      ? response.data.models
      : [];
  return Array.from(
    new Set(
      list
        .filter(item => item && typeof item.id === 'string' && item.id.trim())
        .map(item => (item.id as string).trim())
    )
  );
}

export async function refreshKimiOAuthToken(
  refreshToken: string,
  oauthHost: string,
  deviceId: string,
  signal?: AbortSignal
): Promise<{
  accessToken: string;
  refreshToken?: string;
  expiresAtMs?: number;
}> {
  const response = await providerRequest<{
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
  }>({
    url: `${oauthHost.replace(/\/+$/, '')}/api/oauth/token`,
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      ...buildKimiDeviceHeaders(deviceId),
    },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: KIMI_OAUTH_CLIENT_ID,
      refresh_token: refreshToken,
    }).toString(),
    timeoutMs: 15_000,
    redirect: 'error',
    signal,
  });
  if (!response.data?.access_token) {
    throw new Error('Kimi OAuth refresh did not return an access token');
  }
  return {
    accessToken: response.data.access_token,
    refreshToken: response.data.refresh_token,
    expiresAtMs:
      typeof response.data.expires_in === 'number'
        ? Date.now() + response.data.expires_in * 1000
        : undefined,
  };
}

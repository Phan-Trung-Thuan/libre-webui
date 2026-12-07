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

import { randomUUID } from 'node:crypto';
import type {
  CodexOAuthLoginSessionStatus,
  CodexOAuthLoginSessionView,
  ProviderAccountView,
} from '../types/index.js';
import { createLogger } from '../utils/logger.js';
import {
  isProviderHttpError,
  providerRequest,
} from '../utils/providerFetch.js';
import { redactSensitiveError } from '../utils/secretRedaction.js';
import {
  assertValidOAuthEndpointUrl,
  buildKimiDeviceHeaders,
  DEFAULT_GITHUB_DOMAIN,
  discoverXaiOAuthEndpoints,
  extractKimiIdentity,
  extractXaiTokenIdentity,
  fetchCopilotModels,
  fetchCopilotSessionToken,
  fetchCopilotUsageSnapshot,
  fetchKimiModels,
  fetchKimiUsageSnapshot,
  getDefaultCopilotApiBase,
  getGithubApiBase,
  getGithubClientId,
  getGithubOAuthBase,
  getXaiApiBaseUrl,
  GITHUB_COPILOT_PLUGIN_ID,
  KIMI_OAUTH_CLIENT_ID,
  KIMI_OAUTH_PLUGIN_ID,
  normalizeGithubDomain,
  resolveKimiEndpoints,
  XAI_OAUTH_CLIENT_ID,
  XAI_OAUTH_PLUGIN_ID,
  XAI_OAUTH_SCOPE,
  type KimiRegion,
} from './oauthProviderAdapters.js';
import providerAccountService, {
  ProviderAccountError,
} from './providerAccountService.js';

const logger = createLogger('services:device-oauth');

const COMPLETED_SESSION_RETENTION_MS = 15 * 60 * 1000;
const DEVICE_OAUTH_PLUGINS = new Set<string>([
  GITHUB_COPILOT_PLUGIN_ID,
  XAI_OAUTH_PLUGIN_ID,
  KIMI_OAUTH_PLUGIN_ID,
]);

interface PendingDeviceSession {
  sessionId: string;
  userId: string;
  pluginId: string;
  targetAccountId?: string;
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete: string | null;
  intervalMs: number;
  expiresAt: number;
  createdAt: number;
  status: CodexOAuthLoginSessionStatus;
  githubDomain?: string;
  tokenEndpoint?: string;
  kimiRegion?: KimiRegion;
  kimiOAuthHost?: string;
  kimiApiBaseUrl?: string;
  kimiDeviceId?: string;
  timer?: ReturnType<typeof setTimeout>;
  action?: 'created' | 'updated';
  account?: ProviderAccountView;
  error?: string | null;
}

class DeviceOAuthService {
  private readonly sessions = new Map<string, PendingDeviceSession>();

  private cleanupExpiredSessions(now = Date.now()): void {
    for (const [id, session] of this.sessions.entries()) {
      if (session.status === 'pending' && session.expiresAt <= now) {
        session.status = 'expired';
        session.error = 'Device login code expired. Please try again.';
        if (session.timer) {
          clearTimeout(session.timer);
          session.timer = undefined;
        }
      }
      if (
        session.status !== 'pending' &&
        session.createdAt + COMPLETED_SESSION_RETENTION_MS <= now
      ) {
        this.sessions.delete(id);
      }
    }
  }

  private toView(session: PendingDeviceSession): CodexOAuthLoginSessionView {
    return {
      sessionId: session.sessionId,
      pluginId: session.pluginId,
      status: session.status,
      flowType: 'device_code',
      ...(session.status === 'pending'
        ? {
            userCode: session.userCode,
            verificationUri: session.verificationUri,
            verificationUriComplete: session.verificationUriComplete,
            pollIntervalSeconds: Math.max(
              1,
              Math.round(session.intervalMs / 1000)
            ),
            ...(session.kimiRegion ? { region: session.kimiRegion } : {}),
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
    options: {
      pluginId: string;
      targetAccountId?: string;
      region?: string;
      githubDomain?: string;
    }
  ): Promise<CodexOAuthLoginSessionView> {
    const pluginId = options.pluginId.trim();
    if (!DEVICE_OAUTH_PLUGINS.has(pluginId)) {
      throw new ProviderAccountError(
        `Device OAuth is not supported for plugin ${pluginId}`,
        400
      );
    }

    const targetAccountId = options.targetAccountId?.trim() || undefined;
    if (targetAccountId) {
      const existing = await providerAccountService.getAccount(
        targetAccountId,
        userId
      );
      if (!existing || existing.pluginId !== pluginId) {
        throw new ProviderAccountError(
          'Target provider account not found',
          404
        );
      }
    }

    this.cleanupExpiredSessions();

    const sessionId = randomUUID();
    const now = Date.now();

    if (pluginId === GITHUB_COPILOT_PLUGIN_ID) {
      const githubDomain = normalizeGithubDomain(options.githubDomain);
      const oauthBase = getGithubOAuthBase(githubDomain);
      const allowHttp = Boolean(process.env.GITHUB_OAUTH_BASE_URL);
      const response = await providerRequest<{
        device_code?: string;
        user_code?: string;
        verification_uri?: string;
        verification_uri_complete?: string;
        expires_in?: number;
        interval?: number;
      }>({
        url: `${oauthBase}/login/device/code`,
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/x-www-form-urlencoded',
          'User-Agent': 'libre-webui-copilot-oauth',
        },
        body: new URLSearchParams({
          client_id: getGithubClientId(githubDomain),
          scope: 'read:user',
        }).toString(),
        timeoutMs: 15_000,
        redirect: 'error',
      });

      const deviceCode = response.data?.device_code?.trim() || '';
      const userCode = response.data?.user_code?.trim() || '';
      const rawUri = response.data?.verification_uri?.trim() || '';
      if (!deviceCode || !userCode || !rawUri) {
        throw new ProviderAccountError(
          'GitHub did not return device authorization details',
          502
        );
      }
      const verificationUri = assertValidOAuthEndpointUrl(
        rawUri,
        allowHttp,
        'GitHub verification_uri'
      );
      const verificationUriComplete = response.data?.verification_uri_complete
        ? assertValidOAuthEndpointUrl(
            response.data.verification_uri_complete,
            allowHttp,
            'GitHub verification_uri_complete'
          )
        : null;
      const expiresIn = Math.max(30, Number(response.data?.expires_in) || 900);
      const intervalSec = Math.max(1, Number(response.data?.interval) || 5);

      const session: PendingDeviceSession = {
        sessionId,
        userId,
        pluginId,
        ...(targetAccountId ? { targetAccountId } : {}),
        deviceCode,
        userCode,
        verificationUri,
        verificationUriComplete,
        intervalMs: intervalSec * 1000,
        expiresAt: now + expiresIn * 1000,
        createdAt: now,
        status: 'pending',
        githubDomain,
      };
      this.sessions.set(sessionId, session);
      this.schedulePoll(session);
      return this.toView(session);
    }

    if (pluginId === XAI_OAUTH_PLUGIN_ID) {
      const endpoints = await discoverXaiOAuthEndpoints();
      const allowHttp = Boolean(process.env.XAI_OAUTH_DISCOVERY_URL);
      const response = await providerRequest<{
        device_code?: string;
        user_code?: string;
        verification_uri?: string;
        verification_uri_complete?: string;
        expires_in?: number;
        interval?: number;
      }>({
        url: endpoints.deviceAuthorizationEndpoint,
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/x-www-form-urlencoded',
          'User-Agent': 'libre-webui-xai-oauth',
        },
        body: new URLSearchParams({
          client_id: XAI_OAUTH_CLIENT_ID,
          scope: XAI_OAUTH_SCOPE,
        }).toString(),
        timeoutMs: 15_000,
        redirect: 'error',
      });

      const deviceCode = response.data?.device_code?.trim() || '';
      const userCode = response.data?.user_code?.trim() || '';
      const rawUri =
        response.data?.verification_uri?.trim() ||
        response.data?.verification_uri_complete?.trim() ||
        '';
      if (!deviceCode || !userCode || !rawUri) {
        throw new ProviderAccountError(
          'xAI did not return device authorization details',
          502
        );
      }
      const verificationUri = assertValidOAuthEndpointUrl(
        rawUri,
        allowHttp,
        'xAI verification_uri'
      );
      const verificationUriComplete = response.data?.verification_uri_complete
        ? assertValidOAuthEndpointUrl(
            response.data.verification_uri_complete,
            allowHttp,
            'xAI verification_uri_complete'
          )
        : null;
      const expiresIn = Math.max(30, Number(response.data?.expires_in) || 600);
      const intervalSec = Math.max(1, Number(response.data?.interval) || 5);

      const session: PendingDeviceSession = {
        sessionId,
        userId,
        pluginId,
        ...(targetAccountId ? { targetAccountId } : {}),
        deviceCode,
        userCode,
        verificationUri,
        verificationUriComplete,
        intervalMs: intervalSec * 1000,
        expiresAt: now + expiresIn * 1000,
        createdAt: now,
        status: 'pending',
        tokenEndpoint: endpoints.tokenEndpoint,
      };
      this.sessions.set(sessionId, session);
      this.schedulePoll(session);
      return this.toView(session);
    }

    // Kimi Code OAuth
    const kimiEndpoints = resolveKimiEndpoints(options.region);
    const kimiDeviceId = randomUUID().replace(/-/g, '');
    const allowHttp = Boolean(process.env.KIMI_OAUTH_HOST);
    const response = await providerRequest<{
      device_code?: string;
      user_code?: string;
      verification_uri?: string;
      verification_uri_complete?: string;
      expires_in?: number;
      interval?: number;
    }>({
      url: `${kimiEndpoints.oauthHost}/api/oauth/device_authorization`,
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded',
        ...buildKimiDeviceHeaders(kimiDeviceId),
      },
      body: new URLSearchParams({
        client_id: KIMI_OAUTH_CLIENT_ID,
      }).toString(),
      timeoutMs: 15_000,
      redirect: 'error',
    });

    const deviceCode = response.data?.device_code?.trim() || '';
    const userCode = response.data?.user_code?.trim() || '';
    const rawUri =
      response.data?.verification_uri_complete?.trim() ||
      response.data?.verification_uri?.trim() ||
      '';
    if (!deviceCode || !userCode || !rawUri) {
      throw new ProviderAccountError(
        'Kimi did not return device authorization details',
        502
      );
    }
    const verificationUri = assertValidOAuthEndpointUrl(
      response.data?.verification_uri?.trim() || rawUri,
      allowHttp,
      'Kimi verification_uri'
    );
    const verificationUriComplete = response.data?.verification_uri_complete
      ? assertValidOAuthEndpointUrl(
          response.data.verification_uri_complete,
          allowHttp,
          'Kimi verification_uri_complete'
        )
      : null;
    const expiresIn = Math.max(30, Number(response.data?.expires_in) || 600);
    const intervalSec = Math.max(1, Number(response.data?.interval) || 5);

    const session: PendingDeviceSession = {
      sessionId,
      userId,
      pluginId,
      ...(targetAccountId ? { targetAccountId } : {}),
      deviceCode,
      userCode,
      verificationUri,
      verificationUriComplete,
      intervalMs: intervalSec * 1000,
      expiresAt: now + expiresIn * 1000,
      createdAt: now,
      status: 'pending',
      kimiRegion: kimiEndpoints.region,
      kimiOAuthHost: kimiEndpoints.oauthHost,
      kimiApiBaseUrl: kimiEndpoints.apiBaseUrl,
      kimiDeviceId,
    };
    this.sessions.set(sessionId, session);
    this.schedulePoll(session);
    return this.toView(session);
  }

  private schedulePoll(session: PendingDeviceSession): void {
    if (session.status !== 'pending') return;
    if (session.timer) clearTimeout(session.timer);
    const delayMs = Math.min(
      session.intervalMs,
      Math.max(100, session.expiresAt - Date.now())
    );
    session.timer = setTimeout(() => {
      void this.pollOnce(session.sessionId);
    }, delayMs);
    session.timer.unref();
  }

  private async pollOnce(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session || session.status !== 'pending') return;

    if (Date.now() >= session.expiresAt) {
      session.status = 'expired';
      session.error = 'Device login code expired. Please try again.';
      session.timer = undefined;
      return;
    }

    try {
      const tokenPayload = await this.requestDeviceToken(session);
      if (tokenPayload.outcome === 'pending') {
        if (tokenPayload.slowDown) {
          session.intervalMs = Math.min(60_000, session.intervalMs + 5_000);
        }
        this.schedulePoll(session);
        return;
      }
      if (tokenPayload.outcome === 'denied') {
        session.status = 'cancelled';
        session.error = 'Authorization was denied by the user.';
        session.timer = undefined;
        return;
      }
      if (tokenPayload.outcome === 'expired') {
        session.status = 'expired';
        session.error = 'Device login code expired. Please try again.';
        session.timer = undefined;
        return;
      }

      await this.completeLoginSession(session, tokenPayload);
    } catch (error) {
      if (session.status !== 'pending') return;
      const message = redactSensitiveError(
        error instanceof Error ? error.message : 'Device OAuth login failed',
        [session.deviceCode]
      );
      logger.error(
        'Device OAuth login failed for %s:',
        session.pluginId,
        message
      );
      session.status = 'failed';
      session.error = message;
      session.timer = undefined;
    }
  }

  private async requestDeviceToken(session: PendingDeviceSession): Promise<
    | { outcome: 'pending'; slowDown?: boolean }
    | { outcome: 'denied' }
    | { outcome: 'expired' }
    | {
        outcome: 'token';
        accessToken: string;
        refreshToken?: string;
        idToken?: string;
        expiresIn?: number;
      }
  > {
    let url = '';
    let headers: Record<string, string> = {
      Accept: 'application/json',
      'Content-Type': 'application/x-www-form-urlencoded',
    };
    let formParams: URLSearchParams;

    if (session.pluginId === GITHUB_COPILOT_PLUGIN_ID) {
      const domain = session.githubDomain || DEFAULT_GITHUB_DOMAIN;
      url = `${getGithubOAuthBase(domain)}/login/oauth/access_token`;
      headers['User-Agent'] = 'libre-webui-copilot-oauth';
      formParams = new URLSearchParams({
        client_id: getGithubClientId(domain),
        device_code: session.deviceCode,
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      });
    } else if (session.pluginId === XAI_OAUTH_PLUGIN_ID) {
      url = session.tokenEndpoint!;
      headers['User-Agent'] = 'libre-webui-xai-oauth';
      formParams = new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        device_code: session.deviceCode,
        client_id: XAI_OAUTH_CLIENT_ID,
      });
    } else {
      url = `${session.kimiOAuthHost}/api/oauth/token`;
      headers = {
        ...headers,
        ...buildKimiDeviceHeaders(session.kimiDeviceId!),
      };
      formParams = new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        device_code: session.deviceCode,
        client_id: KIMI_OAUTH_CLIENT_ID,
      });
    }

    try {
      const response = await providerRequest<{
        access_token?: string;
        refresh_token?: string;
        id_token?: string;
        expires_in?: number;
        error?: string;
        error_description?: string;
      }>({
        url,
        method: 'POST',
        headers,
        body: formParams.toString(),
        timeoutMs: 15_000,
        redirect: 'error',
      });

      const data = response.data;
      if (data?.error) {
        return this.interpretDeviceTokenError(
          data.error,
          data.error_description
        );
      }
      if (!data?.access_token) {
        throw new Error(
          'OAuth token endpoint returned neither token nor error'
        );
      }
      return {
        outcome: 'token',
        accessToken: data.access_token,
        refreshToken: data.refresh_token,
        idToken: data.id_token,
        expiresIn:
          typeof data.expires_in === 'number' ? data.expires_in : undefined,
      };
    } catch (error) {
      if (isProviderHttpError(error)) {
        const data = error.response.data as
          { error?: string; error_description?: string } | undefined;
        if (data?.error) {
          return this.interpretDeviceTokenError(
            data.error,
            data.error_description
          );
        }
      }
      throw error;
    }
  }

  private interpretDeviceTokenError(
    errorCode: string,
    description?: string
  ):
    | { outcome: 'pending'; slowDown?: boolean }
    | { outcome: 'denied' }
    | { outcome: 'expired' } {
    if (errorCode === 'authorization_pending') {
      return { outcome: 'pending' };
    }
    if (errorCode === 'slow_down') {
      return { outcome: 'pending', slowDown: true };
    }
    if (errorCode === 'access_denied') {
      return { outcome: 'denied' };
    }
    if (errorCode === 'expired_token') {
      return { outcome: 'expired' };
    }
    throw new Error(description || errorCode);
  }

  private async completeLoginSession(
    session: PendingDeviceSession,
    tokenResult: {
      accessToken: string;
      refreshToken?: string;
      idToken?: string;
      expiresIn?: number;
    }
  ): Promise<void> {
    if (session.pluginId === GITHUB_COPILOT_PLUGIN_ID) {
      const domain = session.githubDomain || DEFAULT_GITHUB_DOMAIN;
      const githubToken = tokenResult.accessToken;
      const githubApiBase = getGithubApiBase(domain);

      const userResp = await providerRequest<{
        id?: number;
        login?: string;
        email?: string | null;
        name?: string | null;
      }>({
        url: `${githubApiBase}/user`,
        method: 'GET',
        headers: {
          Accept: 'application/json',
          Authorization: `token ${githubToken}`,
          'User-Agent': 'libre-webui-copilot-oauth',
        },
        timeoutMs: 15_000,
        redirect: 'error',
      });

      const ghId = userResp.data?.id ? String(userResp.data.id) : null;
      const ghLogin = userResp.data?.login?.trim() || null;
      const stableKey =
        ghId && domain === DEFAULT_GITHUB_DOMAIN
          ? `github:${ghId}`
          : ghId
            ? `github:${domain}:${ghId}`
            : ghLogin
              ? `github:${domain}:${ghLogin.toLowerCase()}`
              : null;

      const [copilotSession, usage] = await Promise.all([
        fetchCopilotSessionToken(githubToken, domain),
        fetchCopilotUsageSnapshot(githubToken, domain).catch(() => null),
      ]);
      const copilotApi =
        copilotSession.apiEndpoint ||
        usage?.apiEndpoint ||
        getDefaultCopilotApiBase(domain);
      const discoveredModels = await fetchCopilotModels(
        copilotSession.token,
        copilotApi
      ).catch(() => []);

      const result = await providerAccountService.upsertOAuthAccount(
        session.userId,
        {
          pluginId: GITHUB_COPILOT_PLUGIN_ID,
          ...(session.targetAccountId
            ? { targetAccountId: session.targetAccountId }
            : {}),
          authType: 'device_login',
          displayName: ghLogin || userResp.data?.name || 'GitHub Copilot',
          accessToken: copilotSession.token,
          refreshToken: githubToken,
          expiresAtMs: copilotSession.expiresAtMs,
          identity: {
            stableIdentityKey: stableKey,
            externalAccountId: ghId,
            email: userResp.data?.email ?? null,
            subject: ghLogin,
            displayName: ghLogin || userResp.data?.name || null,
            planName: usage?.planName ?? null,
          },
          metadata: {
            githubDomain: domain,
            copilotApiEndpoint: copilotApi,
          },
          planName: usage?.planName ?? null,
          observedWindows: usage?.windows ?? [],
          initialModels: discoveredModels,
          rateLimited: usage?.rateLimited ?? false,
          successMessage: 'Signed in via GitHub Copilot',
        }
      );

      session.status = 'completed';
      session.action = result.action;
      session.account = result.account;
      session.error = null;
      session.timer = undefined;
      return;
    }

    if (session.pluginId === XAI_OAUTH_PLUGIN_ID) {
      const identity = extractXaiTokenIdentity({
        accessToken: tokenResult.accessToken,
        idToken: tokenResult.idToken,
      });
      const expiresAtMs =
        identity.expiresAtMs ??
        (tokenResult.expiresIn
          ? Date.now() + tokenResult.expiresIn * 1000
          : Date.now() + 3600_000);

      let discoveredModels: string[] = [];
      try {
        const modelsResp = await providerRequest<{
          data?: Array<{ id?: unknown }>;
        }>({
          url: `${getXaiApiBaseUrl()}/models`,
          method: 'GET',
          headers: {
            Accept: 'application/json',
            Authorization: `Bearer ${tokenResult.accessToken}`,
            'User-Agent': 'libre-webui-xai-oauth',
          },
          timeoutMs: 10_000,
          redirect: 'error',
        });
        discoveredModels = Array.isArray(modelsResp.data?.data)
          ? modelsResp.data.data
              .map(m => (m && typeof m.id === 'string' ? m.id.trim() : ''))
              .filter(Boolean)
          : [];
      } catch {
        discoveredModels = [];
      }

      const result = await providerAccountService.upsertOAuthAccount(
        session.userId,
        {
          pluginId: XAI_OAUTH_PLUGIN_ID,
          ...(session.targetAccountId
            ? { targetAccountId: session.targetAccountId }
            : {}),
          authType: 'device_login',
          displayName: identity.email || identity.displayName || 'xAI Grok',
          accessToken: tokenResult.accessToken,
          ...(tokenResult.refreshToken
            ? { refreshToken: tokenResult.refreshToken }
            : {}),
          expiresAtMs,
          tokenUrl: session.tokenEndpoint,
          clientId: XAI_OAUTH_CLIENT_ID,
          identity: {
            stableIdentityKey: identity.stableIdentityKey,
            email: identity.email,
            subject: identity.subject,
            displayName: identity.displayName,
          },
          metadata: {
            oauthTokenEndpoint: session.tokenEndpoint,
          },
          initialModels: discoveredModels,
          successMessage: 'Signed in via xAI OAuth',
        }
      );

      session.status = 'completed';
      session.action = result.action;
      session.account = result.account;
      session.error = null;
      session.timer = undefined;
      return;
    }

    // Kimi Code OAuth
    const region = session.kimiRegion || 'mainland-cn';
    const oauthHost = session.kimiOAuthHost!;
    const apiBaseUrl = session.kimiApiBaseUrl!;
    const deviceId = session.kimiDeviceId!;
    const identity = extractKimiIdentity({
      accessToken: tokenResult.accessToken,
      region,
      deviceId,
    });
    const expiresAtMs =
      identity.expiresAtMs ??
      (tokenResult.expiresIn
        ? Date.now() + tokenResult.expiresIn * 1000
        : Date.now() + 3600_000);

    const [usage, discoveredModels] = await Promise.all([
      fetchKimiUsageSnapshot(
        tokenResult.accessToken,
        apiBaseUrl,
        deviceId
      ).catch(() => null),
      fetchKimiModels(tokenResult.accessToken, apiBaseUrl, deviceId).catch(
        () => []
      ),
    ]);

    const result = await providerAccountService.upsertOAuthAccount(
      session.userId,
      {
        pluginId: KIMI_OAUTH_PLUGIN_ID,
        ...(session.targetAccountId
          ? { targetAccountId: session.targetAccountId }
          : {}),
        authType: 'device_login',
        displayName:
          identity.email ||
          identity.displayName ||
          `Kimi (${region === 'global' ? 'Global' : 'CN'})`,
        accessToken: tokenResult.accessToken,
        ...(tokenResult.refreshToken
          ? { refreshToken: tokenResult.refreshToken }
          : {}),
        expiresAtMs,
        tokenUrl: `${oauthHost}/api/oauth/token`,
        clientId: KIMI_OAUTH_CLIENT_ID,
        identity: {
          stableIdentityKey: identity.stableIdentityKey,
          email: identity.email,
          subject: identity.subject,
          displayName: identity.displayName,
        },
        metadata: {
          oauthRegion: region,
          oauthHost,
          apiBaseUrl,
          deviceId,
        },
        observedWindows: usage?.windows ?? [],
        initialModels: discoveredModels,
        rateLimited: usage?.rateLimited ?? false,
        successMessage: 'Signed in via Kimi Code OAuth',
      }
    );

    session.status = 'completed';
    session.action = result.action;
    session.account = result.account;
    session.error = null;
    session.timer = undefined;
  }

  hasSession(sessionId: string): boolean {
    return this.sessions.has(sessionId);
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
      session.error = 'Sign-in cancelled before authorization completed.';
      if (session.timer) {
        clearTimeout(session.timer);
        session.timer = undefined;
      }
    }
    return this.toView(session);
  }

  shutdown(): void {
    for (const session of this.sessions.values()) {
      if (session.timer) {
        clearTimeout(session.timer);
        session.timer = undefined;
      }
      if (session.status === 'pending') {
        session.status = 'cancelled';
      }
    }
    this.sessions.clear();
  }
}

export const deviceOAuthService = new DeviceOAuthService();
export default deviceOAuthService;

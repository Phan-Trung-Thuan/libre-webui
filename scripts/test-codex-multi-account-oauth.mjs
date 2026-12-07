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

/*
 * Codex/ChatGPT interactive PKCE OAuth multi-account flow, stable identity
 * deduplication, manual default switching, Follow Codex CLI pinning, quota
 * windows without cross-account fallback (including streaming 429 & SSE errors),
 * and revocation isolation.
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import express from 'express';
import { initializeSQLitePlatformStorageFixture } from './lib/platform-storage-fixture.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

const tempRoot = mkdtempSync(path.join(tmpdir(), 'libre-codex-multi-'));
const dataDir = path.join(tempRoot, 'data');
const pluginsDir = path.join(tempRoot, 'plugins');
const codexHome = path.join(tempRoot, 'codex-home');
mkdirSync(dataDir, { recursive: true });
mkdirSync(pluginsDir, { recursive: true });
mkdirSync(codexHome, { recursive: true });

const previousEnv = {
  DATA_DIR: process.env.DATA_DIR,
  PLUGINS_DIR: process.env.PLUGINS_DIR,
  CODEX_HOME: process.env.CODEX_HOME,
  JWT_SECRET: process.env.JWT_SECRET,
  ENCRYPTION_KEY: process.env.ENCRYPTION_KEY,
  CODEX_OAUTH_MODELS_ENABLED: process.env.CODEX_OAUTH_MODELS_ENABLED,
  CODEX_OAUTH_AUTHORIZE_URL: process.env.CODEX_OAUTH_AUTHORIZE_URL,
  CODEX_OAUTH_TOKEN_URL: process.env.CODEX_OAUTH_TOKEN_URL,
  CODEX_OAUTH_USAGE_URL: process.env.CODEX_OAUTH_USAGE_URL,
  CODEX_OAUTH_CALLBACK_HOST: process.env.CODEX_OAUTH_CALLBACK_HOST,
  CODEX_OAUTH_CALLBACK_PORT: process.env.CODEX_OAUTH_CALLBACK_PORT,
  CODEX_OAUTH_SESSION_TTL_MS: process.env.CODEX_OAUTH_SESSION_TTL_MS,
};

const jwt = (claims, expiresInSeconds = 3600) =>
  [
    Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString(
      'base64url'
    ),
    Buffer.from(
      JSON.stringify({
        exp: Math.floor(Date.now() / 1000) + expiresInSeconds,
        ...claims,
      })
    ).toString('base64url'),
    'sig',
  ].join('.');

// Mock OAuth + WHAM usage server.
const pendingCodes = new Map();
const tokenUsageResponses = new Map();
const oauthTokenCalls = [];
const mockOAuthServer = http.createServer((req, res) => {
  const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
  if (req.method === 'POST' && reqUrl.pathname === '/oauth/token') {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', chunk => {
      body += chunk;
    });
    req.on('end', () => {
      const form = Object.fromEntries(new URLSearchParams(body));
      oauthTokenCalls.push(form);
      if (form.grant_type === 'authorization_code') {
        const issued = pendingCodes.get(form.code);
        if (!issued) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'invalid_grant' }));
          return;
        }
        const expectedChallenge = createHash('sha256')
          .update(form.code_verifier || '')
          .digest('base64url');
        if (expectedChallenge !== issued.codeChallenge) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'invalid_pkce_verifier' }));
          return;
        }
        pendingCodes.delete(form.code);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(issued.tokens));
        return;
      }
      if (form.grant_type === 'refresh_token') {
        const refreshedAccess = jwt({
          sub: 'sub-refreshed',
          email: 'refreshed@example.com',
          chatgpt_account_id: 'acct-refreshed',
          chatgpt_plan_type: 'plus',
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            access_token: refreshedAccess,
            refresh_token: `${form.refresh_token}-rotated`,
            expires_in: 3600,
          })
        );
        return;
      }
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'unsupported_grant_type' }));
    });
    return;
  }

  if (req.method === 'GET' && reqUrl.pathname === '/backend-api/wham/usage') {
    const auth = req.headers.authorization || '';
    const bearer = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    const mock = tokenUsageResponses.get(bearer);
    if (!mock) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    res.writeHead(mock.status ?? 200, {
      'Content-Type': 'application/json',
      ...(mock.headers ?? {}),
    });
    res.end(JSON.stringify(mock.body));
    return;
  }

  res.writeHead(404).end();
});

await new Promise(resolve => mockOAuthServer.listen(0, '127.0.0.1', resolve));
const mockPort = mockOAuthServer.address().port;

process.env.DATA_DIR = dataDir;
process.env.PLUGINS_DIR = pluginsDir;
process.env.CODEX_HOME = codexHome;
process.env.JWT_SECRET = 'codex-multi-account-test-secret-long-enough';
process.env.ENCRYPTION_KEY ||= 'b'.repeat(64);
process.env.CODEX_OAUTH_MODELS_ENABLED = 'true';
process.env.CODEX_OAUTH_AUTHORIZE_URL = `http://127.0.0.1:${mockPort}/oauth/authorize`;
process.env.CODEX_OAUTH_TOKEN_URL = `http://127.0.0.1:${mockPort}/oauth/token`;
process.env.CODEX_OAUTH_USAGE_URL = `http://127.0.0.1:${mockPort}/backend-api/wham/usage`;
process.env.CODEX_OAUTH_CALLBACK_HOST = '127.0.0.1';
process.env.CODEX_OAUTH_CALLBACK_PORT = '0';

const dist = relativePath =>
  pathToFileURL(path.join(repoRoot, 'backend', 'dist', relativePath)).href;

const { closeDatabase, getDatabase } = await import(dist('db.js'));
const closePlatformFixture = await initializeSQLitePlatformStorageFixture(
  path.join(repoRoot, 'backend', 'dist')
);

const [
  { default: codexInteractiveOAuthService },
  { default: providerAccountService },
  { default: pluginService },
  { default: chatService },
  { authService },
  { default: providerAccountsRoutes },
  { default: chatRoutes },
  { default: openaiCompatRoutes },
] = await Promise.all([
  import(dist('services/codexInteractiveOAuthService.js')),
  import(dist('services/providerAccountService.js')),
  import(dist('services/pluginService.js')),
  import(dist('services/chatService.js')),
  import(dist('services/authService.js')),
  import(dist('routes/providerAccounts.js')),
  import(dist('routes/chat.js')),
  import(dist('routes/openaiCompat.js')),
]);

const ADMIN_ID = 'codex-oauth-admin';
const REGULAR_USER_ID = 'codex-oauth-regular';
const now = Date.now();
for (const [id, role] of [
  [ADMIN_ID, 'admin'],
  [REGULAR_USER_ID, 'user'],
]) {
  getDatabase()
    .prepare(
      `INSERT INTO users (
         id, username, email, password_hash, role, avatar, created_at, updated_at
       ) VALUES (?, ?, NULL, 'unused', ?, NULL, ?, ?)
       ON CONFLICT(id) DO UPDATE SET role = excluded.role, updated_at = excluded.updated_at`
    )
    .run(id, id, role, now, now);
}

const mintSessionToken = async (userId, role) =>
  authService.issueSession(
    {
      id: userId,
      username: userId,
      role,
      status: 'active',
      email: null,
      avatar: null,
      createdAt: now,
      updatedAt: now,
    },
    { kind: 'test' }
  );

// Express app hosting provider-accounts, chat, and OpenAI-compat routes.
const app = express();
app.use(express.json());
app.use('/api/provider-accounts', providerAccountsRoutes);
app.use('/api/chat', chatRoutes);
app.use('/v1', openaiCompatRoutes);
const apiServer = http.createServer(app);
await new Promise(resolve => apiServer.listen(0, '127.0.0.1', resolve));
const apiBase = `http://127.0.0.1:${apiServer.address().port}`;

// Intercept outbound https://chatgpt.com/backend-api/codex/responses calls.
const originalFetch = globalThis.fetch;
const upstreamCodexCalls = [];
let nextUpstreamMode = 'ok';
let onFirstStreamedCodexChunk = null;

globalThis.fetch = async (input, init = {}) => {
  const urlStr = typeof input === 'string' ? input : input.url;
  if (urlStr === 'https://chatgpt.com/backend-api/codex/responses') {
    const hdrs = new Headers(init.headers);
    const authorization = hdrs.get('authorization') || '';
    const chatgptAccountId = hdrs.get('chatgpt-account-id') || '';
    const rawBody = typeof init.body === 'string' ? init.body : '';
    const parsedBody = rawBody ? JSON.parse(rawBody) : {};
    upstreamCodexCalls.push({
      authorization,
      chatgptAccountId,
      model: parsedBody.model,
    });

    if (onFirstStreamedCodexChunk) {
      const hook = onFirstStreamedCodexChunk;
      onFirstStreamedCodexChunk = null;
      hook();
    }

    if (nextUpstreamMode === 'midstream_quota_error') {
      const encoder = new TextEncoder();
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'Partial ' })}\n\n`
            )
          );
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({
                type: 'error',
                error: {
                  code: 'usage_limit_reached',
                  message: 'The usage limit has been reached (rate_limit)',
                },
              })}\n\n`
            )
          );
          controller.close();
        },
      });
      return new Response(body, {
        status: 200,
        headers: { 'x-codex-primary-used-percent': '100' },
      });
    }

    const encoder = new TextEncoder();
    const replyText = `Reply from ${chatgptAccountId}`;
    const sseBody = new ReadableStream({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: replyText })}\n\n`
          )
        );
        controller.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({
              type: 'response.completed',
              response: {
                id: 'resp-codex-test',
                status: 'completed',
                output_text: replyText,
                output: [
                  {
                    id: 'msg-codex-test',
                    type: 'message',
                    role: 'assistant',
                    content: [{ type: 'output_text', text: replyText }],
                  },
                ],
                usage: { input_tokens: 12, output_tokens: 4, total_tokens: 16 },
              },
            })}\n\n`
          )
        );
        controller.close();
      },
    });
    return new Response(sseBody, {
      status: 200,
      headers: {
        'x-codex-primary-used-percent': '25',
        'x-codex-primary-window-minutes': '300',
        'x-codex-primary-reset-after-seconds': '7200',
        'x-codex-secondary-used-percent': '13',
        'x-codex-secondary-window-minutes': '10080',
        'x-codex-secondary-reset-after-seconds': '518400',
      },
    });
  }
  return originalFetch(input, init);
};

async function runCompleteOAuthLogin(userToken, accountSpec, targetAccountId) {
  const startRes = await originalFetch(
    `${apiBase}/api/provider-accounts/oauth/codex/start`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${userToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(targetAccountId ? { targetAccountId } : {}),
    }
  );
  assert.equal(startRes.status, 201);
  const startJson = await startRes.json();
  assert.equal(startJson.success, true);
  assert.ok(startJson.data.authorizeUrl);
  assert.equal(JSON.stringify(startJson).includes('code_verifier'), false);

  const authUrl = new URL(startJson.data.authorizeUrl);
  const state = authUrl.searchParams.get('state');
  const redirectUri = authUrl.searchParams.get('redirect_uri');
  const codeChallenge = authUrl.searchParams.get('code_challenge');
  assert.ok(state && redirectUri && codeChallenge);
  assert.equal(authUrl.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(
    authUrl.searchParams.get('client_id'),
    'app_EMoamEEZ73f0CkXaXp7hrann'
  );

  const code = `code-${Math.random().toString(36).slice(2)}`;
  const accessToken = jwt({
    sub: accountSpec.sub,
    email: accountSpec.email,
    chatgpt_account_id: accountSpec.accountId,
    chatgpt_plan_type: accountSpec.planType,
  });
  const idToken = jwt({
    sub: accountSpec.sub,
    email: accountSpec.email,
    name: accountSpec.email,
  });
  tokenUsageResponses.set(accessToken, {
    status: 200,
    body: {
      plan_type: accountSpec.planType,
      rate_limit: {
        allowed: true,
        limit_reached: false,
        primary_window: {
          used_percent: accountSpec.primaryUsedPercent ?? 10,
          limit_window_seconds: 18000,
          reset_after_seconds: 14400,
        },
        secondary_window: {
          used_percent: accountSpec.secondaryUsedPercent ?? 20,
          limit_window_seconds: 604800,
          reset_after_seconds: 432000,
        },
      },
    },
  });
  pendingCodes.set(code, {
    codeChallenge,
    tokens: {
      access_token: accessToken,
      refresh_token: accountSpec.refreshToken,
      id_token: idToken,
      expires_in: 3600,
    },
  });

  const callbackRes = await originalFetch(
    `${redirectUri}?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`
  );
  assert.equal(callbackRes.status, 200);
  const callbackHtml = await callbackRes.text();
  assert.ok(callbackHtml.includes('ChatGPT account connected'));
  assert.equal(callbackHtml.includes(accessToken), false);
  assert.equal(callbackHtml.includes(accountSpec.refreshToken), false);

  const pollRes = await originalFetch(
    `${apiBase}/api/provider-accounts/oauth/sessions/${encodeURIComponent(startJson.data.sessionId)}`,
    { headers: { Authorization: `Bearer ${userToken}` } }
  );
  assert.equal(pollRes.status, 200);
  const pollJson = await pollRes.json();
  assert.equal(pollJson.data.status, 'completed');
  assert.ok(pollJson.data.account);
  assert.equal(JSON.stringify(pollJson).includes(accessToken), false);
  assert.equal(
    JSON.stringify(pollJson).includes(accountSpec.refreshToken),
    false
  );
  return { session: pollJson.data, accessToken };
}

after(async () => {
  globalThis.fetch = originalFetch;
  codexInteractiveOAuthService.shutdown();
  await new Promise(resolve => apiServer.close(resolve));
  await new Promise(resolve => mockOAuthServer.close(resolve));
  await closePlatformFixture();
  closeDatabase();
  for (const [key, value] of Object.entries(previousEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    rmSync(tempRoot, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup on Windows file locks.
  }
});

test('capabilities distinguish Codex ChatGPT OAuth from OpenAI API key', async () => {
  const token = await mintSessionToken(REGULAR_USER_ID, 'user');
  const codexCapsRes = await originalFetch(
    `${apiBase}/api/provider-accounts/capabilities?pluginId=codex-oauth`,
    { headers: { Authorization: `Bearer ${token}` } }
  );
  assert.equal(codexCapsRes.status, 200);
  const codexCaps = (await codexCapsRes.json()).data;
  assert.equal(codexCaps.interactiveOAuth.supported, true);
  assert.equal(codexCaps.interactiveOAuth.provider, 'codex-chatgpt');
  assert.equal(codexCaps.defaultBillingKind, 'cli_subscription');
  assert.equal(codexCaps.codexCliSession.permitted, false);

  const openaiCapsRes = await originalFetch(
    `${apiBase}/api/provider-accounts/capabilities?pluginId=openai`,
    { headers: { Authorization: `Bearer ${token}` } }
  );
  assert.equal(openaiCapsRes.status, 200);
  const openaiCaps = (await openaiCapsRes.json()).data;
  assert.equal(openaiCaps.interactiveOAuth.supported, false);
  assert.deepEqual(openaiCaps.supportedAuthTypes, ['api_key']);
  assert.equal(openaiCaps.defaultBillingKind, 'api_usage');
});

test('multi-account ChatGPT OAuth flow: add two accounts, manual default switch, per-account execution, relogin dedup, cancel/expiry, 429 fail-closed & stream errors, revoke isolation', async () => {
  const userToken = await mintSessionToken(REGULAR_USER_ID, 'user');
  await pluginService.activatePlugin('codex-oauth', REGULAR_USER_ID);

  // 1. Add Account A and Account B via full PKCE OAuth flow.
  const firstLogin = await runCompleteOAuthLogin(userToken, {
    sub: 'sub-alice-001',
    email: 'alice@example.com',
    accountId: 'acct-alice-001',
    planType: 'plus',
    refreshToken: 'refresh-alice-1',
    primaryUsedPercent: 12,
    secondaryUsedPercent: 8,
  });
  const accA = firstLogin.session.account;
  assert.equal(firstLogin.session.action, 'created');
  assert.equal(accA.isDefault, true);
  assert.equal(accA.planName, 'Plus');
  assert.equal(accA.metadata.providerEmail, 'alice@example.com');
  assert.equal(accA.metadata.externalAccountId, 'acct-alice-001');

  const secondLogin = await runCompleteOAuthLogin(userToken, {
    sub: 'sub-bob-002',
    email: 'bob@example.com',
    accountId: 'acct-bob-002',
    planType: 'pro',
    refreshToken: 'refresh-bob-1',
    primaryUsedPercent: 25,
    secondaryUsedPercent: 40,
  });
  const accB = secondLogin.session.account;
  assert.equal(secondLogin.session.action, 'created');
  // Adding Account B must NOT change current default from Account A.
  assert.equal(accB.isDefault, false);

  const listRes = await originalFetch(
    `${apiBase}/api/provider-accounts?pluginId=codex-oauth`,
    { headers: { Authorization: `Bearer ${userToken}` } }
  );
  const listed = (await listRes.json()).data;
  assert.equal(listed.length, 2);
  assert.equal(listed.find(a => a.id === accA.id)?.isDefault, true);

  const catalogRes = await originalFetch(
    `${apiBase}/api/provider-accounts/catalog?pluginId=codex-oauth`,
    { headers: { Authorization: `Bearer ${userToken}` } }
  );
  const catalogData = (await catalogRes.json()).data;
  assert.equal(catalogData[0].accounts.length, 2);
  const poolA = catalogData[0].accounts.find(n => n.account.id === accA.id)
    .quotaPools[0];
  assert.equal(poolA.windows.length, 2);
  assert.equal(poolA.windows[0].label, '5h rolling');
  assert.equal(poolA.windows[0].remaining, 88);
  assert.ok(poolA.windows[0].resetAt > Date.now());
  assert.equal(poolA.windows[1].label, '7d rolling');
  assert.equal(poolA.windows[1].remaining, 92);

  // A complete one-window usage response supersedes an old secondary window.
  const staleAt = Date.now() - 20 * 60_000;
  getDatabase().prepare('UPDATE provider_accounts SET last_checked_at = ? WHERE id = ?').run(staleAt, accA.id);
  getDatabase().prepare('UPDATE provider_quota_pools SET windows_json = ? WHERE id = ?').run(
    JSON.stringify(poolA.windows.map(window =>
      window.windowId === 'codex-secondary' ? { ...window, updatedAt: staleAt } : window
    )),
    poolA.id
  );
  tokenUsageResponses.set(firstLogin.accessToken, {
    status: 200,
    body: {
      plan_type: 'plus',
      rate_limit: {
        allowed: true,
        limit_reached: false,
        primary_window: { used_percent: 12, limit_window_seconds: 18000, reset_after_seconds: 14400 },
        secondary_window: null,
      },
    },
  });
  const setup = await originalFetch(`${apiBase}/api/chat/setup-assistant`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'libre:auto',
      providerType: 'ollama',
      messages: [
        { role: 'system', content: 'Setup assistant' },
        { role: 'user', content: 'Switch to light mode' },
      ],
    }),
  });
  assert.equal(setup.status, 200, await setup.clone().text());
  assert.equal(upstreamCodexCalls.at(-1).chatgptAccountId, 'acct-alice-001');
  const refreshed = await originalFetch(
    `${apiBase}/api/provider-accounts/catalog?pluginId=codex-oauth`,
    { headers: { Authorization: `Bearer ${userToken}` } }
  );
  const refreshedAccounts = (await refreshed.json()).data[0].accounts;
  const refreshedPool = refreshedAccounts.find(node => node.account.id === accA.id).quotaPools[0];
  assert.ok(refreshedPool.windows.some(window => window.windowId === 'codex-primary'));
  assert.ok(refreshedPool.windows.every(window => window.updatedAt > staleAt));

  // 2. Run 1 executes against default Account A, switch manually to B, Run 2 executes against B.
  const session = await chatService.createSession(
    'gpt-6.1-sol',
    'Codex Multi-Account Run',
    REGULAR_USER_ID,
    undefined,
    { providerType: 'plugin', providerId: 'codex-oauth' }
  );

  upstreamCodexCalls.length = 0;
  const run1Res = await originalFetch(
    `${apiBase}/api/chat/sessions/${session.id}/generate`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${userToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ message: 'Ping account A' }),
    }
  );
  assert.equal(run1Res.status, 200);
  const run1Json = await run1Res.json();
  assert.equal(run1Json.data.content, 'Reply from acct-alice-001');
  assert.equal(upstreamCodexCalls.at(-1).authorization, `Bearer ${firstLogin.accessToken}`);
  assert.equal(upstreamCodexCalls.at(-1).chatgptAccountId, 'acct-alice-001');

  const switchRes = await originalFetch(
    `${apiBase}/api/provider-accounts/${accB.id}/default`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${userToken}` },
    }
  );
  assert.equal(switchRes.status, 200);
  assert.equal((await switchRes.json()).data.isDefault, true);

  const run2Res = await originalFetch(
    `${apiBase}/api/chat/sessions/${session.id}/generate`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${userToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ message: 'Ping account B' }),
    }
  );
  assert.equal(run2Res.status, 200);
  const run2Json = await run2Res.json();
  assert.equal(run2Json.data.content, 'Reply from acct-bob-002');
  assert.equal(upstreamCodexCalls.at(-1).authorization, `Bearer ${secondLogin.accessToken}`);
  assert.equal(upstreamCodexCalls.at(-1).chatgptAccountId, 'acct-bob-002');

  const usageRows = getDatabase()
    .prepare(
      'SELECT account_id FROM plugin_usage_events WHERE user_id = ? AND account_id IS NOT NULL ORDER BY created_at ASC'
    )
    .all(REGULAR_USER_ID);
  assert.deepEqual(
    usageRows.slice(-2).map(r => r.account_id),
    [accA.id, accB.id]
  );

  // 3. Re-login Account A with same stable identity updates existing record without duplicating or changing default B.
  const reloginA = await runCompleteOAuthLogin(
    userToken,
    {
      sub: 'sub-alice-001',
      email: 'alice@example.com',
      accountId: 'acct-alice-001',
      planType: 'team',
      refreshToken: 'refresh-alice-2',
    },
    accA.id
  );
  assert.equal(reloginA.session.action, 'updated');
  assert.equal(reloginA.session.account.id, accA.id);
  assert.equal(reloginA.session.account.planName, 'Team');

  const afterReloginList = (
    await (
      await originalFetch(
        `${apiBase}/api/provider-accounts?pluginId=codex-oauth`,
        { headers: { Authorization: `Bearer ${userToken}` } }
      )
    ).json()
  ).data;
  assert.equal(afterReloginList.length, 2);
  assert.equal(afterReloginList.find(a => a.id === accB.id)?.isDefault, true);
  assert.equal(afterReloginList.find(a => a.id === accA.id)?.isDefault, false);

  // 4. Cancelled login (via API cancel and via OAuth error callback) & expired login must not touch accounts or default.
  const cancelStart = (
    await (
      await originalFetch(`${apiBase}/api/provider-accounts/oauth/codex/start`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
        body: '{}',
      })
    ).json()
  ).data;
  const cancelRes = await originalFetch(
    `${apiBase}/api/provider-accounts/oauth/sessions/${encodeURIComponent(cancelStart.sessionId)}/cancel`,
    { method: 'POST', headers: { Authorization: `Bearer ${userToken}` } }
  );
  assert.equal((await cancelRes.json()).data.status, 'cancelled');

  const deniedStart = (
    await (
      await originalFetch(`${apiBase}/api/provider-accounts/oauth/codex/start`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
        body: '{}',
      })
    ).json()
  ).data;
  const deniedAuth = new URL(deniedStart.authorizeUrl);
  const deniedCb = await originalFetch(
    `${deniedAuth.searchParams.get('redirect_uri')}?error=access_denied&state=${encodeURIComponent(deniedAuth.searchParams.get('state'))}`
  );
  assert.equal(deniedCb.status, 200);
  const deniedStatus = (
    await (
      await originalFetch(
        `${apiBase}/api/provider-accounts/oauth/sessions/${encodeURIComponent(deniedStart.sessionId)}`,
        { headers: { Authorization: `Bearer ${userToken}` } }
      )
    ).json()
  ).data;
  assert.equal(deniedStatus.status, 'cancelled');

  process.env.CODEX_OAUTH_SESSION_TTL_MS = '1';
  const expiredStart = (
    await (
      await originalFetch(`${apiBase}/api/provider-accounts/oauth/codex/start`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
        body: '{}',
      })
    ).json()
  ).data;
  delete process.env.CODEX_OAUTH_SESSION_TTL_MS;
  await new Promise(resolve => setTimeout(resolve, 15));
  const expiredPoll = (
    await (
      await originalFetch(
        `${apiBase}/api/provider-accounts/oauth/sessions/${encodeURIComponent(expiredStart.sessionId)}`,
        { headers: { Authorization: `Bearer ${userToken}` } }
      )
    ).json()
  ).data;
  assert.equal(expiredPoll.status, 'expired');

  // Still exact 2 accounts, Account B still default.
  const listAfterCancel = (
    await (
      await originalFetch(
        `${apiBase}/api/provider-accounts?pluginId=codex-oauth`,
        { headers: { Authorization: `Bearer ${userToken}` } }
      )
    ).json()
  ).data;
  assert.equal(listAfterCancel.length, 2);
  assert.equal(listAfterCancel.find(a => a.id === accB.id)?.isDefault, true);

  // 5. Mid-stream quota SSE error returns proper rate_limit_error event on /v1/chat/completions stream.
  nextUpstreamMode = 'midstream_quota_error';
  const midStreamRes = await originalFetch(`${apiBase}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${userToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: 'gpt-6.1-sol',
      stream: true,
      messages: [{ role: 'user', content: 'Trigger midstream quota' }],
    }),
  });
  assert.equal(midStreamRes.status, 200);
  const midStreamText = await midStreamRes.text();
  assert.match(midStreamText, /"Partial "/);
  assert.match(midStreamText, /"type":"rate_limit_error"/);
  nextUpstreamMode = 'ok';

  // 6. Exhaust Account B quota -> pre-stream 429 JSON on Chat, Chat Stream, and /v1/chat/completions (stream:true), ZERO upstream calls & no fallback to A!
  await originalFetch(`${apiBase}/api/provider-accounts/${accB.id}/quotas`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      poolKey: 'default',
      displayName: 'Bob quota',
      scopeKind: 'account',
      unit: 'compute_units',
      sourceKind: 'measured',
      windows: [
        {
          windowId: 'codex-primary',
          label: '5h rolling',
          windowType: 'rolling',
          unit: 'compute_units',
          limit: 100,
          used: 100,
          remaining: 0,
          resetAt: Date.now() + 3_600_000,
          source: 'measured',
        },
      ],
    }),
  });

  const callsBeforeExhausted = upstreamCodexCalls.length;
  const chat429Res = await originalFetch(
    `${apiBase}/api/chat/sessions/${session.id}/generate`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'Blocked on exhausted quota' }),
    }
  );
  assert.equal(chat429Res.status, 429);

  const chatStream429Res = await originalFetch(
    `${apiBase}/api/chat/sessions/${session.id}/generate/stream`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'Blocked stream on exhausted quota' }),
    }
  );
  assert.equal(chatStream429Res.status, 429);
  assert.match(
    chatStream429Res.headers.get('content-type') || '',
    /application\/json/
  );

  const compatStream429Res = await originalFetch(
    `${apiBase}/v1/chat/completions`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'gpt-6.1-sol',
        stream: true,
        messages: [{ role: 'user', content: 'Blocked compat stream' }],
      }),
    }
  );
  assert.equal(compatStream429Res.status, 429);
  assert.match(
    compatStream429Res.headers.get('content-type') || '',
    /application\/json/
  );
  const compat429Body = await compatStream429Res.json();
  assert.equal(compat429Body.error.type, 'rate_limit_error');
  assert.equal(upstreamCodexCalls.length, callsBeforeExhausted);

  // Default stays on Account B (no automatic bypass to Account A).
  assert.equal((await providerAccountService.getAccount(accB.id, REGULAR_USER_ID))?.isDefault, true);

  // 7. Revoke Account B -> B wiped, switching default manually to Account A continues running unaffected.
  const revokeBRes = await originalFetch(
    `${apiBase}/api/provider-accounts/${accB.id}/revoke`,
    { method: 'POST', headers: { Authorization: `Bearer ${userToken}` } }
  );
  assert.equal((await revokeBRes.json()).data.status, 'revoked');

  await originalFetch(`${apiBase}/api/provider-accounts/${accA.id}/default`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${userToken}` },
  });
  const afterRevokeRunRes = await originalFetch(
    `${apiBase}/api/chat/sessions/${session.id}/generate`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'Account A works after B revoked' }),
    }
  );
  assert.equal(afterRevokeRunRes.status, 200);
  const afterRevokeJson = await afterRevokeRunRes.json();
  assert.equal(afterRevokeJson.data.content, 'Reply from acct-alice-001');
  assert.equal(upstreamCodexCalls.at(-1).authorization, `Bearer ${reloginA.accessToken}`);
  assert.equal(upstreamCodexCalls.at(-1).chatgptAccountId, 'acct-alice-001');
});

test('Follow Codex CLI mode exposes non-sensitive CLI account metadata to admin only and pins run snapshot at start', async () => {
  const adminToken = await mintSessionToken(ADMIN_ID, 'admin');
  const regularToken = await mintSessionToken(REGULAR_USER_ID, 'user');
  const cliFile = path.join(codexHome, 'auth.json');

  const cliAccess1 = jwt({
    sub: 'sub-cli-1',
    email: 'cli-one@example.com',
    chatgpt_account_id: 'acct-cli-one',
    chatgpt_plan_type: 'plus',
  });
  const cliAccess2 = jwt({
    sub: 'sub-cli-2',
    email: 'cli-two@example.com',
    chatgpt_account_id: 'acct-cli-two',
    chatgpt_plan_type: 'pro',
  });

  writeFileSync(
    cliFile,
    JSON.stringify({
      tokens: {
        access_token: cliAccess1,
        refresh_token: 'cli-refresh-1',
        id_token: jwt({ sub: 'sub-cli-1', email: 'cli-one@example.com' }),
        account_id: 'acct-cli-one',
      },
    })
  );

  // Admin sees CLI session metadata (without secrets); regular user gets permitted=false and 403 on follow route.
  const capsAdmin = (
    await (
      await originalFetch(
        `${apiBase}/api/provider-accounts/capabilities?pluginId=codex-oauth`,
        { headers: { Authorization: `Bearer ${adminToken}` } }
      )
    ).json()
  ).data;
  assert.equal(capsAdmin.codexCliSession.permitted, true);
  assert.equal(capsAdmin.codexCliSession.available, true);
  assert.equal(capsAdmin.codexCliSession.activeAccount.email, 'cli-one@example.com');
  assert.equal(capsAdmin.codexCliSession.activeAccount.planName, 'Plus');
  assert.equal(JSON.stringify(capsAdmin).includes(cliAccess1), false);
  assert.equal(JSON.stringify(capsAdmin).includes('cli-refresh-1'), false);

  const regularForbiddenRes = await originalFetch(
    `${apiBase}/api/provider-accounts/codex-cli-follow`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${regularToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ setAsDefault: true }),
    }
  );
  assert.equal(regularForbiddenRes.status, 403);

  const followRes = await originalFetch(
    `${apiBase}/api/provider-accounts/codex-cli-follow`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ setAsDefault: true }),
    }
  );
  assert.equal(followRes.status, 200);
  const followAcc = (await followRes.json()).data;
  assert.equal(followAcc.authType, 'local_cli');

  await pluginService.activatePlugin('codex-oauth', ADMIN_ID);
  const session = await chatService.createSession(
    'gpt-6.1-sol',
    'Follow CLI Pinning',
    ADMIN_ID,
    undefined,
    { providerType: 'plugin', providerId: 'codex-oauth' }
  );

  // Overwrite CLI auth.json as soon as run 1 starts upstream: run 1 stays pinned to cli-one; run 2 picks up cli-two.
  upstreamCodexCalls.length = 0;
  onFirstStreamedCodexChunk = () => {
    writeFileSync(
      cliFile,
      JSON.stringify({
        tokens: {
          access_token: cliAccess2,
          refresh_token: 'cli-refresh-2',
          id_token: jwt({ sub: 'sub-cli-2', email: 'cli-two@example.com' }),
          account_id: 'acct-cli-two',
        },
      })
    );
  };

  const cliRun1Res = await originalFetch(
    `${apiBase}/api/chat/sessions/${session.id}/generate`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'CLI Run 1' }),
    }
  );
  assert.equal(cliRun1Res.status, 200, await cliRun1Res.clone().text());
  assert.equal(upstreamCodexCalls.at(-1).authorization, `Bearer ${cliAccess1}`);
  assert.equal(upstreamCodexCalls.at(-1).chatgptAccountId, 'acct-cli-one');

  const cliRun2Res = await originalFetch(
    `${apiBase}/api/chat/sessions/${session.id}/generate`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'CLI Run 2' }),
    }
  );
  assert.equal(cliRun2Res.status, 200, await cliRun2Res.clone().text());
  assert.equal(upstreamCodexCalls.at(-1).authorization, `Bearer ${cliAccess2}`);
  assert.equal(upstreamCodexCalls.at(-1).chatgptAccountId, 'acct-cli-two');
});

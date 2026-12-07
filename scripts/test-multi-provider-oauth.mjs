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
 * Multi-provider Device Flow OAuth & Quota Tests for GitHub Copilot, xAI Grok
 * OAuth, Kimi Code OAuth (CN & Global), plus 10-minute automatic model/quota
 * background sync.
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import express from 'express';
import { initializeSQLitePlatformStorageFixture } from './lib/platform-storage-fixture.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

const tempRoot = mkdtempSync(path.join(tmpdir(), 'libre-multi-oauth-'));
const dataDir = path.join(tempRoot, 'data');
const pluginsDir = path.join(tempRoot, 'plugins');
mkdirSync(dataDir, { recursive: true });
mkdirSync(pluginsDir, { recursive: true });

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

// ---------------------------------------------------------------------------
// Mock HTTP server simulating GitHub Copilot, xAI OAuth, and Kimi Code OAuth
// ---------------------------------------------------------------------------
let currentGithubUser = 'alice';
let nextXaiUser = 'xai-1';
let nextKimiUser = 'kimi-1';
let copilotPollAttempts = 0;
let copilotTokenMintCount = 0;
let copilotRateLimitForToken = null;
const recordedChatCalls = [];

const mockServer = http.createServer((req, res) => {
  const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
  let rawBody = '';
  req.setEncoding('utf8');
  req.on('data', chunk => {
    rawBody += chunk;
  });
  req.on('end', () => {
    const json = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };

    // ----- GitHub Copilot OAuth & API -----
    if (req.method === 'POST' && reqUrl.pathname === '/login/device/code') {
      copilotPollAttempts = 0;
      return json(200, {
        device_code: `gh-dev-${currentGithubUser}`,
        user_code: 'GHCP-1234',
        verification_uri: `http://127.0.0.1:${mockPort}/login/device`,
        verification_uri_complete: `http://127.0.0.1:${mockPort}/login/device?user_code=GHCP-1234`,
        expires_in: 600,
        interval: 1,
      });
    }

    if (
      req.method === 'POST' &&
      reqUrl.pathname === '/login/oauth/access_token'
    ) {
      copilotPollAttempts += 1;
      if (copilotPollAttempts === 1) {
        return json(200, { error: 'authorization_pending' });
      }
      return json(200, {
        access_token: `ghu_${currentGithubUser}_oauth_token`,
        token_type: 'bearer',
        scope: 'read:user',
      });
    }

    if (req.method === 'GET' && reqUrl.pathname === '/user') {
      const auth = req.headers.authorization || '';
      const who = auth.includes('bob') ? 'bob' : 'alice';
      return json(200, {
        id: who === 'bob' ? 2002 : 1001,
        login: `${who}-gh`,
        email: `${who}@example.test`,
        name: `${who} Developer`,
      });
    }

    if (
      req.method === 'GET' &&
      reqUrl.pathname === '/copilot_internal/v2/token'
    ) {
      const auth = req.headers.authorization || '';
      const who = auth.includes('bob') ? 'bob' : 'alice';
      copilotTokenMintCount += 1;
      assert.equal(req.headers['copilot-integration-id'], 'vscode-chat');
      return json(200, {
        token: `copilot_sess_${who}_${copilotTokenMintCount}`,
        expires_at: Math.floor(Date.now() / 1000) + 1800,
        endpoints: { api: `http://127.0.0.1:${mockPort}/copilot-api` },
      });
    }

    if (req.method === 'GET' && reqUrl.pathname === '/copilot_internal/user') {
      const auth = req.headers.authorization || '';
      const remainingPct = auth.includes('bob') ? 22.5 : 88.5;
      return json(200, {
        copilot_plan: 'individual',
        access_type_sku: 'max_monthly_subscriber_quota',
        quota_reset_date_utc: '2030-02-01T00:00:00Z',
        quota_snapshots: {
          premium_interactions: {
            entitlement: 300,
            remaining: Math.round((300 * remainingPct) / 100),
            percent_remaining: remainingPct,
            unlimited: false,
            has_quota: true,
          },
          chat: {
            entitlement: 0,
            remaining: 0,
            percent_remaining: 100,
            unlimited: true,
            has_quota: true,
          },
        },
        endpoints: { api: `http://127.0.0.1:${mockPort}/copilot-api` },
      });
    }

    if (req.method === 'GET' && reqUrl.pathname === '/copilot-api/models') {
      return json(200, {
        data: [
          { id: 'gpt-4.1', model_picker_enabled: true },
          { id: 'claude-sonnet-4', model_picker_enabled: true },
          { id: 'hidden-model', model_picker_enabled: false },
        ],
      });
    }

    if (
      req.method === 'POST' &&
      reqUrl.pathname === '/copilot-api/chat/completions'
    ) {
      const auth = req.headers.authorization || '';
      const parsed = rawBody ? JSON.parse(rawBody) : {};
      recordedChatCalls.push({
        provider: 'github-copilot',
        authorization: auth,
        editorVersion: req.headers['editor-version'],
        integrationId: req.headers['copilot-integration-id'],
        model: parsed.model,
      });
      if (copilotRateLimitForToken && auth === `Bearer ${copilotRateLimitForToken}`) {
        return json(429, { error: { message: 'Copilot quota exhausted' } });
      }
      return json(200, {
        id: 'copilot-chat-1',
        choices: [
          { message: { role: 'assistant', content: `copilot ok (${auth})` } },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      });
    }

    // ----- xAI OAuth & API -----
    if (
      req.method === 'GET' &&
      reqUrl.pathname === '/xai/.well-known/openid-configuration'
    ) {
      return json(200, {
        issuer: `http://127.0.0.1:${mockPort}/xai`,
        device_authorization_endpoint: `http://127.0.0.1:${mockPort}/xai/oauth/device/code`,
        token_endpoint: `http://127.0.0.1:${mockPort}/xai/oauth/token`,
      });
    }

    if (
      req.method === 'POST' &&
      reqUrl.pathname === '/xai/oauth/device/code'
    ) {
      return json(200, {
        device_code: `xai-dev-${nextXaiUser}`,
        user_code: 'XAI-9988',
        verification_uri: `http://127.0.0.1:${mockPort}/xai/verify`,
        expires_in: 600,
        interval: 1,
      });
    }

    if (req.method === 'POST' && reqUrl.pathname === '/xai/oauth/token') {
      const form = Object.fromEntries(new URLSearchParams(rawBody));
      if (form.grant_type === 'refresh_token') {
        const sub = form.refresh_token.includes('xai-2')
          ? 'sub-xai-2'
          : 'sub-xai-1';
        return json(200, {
          access_token: jwt({ sub, email: `${sub}@xai.test` }),
          refresh_token: `${form.refresh_token}-rotated`,
          expires_in: 3600,
        });
      }
      const id = form.device_code.includes('xai-2') ? 'xai-2' : 'xai-1';
      return json(200, {
        access_token: jwt({ sub: `sub-${id}`, email: `${id}@xai.test` }),
        id_token: jwt({
          sub: `sub-${id}`,
          email: `${id}@xai.test`,
          name: `Grok ${id}`,
        }),
        refresh_token: `xai-refresh-${id}`,
        expires_in: 3600,
      });
    }

    if (req.method === 'GET' && reqUrl.pathname === '/xai/v1/models') {
      return json(200, { data: [{ id: 'grok-4' }, { id: 'grok-3' }] });
    }

    if (
      req.method === 'POST' &&
      reqUrl.pathname === '/xai/v1/chat/completions'
    ) {
      const auth = req.headers.authorization || '';
      const parsed = rawBody ? JSON.parse(rawBody) : {};
      recordedChatCalls.push({
        provider: 'xai-oauth',
        authorization: auth,
        model: parsed.model,
      });
      return json(200, {
        id: 'xai-chat-1',
        choices: [{ message: { role: 'assistant', content: 'xai ok' } }],
        usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 },
      });
    }

    // ----- Kimi Code OAuth & API -----
    if (
      req.method === 'POST' &&
      reqUrl.pathname === '/kimi/api/oauth/device_authorization'
    ) {
      assert.equal(req.headers['x-msh-platform'], 'kimi_code_cli');
      assert.ok(req.headers['x-msh-device-id']);
      return json(200, {
        device_code: `kimi-dev-${nextKimiUser}`,
        user_code: 'KIMI-5678',
        verification_uri_complete: `http://127.0.0.1:${mockPort}/kimi/verify?user_code=KIMI-5678`,
        expires_in: 600,
        interval: 1,
      });
    }

    if (req.method === 'POST' && reqUrl.pathname === '/kimi/api/oauth/token') {
      const form = Object.fromEntries(new URLSearchParams(rawBody));
      if (form.grant_type === 'refresh_token') {
        return json(200, {
          access_token: jwt({ sub: 'sub-kimi-1', email: 'kimi-1@kimi.test' }),
          refresh_token: `${form.refresh_token}-rotated`,
          expires_in: 900,
        });
      }
      const id = form.device_code.includes('kimi-2') ? 'kimi-2' : 'kimi-1';
      return json(200, {
        access_token: jwt({
          sub: `sub-${id}`,
          email: `${id}@kimi.test`,
          name: `Kimi ${id}`,
        }),
        refresh_token: `kimi-refresh-${id}`,
        expires_in: 3600,
      });
    }

    if (req.method === 'GET' && reqUrl.pathname === '/kimi/v1/usages') {
      assert.equal(req.headers['x-msh-platform'], 'kimi_code_cli');
      return json(200, {
        usage: {
          limit: '100',
          remaining: '42',
          resetTime: '2030-01-01T00:00:00Z',
        },
      });
    }

    if (req.method === 'GET' && reqUrl.pathname === '/kimi/v1/models') {
      return json(200, { data: [{ id: 'k3' }, { id: 'kimi-for-coding' }] });
    }

    if (
      req.method === 'POST' &&
      reqUrl.pathname === '/kimi/v1/chat/completions'
    ) {
      const auth = req.headers.authorization || '';
      const parsed = rawBody ? JSON.parse(rawBody) : {};
      recordedChatCalls.push({
        provider: 'kimi-oauth',
        authorization: auth,
        mshPlatform: req.headers['x-msh-platform'],
        deviceId: req.headers['x-msh-device-id'],
        model: parsed.model,
      });
      return json(200, {
        id: 'kimi-chat-1',
        choices: [{ message: { role: 'assistant', content: 'kimi ok' } }],
        usage: { prompt_tokens: 9, completion_tokens: 4, total_tokens: 13 },
      });
    }

    res.writeHead(404).end();
  });
});

await new Promise(resolve => mockServer.listen(0, '127.0.0.1', resolve));
const mockPort = mockServer.address().port;

process.env.DATA_DIR = dataDir;
process.env.PLUGINS_DIR = pluginsDir;
process.env.JWT_SECRET = 'multi-provider-oauth-test-secret-long-enough';
process.env.ENCRYPTION_KEY ||= 'c'.repeat(64);
process.env.GITHUB_OAUTH_BASE_URL = `http://127.0.0.1:${mockPort}`;
process.env.GITHUB_API_BASE_URL = `http://127.0.0.1:${mockPort}`;
process.env.COPILOT_API_BASE_URL = `http://127.0.0.1:${mockPort}/copilot-api`;
process.env.XAI_OAUTH_DISCOVERY_URL = `http://127.0.0.1:${mockPort}/xai/.well-known/openid-configuration`;
process.env.XAI_API_BASE_URL = `http://127.0.0.1:${mockPort}/xai/v1`;
process.env.KIMI_OAUTH_HOST = `http://127.0.0.1:${mockPort}/kimi`;
process.env.KIMI_API_BASE_URL = `http://127.0.0.1:${mockPort}/kimi/v1`;

const dist = relativePath =>
  pathToFileURL(path.join(repoRoot, 'backend', 'dist', relativePath)).href;

const { closeDatabase, getDatabase } = await import(dist('db.js'));
const closePlatformFixture = await initializeSQLitePlatformStorageFixture(
  path.join(repoRoot, 'backend', 'dist')
);

const [
  { default: deviceOAuthService },
  { default: codexInteractiveOAuthService },
  { default: providerAccountAutoSyncService },
  { default: providerAccountService },
  { default: pluginService },
  { authService },
  { default: providerAccountsRoutes },
] = await Promise.all([
  import(dist('services/deviceOAuthService.js')),
  import(dist('services/codexInteractiveOAuthService.js')),
  import(dist('services/providerAccountAutoSyncService.js')),
  import(dist('services/providerAccountService.js')),
  import(dist('services/pluginService.js')),
  import(dist('services/authService.js')),
  import(dist('routes/providerAccounts.js')),
]);

const TEST_USER = 'multi-oauth-user';
const now = Date.now();
getDatabase()
  .prepare(
    `INSERT INTO users (
       id, username, email, password_hash, role, avatar, created_at, updated_at
     ) VALUES (?, ?, NULL, 'unused', 'user', NULL, ?, ?)
     ON CONFLICT(id) DO UPDATE SET role = excluded.role, updated_at = excluded.updated_at`
  )
  .run(TEST_USER, TEST_USER, now, now);

const token = await authService.issueSession(
  {
    id: TEST_USER,
    username: TEST_USER,
    role: 'user',
    status: 'active',
    email: null,
    avatar: null,
    createdAt: now,
    updatedAt: now,
  },
  { kind: 'test' }
);

const app = express();
app.use(express.json());
app.use('/api/provider-accounts', providerAccountsRoutes);
const apiServer = http.createServer(app);
await new Promise(resolve => apiServer.listen(0, '127.0.0.1', resolve));
const apiBase = `http://127.0.0.1:${apiServer.address().port}`;

const authJson = async (url, options = {}) => {
  const response = await fetch(url, {
    ...options,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
  });
  return { status: response.status, data: await response.json() };
};

const completeDeviceLogin = async (pluginId, body = {}) => {
  const started = await authJson(
    `${apiBase}/api/provider-accounts/oauth/${pluginId}/start`,
    { method: 'POST', body: JSON.stringify(body) }
  );
  assert.equal(started.status, 201, JSON.stringify(started.data));
  const session = started.data.data;
  assert.equal(session.flowType, 'device_code');
  assert.ok(session.userCode);

  for (let i = 0; i < 30; i += 1) {
    await new Promise(resolve => setTimeout(resolve, 150));
    const poll = await authJson(
      `${apiBase}/api/provider-accounts/oauth/sessions/${encodeURIComponent(session.sessionId)}`
    );
    if (poll.data.data.status !== 'pending') {
      return poll.data.data;
    }
  }
  assert.fail(`Timed out waiting for device OAuth completion for ${pluginId}`);
};

after(async () => {
  providerAccountAutoSyncService.stop();
  deviceOAuthService.shutdown();
  codexInteractiveOAuthService.shutdown();
  await new Promise(resolve => apiServer.close(resolve));
  await new Promise(resolve => mockServer.close(resolve));
  await closePlatformFixture();
  closeDatabase();
  try {
    rmSync(tempRoot, { recursive: true, force: true });
  } catch {
    // Best-effort temp cleanup.
  }
});

test('capabilities expose PKCE/Device OAuth flows cleanly vs API-key-only plugins', async () => {
  for (const pluginId of ['github-copilot', 'xai-oauth', 'kimi-oauth']) {
    const res = await authJson(
      `${apiBase}/api/provider-accounts/capabilities?pluginId=${pluginId}`
    );
    assert.equal(res.status, 200);
    assert.equal(res.data.data.oauthFlowType, 'device_code');
    assert.equal(res.data.data.interactiveOAuth.supported, true);
    if (pluginId === 'kimi-oauth') {
      assert.deepEqual(res.data.data.oauthRegions, ['mainland-cn', 'global']);
    }
  }

  for (const pluginId of ['openai', 'anthropic']) {
    const res = await authJson(
      `${apiBase}/api/provider-accounts/capabilities?pluginId=${pluginId}`
    );
    assert.equal(res.status, 200);
    assert.equal(res.data.data.oauthFlowType, 'none');
    assert.equal(res.data.data.interactiveOAuth.supported, false);
  }
});

test('GitHub Copilot: multi-account Device Flow, dedup, manual switch, token refresh, execution, and 429 isolation', async () => {
  currentGithubUser = 'alice';
  const aliceDone = await completeDeviceLogin('github-copilot');
  assert.equal(aliceDone.status, 'completed');
  assert.equal(aliceDone.action, 'created');
  assert.equal(aliceDone.account.isDefault, true);
  assert.equal(aliceDone.account.planName, 'Pro+');

  // Re-login same GitHub user updates existing row instead of duplicating.
  const aliceRelogin = await completeDeviceLogin('github-copilot');
  assert.equal(aliceRelogin.status, 'completed');
  assert.equal(aliceRelogin.action, 'updated');

  // Second GitHub user preserves alice as default.
  currentGithubUser = 'bob';
  const bobDone = await completeDeviceLogin('github-copilot');
  assert.equal(bobDone.status, 'completed');
  assert.equal(bobDone.action, 'created');
  assert.equal(bobDone.account.isDefault, false);

  const list = await providerAccountService.listAccounts(TEST_USER, {
    pluginId: 'github-copilot',
  });
  assert.equal(list.length, 2);
  assert.equal(list.find(a => a.id === aliceDone.account.id).isDefault, true);

  // Run chat with Alice (default).
  const aliceResp = await pluginService.executePluginRequest(
    'gpt-4.1',
    [{ role: 'user', content: 'hi' }],
    {},
    TEST_USER,
    'github-copilot'
  );
  assert.match(aliceResp.choices[0].message.content, /copilot_sess_alice/);
  assert.equal(recordedChatCalls[0].editorVersion, 'vscode/1.110.1');
  assert.equal(recordedChatCalls[0].integrationId, 'vscode-chat');

  // Manual switch to Bob and verify execution + usage attribution.
  await authJson(
    `${apiBase}/api/provider-accounts/${bobDone.account.id}/default`,
    { method: 'POST' }
  );
  const bobResp = await pluginService.executePluginRequest(
    'claude-sonnet-4',
    [{ role: 'user', content: 'hi' }],
    {},
    TEST_USER,
    'github-copilot'
  );
  assert.match(bobResp.choices[0].message.content, /copilot_sess_bob/);

  // Simulate expired short-lived Copilot token -> automatically re-minted from GitHub OAuth token.
  getDatabase()
    .prepare('UPDATE provider_accounts SET token_expires_at = ? WHERE id = ?')
    .run(Date.now() - 5000, bobDone.account.id);
  const refreshedResp = await pluginService.executePluginRequest(
    'gpt-4.1',
    [{ role: 'user', content: 'refresh test' }],
    {},
    TEST_USER,
    'github-copilot'
  );
  assert.match(refreshedResp.choices[0].message.content, /copilot_sess_bob_/);

  // Verify usage recorded against both distinct accounts.
  const usageRows = getDatabase()
    .prepare(
      'SELECT account_id FROM plugin_usage_events WHERE user_id = ? AND plugin_id = ? AND account_id IS NOT NULL'
    )
    .all(TEST_USER, 'github-copilot');
  assert.ok(usageRows.some(e => e.account_id === aliceDone.account.id));
  assert.ok(usageRows.some(e => e.account_id === bobDone.account.id));

  // Simulate HTTP 429 on Bob's current token: must fail closed and keep Bob default.
  copilotRateLimitForToken =
    recordedChatCalls[recordedChatCalls.length - 1].authorization.replace(
      'Bearer ',
      ''
    );
  await assert.rejects(
    () =>
      pluginService.executePluginRequest(
        'gpt-4.1',
        [{ role: 'user', content: 'quota hit' }],
        {},
        TEST_USER,
        'github-copilot'
      ),
    err => err.statusCode === 429
  );
  copilotRateLimitForToken = null;
  const bobAfter = await providerAccountService.getAccount(
    bobDone.account.id,
    TEST_USER
  );
  assert.equal(bobAfter.isDefault, true);
  assert.equal(bobAfter.status, 'rate_limited');
});

test('xAI OAuth & Kimi Code OAuth (CN/Global) support Device Flow, refresh rotation, and auto-sync every 10 minutes', async () => {
  nextXaiUser = 'xai-1';
  const xai1 = await completeDeviceLogin('xai-oauth');
  assert.equal(xai1.status, 'completed');
  nextXaiUser = 'xai-2';
  const xai2 = await completeDeviceLogin('xai-oauth');
  assert.equal(xai2.status, 'completed');
  assert.equal(xai2.account.isDefault, false);

  const xaiResp = await pluginService.executePluginRequest(
    'grok-4',
    [{ role: 'user', content: 'hello grok' }],
    {},
    TEST_USER,
    'xai-oauth'
  );
  assert.equal(xaiResp.choices[0].message.content, 'xai ok');

  const rotatedXai = await providerAccountService.refreshAccountToken(
    xai1.account.id,
    TEST_USER
  );
  assert.match(rotatedXai.refreshToken, /-rotated$/);

  nextKimiUser = 'kimi-1';
  const kimiCn = await completeDeviceLogin('kimi-oauth', {
    region: 'mainland-cn',
  });
  assert.equal(kimiCn.status, 'completed');
  assert.equal(kimiCn.account.metadata.oauthRegion, 'mainland-cn');

  nextKimiUser = 'kimi-2';
  const kimiGlobal = await completeDeviceLogin('kimi-oauth', {
    region: 'global',
  });
  assert.equal(kimiGlobal.status, 'completed');
  assert.equal(kimiGlobal.account.metadata.oauthRegion, 'global');

  const kimiResp = await pluginService.executePluginRequest(
    'k3',
    [{ role: 'user', content: 'hello kimi' }],
    {},
    TEST_USER,
    'kimi-oauth'
  );
  assert.equal(kimiResp.choices[0].message.content, 'kimi ok');
  const lastKimiCall = recordedChatCalls.findLast(
    c => c.provider === 'kimi-oauth'
  );
  assert.equal(lastKimiCall.mshPlatform, 'kimi_code_cli');
  assert.ok(lastKimiCall.deviceId);

  // Trigger background 10-minute auto-sync cycle directly and verify Kimi quota is synced.
  const syncStats = await providerAccountAutoSyncService.runSyncCycle();
  assert.ok(syncStats.synced >= 4);
  const catalog = await providerAccountService.getHierarchicalCatalog(
    TEST_USER,
    'kimi-oauth'
  );
  const kimiNode = catalog[0].accounts.find(
    n => n.account.id === kimiCn.account.id
  );
  assert.ok(kimiNode);
  assert.equal(kimiNode.quotaPools[0].windows[0].remaining, 42);
});

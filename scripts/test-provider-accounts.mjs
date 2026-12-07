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
 * PF03 Multi-Account Provider Registry, Hierarchical Catalog, Quota Pools,
 * Per-Account OAuth Refresh Isolation, Fail-Closed Limits, and Secret Redaction.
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
const dataDir = mkdtempSync(path.join(tmpdir(), 'libre-pf03-'));
const pluginsDir = path.join(dataDir, 'plugins');
mkdirSync(pluginsDir, { recursive: true });
const previousDataDir = process.env.DATA_DIR;
const previousPluginsDir = process.env.PLUGINS_DIR;
process.env.DATA_DIR = dataDir;
process.env.PLUGINS_DIR = pluginsDir;
process.env.JWT_SECRET = 'pf03-provider-accounts-test-secret-long-enough';
process.env.ENCRYPTION_KEY ||= 'a'.repeat(64);

const dist = relativePath =>
  pathToFileURL(path.join(repoRoot, 'backend', 'dist', relativePath)).href;

const { closeDatabase, getDatabase } = await import(dist('db.js'));
const closePlatformFixture = await initializeSQLitePlatformStorageFixture(
  path.join(repoRoot, 'backend', 'dist')
);

const [
  providerAccountsMod,
  { default: pluginService },
  { default: pluginUsageService },
  { verifyLegacyCiphertextIntegrity },
  { redactSensitiveError },
  { authService },
  { default: providerAccountsRoutes },
  { default: chatRoutes },
  { default: openaiCompatRoutes },
] = await Promise.all([
  import(dist('services/providerAccountService.js')),
  import(dist('services/pluginService.js')),
  import(dist('services/pluginUsageService.js')),
  import(dist('services/legacyCiphertextIntegrity.js')),
  import(dist('utils/secretRedaction.js')),
  import(dist('services/authService.js')),
  import(dist('routes/providerAccounts.js')),
  import(dist('routes/chat.js')),
  import(dist('routes/openaiCompat.js')),
]);

const {
  default: providerAccountService,
  ProviderAccountError,
  ProviderAccountAuthError,
  ProviderAccountQuotaError,
} = providerAccountsMod;

const ADMIN_USER = 'pf03-admin';
const USER_A = 'pf03-user-a';
const USER_B = 'pf03-user-b';

const now = Date.now();
for (const [userId, role] of [
  [ADMIN_USER, 'admin'],
  [USER_A, 'user'],
  [USER_B, 'user'],
]) {
  getDatabase()
    .prepare(
      `INSERT INTO users (
         id, username, email, password_hash, role, avatar, created_at, updated_at
       ) VALUES (?, ?, NULL, 'unused', ?, NULL, ?, ?)
       ON CONFLICT(id) DO UPDATE SET role = excluded.role, updated_at = excluded.updated_at`
    )
    .run(userId, userId, role, now, now);
}

after(async () => {
  await closePlatformFixture();
  closeDatabase();
  if (previousDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = previousDataDir;
  if (previousPluginsDir === undefined) delete process.env.PLUGINS_DIR;
  else process.env.PLUGINS_DIR = previousPluginsDir;
  try {
    rmSync(dataDir, { recursive: true, force: true });
  } catch {
    // Best-effort temp cleanup on Windows file locks.
  }
});

const getRealPlugin = async (pluginId, userId) => {
  const plugin = await pluginService.getPlugin(pluginId, userId);
  if (plugin) return plugin;
  return {
    id: pluginId,
    name: pluginId,
    type: 'completion',
    endpoint: `https://api.${pluginId}.com/v1/chat/completions`,
    model_map: ['gpt-5.4'],
  };
};

test('multi-account registry separates CLI subscriptions from pay-as-you-go API accounts and switches defaults manually', async () => {
  const cliSub = await providerAccountService.createAccount(USER_A, {
    pluginId: 'openai',
    displayName: 'Personal Pro CLI',
    authType: 'oauth',
    billingKind: 'cli_subscription',
    planName: 'Plus',
    secret: 'oauth-access-sub-token-9999',
    refreshToken: 'oauth-refresh-sub-token-9999',
  });
  const apiKeyAcc = await providerAccountService.createAccount(USER_A, {
    pluginId: 'openai',
    displayName: 'Org Metered API',
    authType: 'api_key',
    billingKind: 'api_usage',
    planName: 'Tier 4',
    secret: 'sk-proj-metered-secret-123456',
  });

  assert.equal(cliSub.billingKind, 'cli_subscription');
  assert.equal(cliSub.isDefault, true);
  assert.equal(apiKeyAcc.billingKind, 'api_usage');
  assert.equal(apiKeyAcc.isDefault, false);

  const onlySubs = await providerAccountService.listAccounts(USER_A, {
    pluginId: 'openai',
    billingKind: 'cli_subscription',
  });
  const onlyApi = await providerAccountService.listAccounts(USER_A, {
    pluginId: 'openai',
    billingKind: 'api_usage',
  });
  assert.deepEqual(
    onlySubs.map(a => a.id),
    [cliSub.id]
  );
  assert.deepEqual(
    onlyApi.map(a => a.id),
    [apiKeyAcc.id]
  );

  // Switch default manually to API usage account and confirm only one default exists.
  const switched = await providerAccountService.setDefaultAccount(
    apiKeyAcc.id,
    USER_A
  );
  assert.equal(switched.isDefault, true);
  const reloadedSub = await providerAccountService.getAccount(
    cliSub.id,
    USER_A
  );
  assert.equal(reloadedSub?.isDefault, false);

  const plugin = await getRealPlugin('openai', USER_A);
  const resolved = await providerAccountService.resolveExecutionAccount(
    USER_A,
    plugin
  );
  assert.equal(resolved?.account.id, apiKeyAcc.id);
  assert.equal(resolved?.secret, 'sk-proj-metered-secret-123456');
});

test('revoking an account wipes encrypted credentials, blocks reactivation, and passes ciphertext integrity', async () => {
  const disposable = await providerAccountService.createAccount(USER_A, {
    pluginId: 'openai',
    displayName: 'Disposable Key',
    authType: 'api_key',
    billingKind: 'api_usage',
    secret: 'sk-disposable-wipe-me-8888',
  });

  const beforeRow = getDatabase()
    .prepare(
      'SELECT encrypted_secret, routing_auth_fingerprint FROM provider_accounts WHERE id = ?'
    )
    .get(disposable.id);
  assert.ok(beforeRow.encrypted_secret);
  assert.ok(beforeRow.routing_auth_fingerprint);

  const revoked = await providerAccountService.revokeAccount(
    disposable.id,
    USER_A
  );
  assert.equal(revoked.status, 'revoked');
  assert.equal(revoked.hasSecret, false);
  assert.equal(revoked.isDefault, false);

  const afterRow = getDatabase()
    .prepare(
      'SELECT encrypted_secret, routing_auth_fingerprint FROM provider_accounts WHERE id = ?'
    )
    .get(disposable.id);
  assert.equal(afterRow.encrypted_secret, null);
  assert.equal(afterRow.routing_auth_fingerprint, null);

  await assert.rejects(
    providerAccountService.updateAccount(disposable.id, USER_A, {
      status: 'active',
    }),
    err => err instanceof ProviderAccountError && err.statusCode === 400
  );

  const openaiPlugin = await getRealPlugin('openai', USER_A);
  await assert.rejects(
    providerAccountService.resolveExecutionAccount(
      USER_A,
      openaiPlugin,
      disposable.id
    ),
    err => err instanceof ProviderAccountAuthError && err.statusCode === 401
  );

  const integrity = verifyLegacyCiphertextIntegrity(
    getDatabase(),
    Buffer.from(process.env.ENCRYPTION_KEY, 'hex')
  );
  assert.equal(integrity.verified, true);
  assert.equal(integrity.encryptedAuthenticated, true);
});

test('hierarchical catalog prevents canonical ID collisions for identical model names across providers and accounts', async () => {
  const accOpenAI1 = await providerAccountService.createAccount(USER_B, {
    pluginId: 'openai',
    displayName: 'OpenAI Primary',
    authType: 'api_key',
    secret: 'sk-openai-1111111111',
  });
  const accOpenAI2 = await providerAccountService.createAccount(USER_B, {
    pluginId: 'openai',
    displayName: 'OpenAI Secondary',
    authType: 'api_key',
    secret: 'sk-openai-2222222222',
  });
  const accOther = await providerAccountService.createAccount(USER_B, {
    pluginId: 'anthropic',
    displayName: 'Anthropic Mirror',
    authType: 'api_key',
    secret: 'sk-ant-3333333333',
  });

  const openaiPlugin = await getRealPlugin('openai', USER_B);
  const anthropicPlugin = await getRealPlugin('anthropic', USER_B);
  const sharedModelName = 'shared-eval-model';
  const depsOpenAI1 = await providerAccountService.syncAccountCatalog(
    accOpenAI1.id,
    USER_B,
    [sharedModelName],
    { plugin: openaiPlugin }
  );
  const depsOpenAI2 = await providerAccountService.syncAccountCatalog(
    accOpenAI2.id,
    USER_B,
    [sharedModelName],
    { plugin: openaiPlugin }
  );
  const depsOther = await providerAccountService.syncAccountCatalog(
    accOther.id,
    USER_B,
    [sharedModelName],
    { plugin: anthropicPlugin }
  );

  assert.equal(
    depsOpenAI1[0].canonicalId,
    `openai:${accOpenAI1.id}:${sharedModelName}`
  );
  assert.equal(
    depsOpenAI2[0].canonicalId,
    `openai:${accOpenAI2.id}:${sharedModelName}`
  );
  assert.equal(
    depsOther[0].canonicalId,
    `anthropic:${accOther.id}:${sharedModelName}`
  );
  assert.equal(
    new Set([
      depsOpenAI1[0].canonicalId,
      depsOpenAI2[0].canonicalId,
      depsOther[0].canonicalId,
    ]).size,
    3
  );

  const catalog = await providerAccountService.getHierarchicalCatalog(USER_B);
  assert.equal(catalog.length, 2);
  const openaiNode = catalog.find(p => p.pluginId === 'openai');
  assert.equal(openaiNode?.accounts.length, 2);
});

test('quota pools track multiple windows without double-counting shared pools or guessing unknown limits', async () => {
  const acc = await providerAccountService.createAccount(USER_B, {
    pluginId: 'openai',
    displayName: 'Codex Shared Team',
    authType: 'oauth',
    billingKind: 'cli_subscription',
    planName: 'Team',
    secret: 'oauth-codex-team-token-1234',
  });

  const sharedPool = await providerAccountService.upsertQuotaPool(
    acc.id,
    USER_B,
    {
      poolKey: 'default',
      displayName: 'Codex Multi-Window Pool',
      scopeKind: 'shared_models',
      unit: 'requests',
      sourceKind: 'measured',
      concurrencyLimit: 4,
      windows: [
        {
          windowId: '5h',
          label: '5h rolling',
          windowType: 'rolling',
          unit: 'requests',
          limit: 100,
          used: 30,
          remaining: 70,
          source: 'measured',
        },
        {
          windowId: '7d',
          label: '7d fixed',
          windowType: 'fixed',
          unit: 'requests',
          limit: 1000,
          used: 200,
          remaining: 800,
          source: 'measured',
        },
      ],
    }
  );

  const unknownPool = await providerAccountService.upsertQuotaPool(
    acc.id,
    USER_B,
    {
      poolKey: 'unreported-model',
      displayName: 'Unreported Model Pool',
      scopeKind: 'model',
      unit: 'tokens',
      sourceKind: 'unknown',
      windows: [
        {
          windowId: 'default',
          label: 'Provider window',
          windowType: 'rolling',
          unit: 'tokens',
          limit: null,
          used: null,
          remaining: null,
          source: 'unknown',
        },
      ],
    }
  );

  const openaiPlugin = await getRealPlugin('openai', USER_B);
  const deployments = await providerAccountService.syncAccountCatalog(
    acc.id,
    USER_B,
    ['gpt-5.4-codex', 'o4-mini'],
    { plugin: openaiPlugin }
  );

  // Bind multiple deployments AND a high-reasoning profile to the SAME shared pool.
  for (const dep of deployments) {
    await providerAccountService.updateDeploymentBinding(
      acc.id,
      dep.id,
      USER_B,
      {
        quotaPoolId: sharedPool.id,
        reasoningProfiles: [
          {
            id: 'high',
            label: 'High reasoning',
            effort: 'high',
            quotaPoolId: sharedPool.id,
          },
        ],
      }
    );
  }

  const dashboard = await providerAccountService.getQuotaDashboard(USER_B, {
    accountId: acc.id,
  });

  // 2 unique pools total (sharedPool counted ONCE across both deployments & reasoning profiles).
  assert.equal(dashboard.summary.uniquePoolCount, 2);
  const sharedEntry = dashboard.pools.find(
    item => item.pool.id === sharedPool.id
  );
  assert.ok(sharedEntry);
  assert.equal(sharedEntry.pool.windows.length, 2);
  assert.equal(sharedEntry.pool.attachedDeploymentCount, 2);
  assert.equal(sharedEntry.pool.attachedReasoningProfileCount, 2);

  const reqTotals = dashboard.summary.byUnit.find(u => u.unit === 'requests');
  assert.equal(reqTotals?.totalLimit, 100);
  assert.equal(reqTotals?.totalUsed, 30);
  assert.equal(reqTotals?.totalRemaining, 70);

  // Unknown quota limits must stay null — never guessed.
  const unknownEntry = dashboard.pools.find(
    item => item.pool.id === unknownPool.id
  );
  assert.equal(unknownEntry?.pool.status, 'unknown');
  assert.equal(unknownEntry?.pool.windows[0].limit, null);
  assert.equal(unknownEntry?.pool.windows[0].remaining, null);
  const tokTotals = dashboard.summary.byUnit.find(u => u.unit === 'tokens');
  assert.equal(tokTotals?.totalLimit, null);
  assert.equal(tokTotals?.totalRemaining, null);
});

test('per-account refresh lock deduplicates same-account refreshes while keeping sibling accounts independent', async () => {
  const past = Date.now() - 10_000;
  const acc1 = await providerAccountService.createAccount(USER_A, {
    pluginId: 'openai',
    displayName: 'OAuth Account 1',
    authType: 'oauth',
    secret: 'expired-1',
    refreshToken: 'refresh-1',
    tokenExpiresAt: past,
  });
  const acc2 = await providerAccountService.createAccount(USER_A, {
    pluginId: 'openai',
    displayName: 'OAuth Account 2',
    authType: 'oauth',
    secret: 'expired-2',
    refreshToken: 'refresh-2',
    tokenExpiresAt: past,
  });

  const acc1Flight = Promise.withResolvers();
  let acc1Calls = 0;
  let acc2Calls = 0;

  const p1a = providerAccountService.refreshAccountToken(acc1.id, USER_A, {
    refreshHandler: async () => {
      acc1Calls += 1;
      await acc1Flight.promise;
      return {
        accessToken: 'fresh-acc1-token',
        refreshToken: 'refresh-1-next',
        expiresAtMs: Date.now() + 3600_000,
      };
    },
  });
  const p1b = providerAccountService.refreshAccountToken(acc1.id, USER_A, {
    refreshHandler: async () => {
      acc1Calls += 1;
      return {
        accessToken: 'should-not-run',
        refreshToken: 'should-not-run',
      };
    },
  });

  // While acc1's refresh is blocked on acc1Flight, acc2 must complete immediately.
  const acc2Result = await providerAccountService.refreshAccountToken(
    acc2.id,
    USER_A,
    {
      refreshHandler: async () => {
        acc2Calls += 1;
        return {
          accessToken: 'fresh-acc2-token',
          refreshToken: 'refresh-2-next',
          expiresAtMs: Date.now() + 3600_000,
        };
      },
    }
  );
  assert.equal(acc2Result.secret, 'fresh-acc2-token');
  assert.equal(acc2Calls, 1);

  acc1Flight.resolve();
  const [r1a, r1b] = await Promise.all([p1a, p1b]);
  assert.equal(acc1Calls, 1);
  assert.equal(r1a.secret, 'fresh-acc1-token');
  assert.equal(r1b.secret, 'fresh-acc1-token');
});

test('routing fingerprint binding rejects credentials when upstream routing changes', async () => {
  const bound = await providerAccountService.createAccount(USER_A, {
    pluginId: 'openai',
    displayName: 'Pinned Route Account',
    authType: 'api_key',
    secret: 'sk-pinned-route-9876543210',
  });

  const openaiPlugin = await getRealPlugin('openai', USER_A);
  // Attempting execution with a differently routed plugin endpoint must fail closed.
  await assert.rejects(
    providerAccountService.resolveExecutionAccount(
      USER_A,
      {
        ...openaiPlugin,
        endpoint: 'https://untrusted-override.example/v1/chat/completions',
      },
      bound.id
    ),
    err => err instanceof ProviderAccountAuthError && err.statusCode === 403
  );
});

test('exhausted or restricted accounts fail closed with 429 without silently bypassing to another account', async () => {
  const backupActive = await providerAccountService.createAccount(USER_A, {
    pluginId: 'anthropic',
    displayName: 'Healthy Fallback Candidate',
    authType: 'api_key',
    secret: 'sk-ant-healthy-candidate-1111',
    isDefault: false,
  });
  const limitedDefault = await providerAccountService.createAccount(USER_A, {
    pluginId: 'anthropic',
    displayName: 'Default Account Near Quota',
    authType: 'api_key',
    secret: 'sk-ant-limited-default-2222',
    isDefault: true,
  });

  // Simulate upstream 429 observation on the default account.
  await providerAccountService.recordRunQuotaObservation({
    userId: USER_A,
    accountId: limitedDefault.id,
    httpStatus: 429,
    status: 'error',
    headers: {
      'x-ratelimit-limit-requests': '10',
      'x-ratelimit-remaining-requests': '0',
      'x-ratelimit-reset-requests': '60',
    },
    errorMessage: 'Too many requests',
  });

  const anthropicPlugin = await getRealPlugin('anthropic', USER_A);

  // Must throw 429 rather than bypassing silently to backupActive.
  await assert.rejects(
    providerAccountService.resolveExecutionAccount(USER_A, anthropicPlugin),
    err =>
      err instanceof ProviderAccountQuotaError &&
      err.statusCode === 429 &&
      /bypass/i.test(err.message)
  );

  // Confirm backupActive remains untouched and selectable explicitly.
  const explicitBackup = await providerAccountService.resolveExecutionAccount(
    USER_A,
    anthropicPlugin,
    backupActive.id
  );
  assert.equal(explicitBackup?.account.id, backupActive.id);
});

test('secret redaction strips bearer tokens and API keys and usage events record account_id', async () => {
  const leaked =
    'Authorization: Bearer sk-secret-abcdef123456 failed while calling with x-api-key=secretval123';
  const scrubbed = redactSensitiveError(leaked, ['secretval123']);
  assert.ok(!scrubbed.includes('sk-secret-abcdef123456'));
  assert.ok(!scrubbed.includes('secretval123'));
  assert.ok(scrubbed.includes('[REDACTED]'));

  await pluginUsageService.record({
    pluginId: 'openai',
    pluginName: 'OpenAI GPT',
    userId: USER_A,
    accountId: 'acc-attributed-001',
    model: 'gpt-5.4',
    capability: 'chat',
    durationMs: 120,
    status: 'success',
    tokens: {
      promptTokens: 15,
      completionTokens: 25,
      totalTokens: 40,
    },
  });

  const row = getDatabase()
    .prepare(
      'SELECT account_id FROM plugin_usage_events WHERE account_id = ? LIMIT 1'
    )
    .get('acc-attributed-001');
  assert.equal(row?.account_id, 'acc-attributed-001');
});

test('expiry monitoring emits deduplicated warning and expired notifications without duplicate noise', async () => {
  const baseNow = Date.now();
  await providerAccountService.createAccount(USER_B, {
    pluginId: 'openai',
    displayName: 'Expiring Token',
    authType: 'oauth',
    secret: 'expiring-secret-1111',
    tokenExpiresAt: baseNow + 30 * 60 * 1000,
  });

  const sweep1 = await providerAccountService.checkExpiringAccounts(baseNow);
  assert.ok(sweep1.warned >= 1);

  const countBefore = getDatabase()
    .prepare(
      `SELECT COUNT(*) AS count FROM notifications WHERE user_id = ? AND source_key LIKE 'provider-account-%'`
    )
    .get(USER_B).count;

  const sweep2 = await providerAccountService.checkExpiringAccounts(
    baseNow + 1000
  );
  assert.equal(sweep2.warned, 0);

  const countAfter = getDatabase()
    .prepare(
      `SELECT COUNT(*) AS count FROM notifications WHERE user_id = ? AND source_key LIKE 'provider-account-%'`
    )
    .get(USER_B).count;
  assert.equal(countAfter, countBefore);
});

test('provider-accounts HTTP routes enforce owner isolation and scrub credential leaks from error responses', async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/provider-accounts', providerAccountsRoutes);

  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}/api/provider-accounts`;

  try {
    // 1. Unauthenticated access must fail closed with 401.
    const unauthRes = await fetch(baseUrl);
    assert.equal(unauthRes.status, 401);

    const tokenA = await authService.issueSession(
      {
        id: USER_A,
        username: USER_A,
        role: 'user',
        status: 'active',
        email: null,
        avatar: null,
        createdAt: now,
        updatedAt: now,
      },
      { kind: 'test' }
    );
    const tokenB = await authService.issueSession(
      {
        id: USER_B,
        username: USER_B,
        role: 'user',
        status: 'active',
        email: null,
        avatar: null,
        createdAt: now,
        updatedAt: now,
      },
      { kind: 'test' }
    );

    // 2. User A creates an account via HTTP POST; response must never expose raw secret.
    const createRes = await fetch(baseUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${tokenA}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        pluginId: 'openai',
        displayName: 'HTTP Route Account',
        authType: 'api_key',
        billingKind: 'api_usage',
        secret: 'sk-http-route-secret-12345',
      }),
    });
    assert.equal(createRes.status, 201);
    const createdJson = await createRes.json();
    assert.equal(createdJson.success, true);
    assert.equal(
      JSON.stringify(createdJson).includes('sk-http-route-secret-12345'),
      false
    );

    // 3. User B must receive 404 when trying to read User A's account.
    const crossUserRes = await fetch(
      `${baseUrl}/${encodeURIComponent(createdJson.data.id)}`,
      { headers: { Authorization: `Bearer ${tokenB}` } }
    );
    assert.equal(crossUserRes.status, 404);

    // 4. Error responses must scrub raw tokens if echoed in invalid parameters.
    const badBillingRes = await fetch(
      `${baseUrl}?billingKind=Bearer%20sk-leakedtoken99999`,
      { headers: { Authorization: `Bearer ${tokenA}` } }
    );
    assert.equal(badBillingRes.status, 400);
    const badBody = await badBillingRes.text();
    assert.equal(badBody.includes('sk-leakedtoken99999'), false);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('chat generate succeeds using only PF03 default account API key, returns 429 on quota exhaustion, and 401 on revocation without legacy plugin_credentials', async () => {
  const upstreamRequests = [];
  const upstreamServer = http.createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', chunk => {
      body += chunk;
    });
    req.on('end', () => {
      const parsedBody = body ? JSON.parse(body) : {};
      upstreamRequests.push({
        authorization: req.headers.authorization,
        body: parsedBody,
      });
      if (parsedBody.stream === true) {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'x-ratelimit-limit-requests': '50',
          'x-ratelimit-remaining-requests': '49',
          'x-ratelimit-reset-requests': '60s',
        });
        res.write(
          `data: ${JSON.stringify({
            id: 'chatcmpl-pf03-stream',
            object: 'chat.completion.chunk',
            created: Math.floor(Date.now() / 1000),
            model: 'pf03-chat-model',
            choices: [
              {
                index: 0,
                delta: { content: 'PF03 streamed ok' },
                finish_reason: null,
              },
            ],
          })}\n\n`
        );
        res.write(
          `data: ${JSON.stringify({
            id: 'chatcmpl-pf03-stream',
            object: 'chat.completion.chunk',
            created: Math.floor(Date.now() / 1000),
            model: 'pf03-chat-model',
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          })}\n\n`
        );
        res.end('data: [DONE]\n\n');
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'x-ratelimit-limit-requests': '50',
        'x-ratelimit-remaining-requests': '49',
        'x-ratelimit-reset-requests': '60s',
      });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-pf03-e2e',
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model: 'pf03-chat-model',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'PF03 end-to-end ok' },
              finish_reason: 'stop',
            },
          ],
          usage: {
            prompt_tokens: 10,
            completion_tokens: 5,
            total_tokens: 15,
          },
        })
      );
    });
  });

  await new Promise(resolve => upstreamServer.listen(0, '127.0.0.1', resolve));
  const upstreamPort = upstreamServer.address().port;

  const pluginId = 'pf03-e2e-openai';
  await pluginService.installPlugin(
    {
      id: pluginId,
      name: 'PF03 E2E OpenAI',
      type: 'completion',
      endpoint: `http://127.0.0.1:${upstreamPort}/v1/chat/completions`,
      auth: {
        header: 'Authorization',
        prefix: 'Bearer ',
        key_env: 'PF03_E2E_UNUSED_ENV_VAR',
      },
      model_map: ['pf03-chat-model'],
    },
    ADMIN_USER
  );
  await pluginService.activatePlugin(pluginId, USER_A);

  // Clean out any pre-existing plugin_credentials for this plugin to guarantee
  // execution relies strictly on PF03 provider_accounts.
  getDatabase()
    .prepare('DELETE FROM plugin_credentials WHERE plugin_id = ?')
    .run(pluginId);

  const acc1 = await providerAccountService.createAccount(USER_A, {
    pluginId,
    displayName: 'E2E Primary API',
    authType: 'api_key',
    billingKind: 'api_usage',
    secret: 'sk-pf03-e2e-acc1-secret-value',
    isDefault: true,
  });
  const acc2 = await providerAccountService.createAccount(USER_A, {
    pluginId,
    displayName: 'E2E Secondary API',
    authType: 'api_key',
    billingKind: 'api_usage',
    secret: 'sk-pf03-e2e-acc2-secret-value',
    isDefault: false,
  });
  await providerAccountService.setDefaultAccount(acc2.id, USER_A);

  const pluginStatuses = await pluginService.getPluginStatus(USER_A);
  const pluginStatus = pluginStatuses.find(item => item.id === pluginId);
  assert.equal(pluginStatus?.active, true);
  assert.equal(pluginStatus?.available, true);

  const app = express();
  app.use(express.json());
  const { default: pluginRoutes } = await import(dist('routes/plugins.js'));
  const { authenticate } = await import(dist('middleware/auth.js'));
  app.use('/api/plugins', authenticate, pluginRoutes);
  app.use('/api/chat', chatRoutes);
  app.use('/v1', openaiCompatRoutes);

  const apiServer = http.createServer(app);
  await new Promise(resolve => apiServer.listen(0, '127.0.0.1', resolve));
  const apiBase = `http://127.0.0.1:${apiServer.address().port}`;

  try {
    const tokenA = await authService.issueSession(
      {
        id: USER_A,
        username: USER_A,
        role: 'user',
        status: 'active',
        email: null,
        avatar: null,
        createdAt: now,
        updatedAt: now,
      },
      { kind: 'test' }
    );
    const headers = {
      Authorization: `Bearer ${tokenA}`,
      'Content-Type': 'application/json',
    };

    const statusRes = await fetch(`${apiBase}/api/plugins/status/all`, {
      headers,
    });
    assert.equal(statusRes.status, 200);
    const statusJson = await statusRes.json();
    assert.deepEqual(
      statusJson.data.find(item => item.id === pluginId),
      {
        id: pluginId,
        active: true,
        available: true,
      }
    );

    const createSessionRes = await fetch(`${apiBase}/api/chat/sessions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: 'pf03-chat-model',
        title: 'PF03 Chat E2E',
        providerType: 'plugin',
        providerId: pluginId,
      }),
    });
    assert.equal(createSessionRes.status, 200);
    const sessionJson = await createSessionRes.json();
    const sessionId = sessionJson.data.id;

    // 1. Chat generate succeeds using PF03 acc2 with NO legacy plugin_credentials.
    const gen1Res = await fetch(
      `${apiBase}/api/chat/sessions/${encodeURIComponent(sessionId)}/generate`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ message: 'hello from acc2' }),
      }
    );
    assert.equal(gen1Res.status, 200);
    const gen1Json = await gen1Res.json();
    assert.equal(gen1Json.data.content, 'PF03 end-to-end ok');
    assert.equal(upstreamRequests.length, 1);
    assert.equal(
      upstreamRequests[0].authorization,
      'Bearer sk-pf03-e2e-acc2-secret-value'
    );
    const attributed1 = getDatabase()
      .prepare(
        'SELECT account_id FROM plugin_usage_events WHERE user_id = ? AND plugin_id = ? ORDER BY created_at DESC LIMIT 1'
      )
      .get(USER_A, pluginId);
    assert.equal(attributed1?.account_id, acc2.id);

    // 1b. /v1/chat/completions stream succeeds when healthy PF03 account is active.
    const compatStreamOkRes = await fetch(`${apiBase}/v1/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: 'pf03-chat-model',
        stream: true,
        messages: [{ role: 'user', content: 'stream hello from acc2' }],
      }),
    });
    assert.equal(compatStreamOkRes.status, 200);
    assert.match(
      compatStreamOkRes.headers.get('content-type') || '',
      /text\/event-stream/i
    );
    const streamOkText = await compatStreamOkRes.text();
    assert.match(streamOkText, /PF03 streamed ok/);
    assert.match(streamOkText, /data: \[DONE\]/);

    // 2. Manual default switch to acc1 uses acc1's secret.
    await providerAccountService.setDefaultAccount(acc1.id, USER_A);
    const gen2Res = await fetch(
      `${apiBase}/api/chat/sessions/${encodeURIComponent(sessionId)}/generate`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ message: 'hello from acc1' }),
      }
    );
    assert.equal(gen2Res.status, 200);
    assert.equal(upstreamRequests.length, 3);
    assert.equal(
      upstreamRequests[2].authorization,
      'Bearer sk-pf03-e2e-acc1-secret-value'
    );

    // 3. Exhausting acc1's quota pool must return HTTP 429 on Chat & /v1 without bypassing to acc2.
    await providerAccountService.upsertQuotaPool(acc1.id, USER_A, {
      poolKey: 'default',
      displayName: 'E2E Primary Quota',
      scopeKind: 'account',
      unit: 'requests',
      sourceKind: 'measured',
      windows: [
        {
          windowId: '5h',
          label: '5h rolling',
          windowType: 'rolling',
          unit: 'requests',
          limit: 5,
          used: 5,
          remaining: 0,
          source: 'measured',
        },
      ],
    });

    const exhaustedRes = await fetch(
      `${apiBase}/api/chat/sessions/${encodeURIComponent(sessionId)}/generate`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ message: 'blocked by exhausted pool' }),
      }
    );
    assert.equal(exhaustedRes.status, 429);
    const exhaustedJson = await exhaustedRes.json();
    assert.equal(exhaustedJson.success, false);
    assert.match(exhaustedJson.error, /exhausted/i);
    assert.equal(exhaustedJson.details?.accountId, acc1.id);
    assert.equal(
      JSON.stringify(exhaustedJson).includes('sk-pf03-e2e-acc1-secret-value'),
      false
    );
    assert.equal(
      JSON.stringify(exhaustedJson).includes('sk-pf03-e2e-acc2-secret-value'),
      false
    );
    assert.equal(upstreamRequests.length, 3);
    assert.equal(
      (await providerAccountService.getAccount(acc1.id, USER_A))?.isDefault,
      true
    );

    const compatExhaustedRes = await fetch(`${apiBase}/v1/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: 'pf03-chat-model',
        messages: [{ role: 'user', content: 'hello via /v1' }],
      }),
    });
    assert.equal(compatExhaustedRes.status, 429);

    // 3b. Both streaming endpoints must return HTTP 429 JSON (not HTTP 200 SSE or text/event-stream)
    // when quota is exhausted before streaming starts.
    const compatStreamExhaustedRes = await fetch(
      `${apiBase}/v1/chat/completions`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: 'pf03-chat-model',
          stream: true,
          messages: [{ role: 'user', content: 'stream blocked by quota' }],
        }),
      }
    );
    assert.equal(compatStreamExhaustedRes.status, 429);
    assert.match(
      compatStreamExhaustedRes.headers.get('content-type') || '',
      /application\/json/i
    );
    const compatStreamJson = await compatStreamExhaustedRes.json();
    assert.equal(compatStreamJson.error?.type, 'rate_limit_error');
    assert.match(compatStreamJson.error?.message || '', /exhausted/i);
    assert.equal(
      JSON.stringify(compatStreamJson).includes(
        'sk-pf03-e2e-acc1-secret-value'
      ),
      false
    );

    const chatStreamExhaustedRes = await fetch(
      `${apiBase}/api/chat/sessions/${encodeURIComponent(sessionId)}/generate/stream`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ message: 'chat stream blocked by quota' }),
      }
    );
    assert.equal(chatStreamExhaustedRes.status, 429);
    assert.match(
      chatStreamExhaustedRes.headers.get('content-type') || '',
      /application\/json/i
    );
    assert.doesNotMatch(
      chatStreamExhaustedRes.headers.get('content-type') || '',
      /text\/event-stream/i
    );
    const chatStreamJson = await chatStreamExhaustedRes.json();
    assert.equal(chatStreamJson.success, false);
    assert.equal(chatStreamJson.details?.accountId, acc1.id);
    assert.equal(upstreamRequests.length, 3);

    // 4. Revoking the targeted account must return HTTP 401 without falling back.
    await providerAccountService.revokeAccount(acc1.id, USER_A);
    const revokedRes = await fetch(
      `${apiBase}/api/chat/sessions/${encodeURIComponent(sessionId)}/generate`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          message: 'blocked revoked account',
          options: { accountId: acc1.id },
        }),
      }
    );
    assert.equal(revokedRes.status, 401);
    const revokedJson = await revokedRes.json();
    assert.equal(revokedJson.success, false);
    assert.match(revokedJson.error, /revoked/i);
    assert.equal(upstreamRequests.length, 3);
  } finally {
    await Promise.all([
      new Promise(resolve => apiServer.close(resolve)),
      new Promise(resolve => upstreamServer.close(resolve)),
    ]);
  }
});

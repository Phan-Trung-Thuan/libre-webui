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
 * Comprehensive tests for all CC Switch multi-account OAuth/CLI/Snapshot
 * providers: claude-oauth, antigravity-oauth, deepseek-oauth, gemini-oauth,
 * qoder-oauth, codebuddy-oauth, workbuddy-account (plus registry coverage
 * across all 11 bundled OAuth providers).
 */

import assert from 'node:assert/strict';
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

const tempRoot = mkdtempSync(path.join(tmpdir(), 'libre-cc-switch-all-'));
const dataDir = path.join(tempRoot, 'data');
const pluginsDir = path.join(tempRoot, 'plugins');
const mockBinDir = path.join(tempRoot, 'bin');
const claudeLocalDir = path.join(tempRoot, 'local-claude');
const geminiLocalDir = path.join(tempRoot, 'local-gemini');
const codebuddyDir = path.join(tempRoot, 'codebuddy-auth');
const workbuddyAuthDir = path.join(tempRoot, 'workbuddy-auth');
const workbuddyDataDir = path.join(tempRoot, 'workbuddy-data');

for (const dir of [
  dataDir,
  pluginsDir,
  mockBinDir,
  claudeLocalDir,
  geminiLocalDir,
  codebuddyDir,
  workbuddyAuthDir,
  path.join(workbuddyDataDir, 'storage', 'skeleton'),
]) {
  mkdirSync(dir, { recursive: true });
}

const makeJwt = (claims, expiresInSeconds = 3600) =>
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
// Mock CLI scripts (.mjs, spawned safely via process.execPath)
// ---------------------------------------------------------------------------
const agySpawnLogPath = path.join(tempRoot, 'agy-spawns.log');

const mockClaudePath = path.join(mockBinDir, 'claude.mjs');
writeFileSync(
  mockClaudePath,
  `
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const args = process.argv.slice(2);
const configDir = process.env.CLAUDE_CONFIG_DIR;
if (!configDir) process.exit(2);

if (process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_BASE_URL) {
  console.error('CLAUDE_ACCOUNT_UNSET leaked env vars');
  process.exit(3);
}

const identityFile = process.env.MOCK_CLAUDE_ID_FILE;
const readId = () => JSON.parse(fs.readFileSync(identityFile, 'utf8'));

if (args[0] === 'auth' && args[1] === 'login') {
  console.log('https://claude.ai/oauth/authorize?code=true&state=claude-st-1');
  const rl = readline.createInterface({ input: process.stdin });
  rl.once('line', line => {
    const trimmed = line.trim();
    if (!trimmed.includes('#')) process.exit(4);
    const id = readId();
    fs.writeFileSync(
      path.join(configDir, '.claude.json'),
      JSON.stringify({
        oauthAccount: {
          accountUuid: id.accountUuid,
          organizationUuid: id.organizationUuid,
          emailAddress: id.email,
          organizationName: id.orgName,
        },
        cachedUsageUtilization: {
          accountUuid: id.accountUuid,
          fetchedAtMs: Date.now(),
          utilization: {
            five_hour: { utilization: 18, resets_at: new Date(Date.now() + 3600000).toISOString() },
            seven_day: { utilization: 42, resets_at: new Date(Date.now() + 86400000).toISOString() },
          },
        },
      })
    );
    fs.writeFileSync(
      path.join(configDir, '.credentials.json'),
      JSON.stringify({
        claudeAiOauth: {
          accessToken: 'claude-secret-do-not-expose',
          rateLimitTier: id.tier || 'default_claude_max_5x',
          expiresAt: Date.now() + 3600000,
        },
      })
    );
    rl.close();
    process.exit(0);
  });
} else if (args[0] === 'auth' && args[1] === 'status') {
  const cfg = JSON.parse(fs.readFileSync(path.join(configDir, '.claude.json'), 'utf8'));
  console.log(JSON.stringify({
    loggedIn: true,
    email: cfg.oauthAccount.emailAddress,
    orgName: cfg.oauthAccount.organizationName,
    subscriptionType: 'max',
  }));
} else if (args[0] === '-p' && args[1] === '/usage') {
  console.log(JSON.stringify({
    five_hour: { utilization: 18, resets_at: new Date(Date.now() + 3600000).toISOString() },
    seven_day: { utilization: 42, resets_at: new Date(Date.now() + 86400000).toISOString() },
  }));
} else if (args.includes('stream-json')) {
  let prompt = '';
  for await (const chunk of process.stdin) prompt += chunk.toString('utf8');
  const cfg = JSON.parse(fs.readFileSync(path.join(configDir, '.claude.json'), 'utf8'));
  const email = cfg.oauthAccount.emailAddress;
  console.log(JSON.stringify({
    type: 'stream_event',
    event: { delta: { type: 'text_delta', text: 'claude reply (' + email + '): ' } },
  }));
  console.log(JSON.stringify({
    type: 'stream_event',
    event: { delta: { type: 'text_delta', text: prompt.trim() } },
  }));
  console.log(JSON.stringify({
    type: 'result',
    result: 'claude reply (' + email + '): ' + prompt.trim(),
    usage: { input_tokens: 11, output_tokens: 7 },
  }));
} else {
  process.exit(1);
}
`,
  'utf8'
);

const mockAgyPath = path.join(mockBinDir, 'agy.mjs');
writeFileSync(
  mockAgyPath,
  `
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(agySpawnLogPath)}, args.join(' ') + '\\n');

if (process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE !== '1') {
  console.error('AGY_CLI_FORCE_FILE_TOKEN_STORAGE must be 1');
  process.exit(3);
}
const gIdx = args.indexOf('--gemini-dir');
const geminiDir = gIdx >= 0 ? args[gIdx + 1] : '';
const idFile = process.env.MOCK_AGY_ID_FILE;

if (args[0] === 'acp' && args.includes('--login')) {
  console.log('https://accounts.google.com/o/oauth2/auth?response_type=code&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=agy-state-xyz');
  const rl = readline.createInterface({ input: process.stdin });
  rl.once('line', line => {
    const val = line.trim();
    if (!val.includes('agy-state-xyz')) process.exit(4);
    const id = JSON.parse(fs.readFileSync(idFile, 'utf8'));
    fs.mkdirSync(geminiDir, { recursive: true });
    fs.writeFileSync(
      path.join(geminiDir, 'jetski-standalone-oauth-token'),
      JSON.stringify({
        id_token: id.idToken,
        token: { access_token: 'agy-secret', refresh_token: 'agy-refresh' },
      })
    );
    rl.close();
    process.exit(0);
  });
} else if (args[0] === '-p' && args[1] === '/usage') {
  console.log(JSON.stringify({
    status: 'SUCCESS',
    command: {
      data: {
        groups: [
          {
            buckets: [
              { id: 'gemini-5h', remaining_fraction: 0.72, reset_time: new Date(Date.now() + 3600000).toISOString() },
              { id: 'gemini-weekly', remaining_fraction: 0.85, reset_time: new Date(Date.now() + 86400000).toISOString() },
              { id: '3p-5h', remaining_fraction: 0.6 },
            ],
          },
        ],
      },
    },
  }));
} else if (args.includes('stream-json')) {
  let prompt = '';
  for await (const chunk of process.stdin) prompt += chunk.toString('utf8');
  const tok = JSON.parse(fs.readFileSync(path.join(geminiDir, 'jetski-standalone-oauth-token'), 'utf8'));
  const claims = JSON.parse(Buffer.from(tok.id_token.split('.')[1], 'base64url').toString('utf8'));
  console.log(JSON.stringify({ type: 'content', delta: 'agy reply (' + claims.email + '): ' + prompt.trim() }));
  console.log(JSON.stringify({ type: 'result', usage: { input_tokens: 9, output_tokens: 6 } }));
} else {
  process.exit(1);
}
`,
  'utf8'
);

const mockGeminiPath = path.join(mockBinDir, 'gemini.mjs');
writeFileSync(
  mockGeminiPath,
  `
import fs from 'node:fs';
import path from 'node:path';

if (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY) process.exit(3);
const home = process.env.GEMINI_CLI_HOME;
const creds = JSON.parse(fs.readFileSync(path.join(home, '.gemini', 'oauth_creds.json'), 'utf8'));
const claims = JSON.parse(Buffer.from(creds.id_token.split('.')[1], 'base64url').toString('utf8'));
let prompt = '';
for await (const chunk of process.stdin) prompt += chunk.toString('utf8');
console.log(JSON.stringify({ type: 'message', role: 'assistant', delta: true, content: 'gemini cli (' + claims.email + '): ' + prompt.trim() }));
console.log(JSON.stringify({ type: 'result', stats: { input_tokens: 5, output_tokens: 4 } }));
`,
  'utf8'
);

const mockQoderPath = path.join(mockBinDir, 'qoder.mjs');
writeFileSync(
  mockQoderPath,
  `
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const isCn = Boolean(process.env.QODERCN_CONFIG_DIR);
const dir = process.env.QODERCN_CONFIG_DIR || process.env.QODER_CONFIG_DIR;

if (args[0] === 'login') {
  console.log(isCn ? 'https://auth.qoder.cn/oauth/login' : 'https://auth.qoder.com/oauth/login');
  setTimeout(() => {
    fs.mkdirSync(path.join(dir, '.auth'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.auth', 'user'), 'encrypted');
    process.exit(0);
  }, 150);
} else if (args[0] === 'status') {
  console.log(JSON.stringify({
    logged_in: true,
    username: isCn ? 'qoder-cn-user' : 'qoder-global-user',
    email: isCn ? 'cn@qoder.test' : 'global@qoder.test',
    plan: isCn ? 'Pro CN' : 'Pro Global',
    org_id: isCn ? 'org-cn' : 'org-global',
  }));
} else if (args.includes('stream-json')) {
  let prompt = '';
  for await (const chunk of process.stdin) prompt += chunk.toString('utf8');
  console.log(JSON.stringify({ type: 'result', result: (isCn ? 'qoder-cn: ' : 'qoder-global: ') + prompt.trim() }));
}
`,
  'utf8'
);

const claudeIdentityFile = path.join(tempRoot, 'mock-claude-id.json');
const agyIdentityFile = path.join(tempRoot, 'mock-agy-id.json');
writeFileSync(
  claudeIdentityFile,
  JSON.stringify({
    accountUuid: 'cl-acc-1',
    organizationUuid: 'cl-org-1',
    email: 'claude-one@anthropic.test',
    orgName: 'Team One',
    tier: 'default_claude_max_5x',
  })
);
writeFileSync(
  agyIdentityFile,
  JSON.stringify({
    idToken: makeJwt({
      sub: 'agy-sub-1',
      email: 'agy-one@google.test',
      name: 'Agy One',
    }),
  })
);

// ---------------------------------------------------------------------------
// Mock HTTP Server for DeepSeek OAuth & CodeBuddy Quota
// ---------------------------------------------------------------------------
let dshCancelCount = 0;
let dshAuthorizeState = '';
let codebuddyQuotaCalls = 0;
const mockHttpServer = http.createServer((req, res) => {
  const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
  let raw = '';
  req.setEncoding('utf8');
  req.on('data', chunk => {
    raw += chunk;
  });
  req.on('end', () => {
    const json = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };

    if (req.method === 'POST' && reqUrl.pathname === '/auth-api/v0/dsh/auth_init') {
      const body = JSON.parse(raw);
      dshAuthorizeState = body.state;
      return json(200, {
        code: 0,
        data: {
          biz_code: 0,
          biz_data: {
            authorize_url: `http://127.0.0.1:${httpPort}/dsh/authorize?state=${encodeURIComponent(body.state)}`,
            authorize_id: 'dsh-auth-id-1',
            expires_in: 600,
          },
        },
      });
    }

    if (req.method === 'POST' && reqUrl.pathname === '/auth-api/v0/dsh/auth_exchange') {
      const body = JSON.parse(raw);
      assert.equal(body.authorize_id, 'dsh-auth-id-1');
      return json(200, {
        code: 0,
        data: {
          biz_code: 0,
          biz_data: {
            token: 'dsh-session-token-123456',
            issuer: `http://127.0.0.1:${httpPort}`,
          },
        },
      });
    }

    if (req.method === 'POST' && reqUrl.pathname === '/auth-api/v0/dsh/auth_cancel') {
      dshCancelCount += 1;
      return json(200, { code: 0, data: { biz_code: 0, biz_data: {} } });
    }

    if (req.method === 'GET' && reqUrl.pathname === '/auth-api/v0/users/current') {
      assert.equal(req.headers['x-dsh-auth-token'], 'dsh-session-token-123456');
      return json(200, {
        code: 0,
        data: {
          biz_code: 0,
          biz_data: {
            id: 'dsh-uid-42',
            email: 'dsh-user@deepseek.test',
            id_profile: { name: 'DeepSeek Tester' },
          },
        },
      });
    }

    if (req.method === 'GET' && reqUrl.pathname === '/api/v0/users/get_user_summary') {
      return json(200, {
        code: 0,
        data: {
          biz_code: 0,
          biz_data: {
            normal_wallets: [{ currency: 'USD', balance: '12.50' }],
            bonus_wallets: [{ currency: 'USD', balance: '3.25' }, { currency: 'CNY', balance: '0' }],
          },
        },
      });
    }

    if (
      req.method === 'POST' &&
      reqUrl.pathname === '/billing/meter/get-user-resource-summary'
    ) {
      codebuddyQuotaCalls += 1;
      assert.equal(req.headers['x-product'], 'codebuddy');
      assert.equal(req.headers['x-user-id'], 'cb-uid-1');
      assert.equal(req.headers.authorization, 'Bearer cb-secret-token-xyz');
      return json(200, {
        data: {
          subscriptionPackageName: 'CodeBuddy Pro',
          limitNum: 1000,
          usedNum: 120,
          remainingNum: 880,
          cycleEndTime: new Date(Date.now() + 86400000).toISOString(),
        },
      });
    }

    res.writeHead(404).end();
  });
});

await new Promise(resolve => mockHttpServer.listen(0, '127.0.0.1', resolve));
const httpPort = mockHttpServer.address().port;

// Prepare local fixtures
writeFileSync(
  path.join(claudeLocalDir, '.claude.json'),
  JSON.stringify({
    oauthAccount: {
      accountUuid: 'cl-local-uuid',
      organizationUuid: 'cl-local-org',
      emailAddress: 'local-claude@anthropic.test',
      organizationName: 'Local Org',
    },
  })
);
writeFileSync(
  path.join(geminiLocalDir, 'oauth_creds.json'),
  JSON.stringify({
    access_token: 'gem-access',
    id_token: makeJwt({ sub: 'gem-sub-1', email: 'gemini-cli@google.test' }),
    expiry_date: Date.now() + 3600000,
  })
);
writeFileSync(
  path.join(codebuddyDir, 'Tencent-Cloud.coding-copilot.info'),
  JSON.stringify({
    account: { uid: 'cb-uid-1', nickname: 'Buddy Dev' },
    auth: {
      domain: 'www.codebuddy.cn',
      accessToken: 'cb-secret-token-xyz',
      expiresAt: Date.now() + 3600000,
      refreshExpiresAt: Date.now() + 86400000,
    },
  })
);
writeFileSync(
  path.join(workbuddyAuthDir, 'workbuddy-desktop.info'),
  JSON.stringify({
    account: {
      uid: 'wb-uid-9',
      token: { $wbEncrypted: 1, envelope: 'OPAQUE_ENCRYPTED_PAYLOAD_ABC' },
    },
    auth: { domain: 'www.codebuddy.cn', expiresAt: Date.now() + 86400000 },
  })
);
writeFileSync(
  path.join(workbuddyDataDir, 'keyblob'),
  Buffer.from('opaque-keyblob-bytes')
);
writeFileSync(
  path.join(workbuddyDataDir, 'storage', 'skeleton', 'account-snapshot.json'),
  JSON.stringify({ uid: 'wb-uid-9', nickname: 'WorkBuddy User', plan: 'Pro' })
);

process.env.DATA_DIR = dataDir;
process.env.PLUGINS_DIR = pluginsDir;
process.env.JWT_SECRET = 'cc-switch-all-providers-secret-long-enough';
process.env.ENCRYPTION_KEY ||= 'd'.repeat(64);
process.env.CLAUDE_CLI_PATH = mockClaudePath;
process.env.AGY_CLI_PATH = mockAgyPath;
process.env.GEMINI_CLI_PATH = mockGeminiPath;
process.env.QODER_CLI_PATH = mockQoderPath;
process.env.QODERCN_CLI_PATH = mockQoderPath;
process.env.MOCK_CLAUDE_ID_FILE = claudeIdentityFile;
process.env.MOCK_AGY_ID_FILE = agyIdentityFile;
process.env.CLAUDE_LOCAL_CONFIG_DIR = claudeLocalDir;
process.env.GEMINI_LOCAL_DIR = geminiLocalDir;
process.env.CODEBUDDY_AUTH_DIR = codebuddyDir;
process.env.CODEBUDDY_QUOTA_BASE_URL = `http://127.0.0.1:${httpPort}`;
process.env.WORKBUDDY_AUTH_DIR = workbuddyAuthDir;
process.env.WORKBUDDY_DATA_DIR = workbuddyDataDir;
process.env.DEEPSEEK_OAUTH_PLATFORM_ORIGIN = `http://127.0.0.1:${httpPort}`;

const dist = relativePath =>
  pathToFileURL(path.join(repoRoot, 'backend', 'dist', relativePath)).href;

const { closeDatabase, getDatabase } = await import(dist('db.js'));
const closePlatformFixture = await initializeSQLitePlatformStorageFixture(
  path.join(repoRoot, 'backend', 'dist')
);

const [
  { default: cliOAuthService },
  { deepseekOAuthService },
  { default: providerAccountService, OAUTH_ONLY_PLUGIN_IDS },
  { default: pluginService },
  { matchesBundledPluginTrustAnchor },
  { authService },
  { default: providerAccountsRoutes },
] = await Promise.all([
  import(dist('services/cliOAuthService.js')),
  import(dist('services/ccSwitchHttpAdapters.js')),
  import(dist('services/providerAccountService.js')),
  import(dist('services/pluginService.js')),
  import(dist('utils/pluginDefinitionTrust.js')),
  import(dist('services/authService.js')),
  import(dist('routes/providerAccounts.js')),
]);

const TEST_USER = 'cc-switch-parity-user';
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

const waitForSessionDone = async sessionId => {
  for (let i = 0; i < 40; i += 1) {
    await new Promise(resolve => setTimeout(resolve, 75));
    const poll = await authJson(
      `${apiBase}/api/provider-accounts/oauth/sessions/${encodeURIComponent(sessionId)}`
    );
    if (poll.data.data.status !== 'pending') return poll.data.data;
  }
  throw new Error(`Session ${sessionId} timed out`);
};

after(async () => {
  cliOAuthService.shutdown();
  deepseekOAuthService.shutdown();
  await new Promise(resolve => apiServer.close(resolve));
  await new Promise(resolve => mockHttpServer.close(resolve));
  closeDatabase();
  await closePlatformFixture();
  rmSync(tempRoot, { recursive: true, force: true });
});

test('all 11 CC Switch OAuth/Account providers are trusted and report accurate capabilities', async () => {
  const expectedIds = [
    'codex-oauth',
    'claude-oauth',
    'antigravity-oauth',
    'github-copilot',
    'gemini-oauth',
    'xai-oauth',
    'kimi-oauth',
    'deepseek-oauth',
    'qoder-oauth',
    'codebuddy-oauth',
    'workbuddy-account',
  ];
  for (const id of expectedIds) {
    assert.equal(OAUTH_ONLY_PLUGIN_IDS.has(id), true, `missing ${id}`);
    const plugin = await pluginService.getPlugin(id, TEST_USER);
    assert.ok(plugin, `plugin ${id} should load`);
    assert.equal(matchesBundledPluginTrustAnchor(plugin), true, `trust ${id}`);
    const caps = await providerAccountService.getProviderAuthCapabilities(
      TEST_USER,
      id
    );
    assert.ok(caps.interactiveOAuth.provider, `provider cap ${id}`);
  }
});

test('Claude Code (claude-oauth): cli_paste login, dedupe, 2-account default switch, quota, isolated CLI chat, and local import', async () => {
  const s1 = await authJson(
    `${apiBase}/api/provider-accounts/oauth/claude-oauth/start`,
    { method: 'POST', body: JSON.stringify({}) }
  );
  assert.equal(s1.status, 201);
  assert.equal(s1.data.data.flowType, 'cli_paste');
  assert.match(s1.data.data.authorizeUrl, /^https:\/\/claude\.ai\//);

  const sub1 = await authJson(
    `${apiBase}/api/provider-accounts/oauth/sessions/${s1.data.data.sessionId}/submit`,
    { method: 'POST', body: JSON.stringify({ response: 'abc123#claude-st-1' }) }
  );
  assert.equal(sub1.status, 200);
  const done1 = await waitForSessionDone(s1.data.data.sessionId);
  assert.equal(done1.status, 'completed');
  assert.equal(done1.account.displayName, 'claude-one@anthropic.test');
  assert.equal(done1.account.isDefault, true);
  assert.equal(done1.account.planName, 'max');
  assert.ok(done1.account.metadata.cliProfile);

  // Re-login same identity updates without creating duplicate
  const s1Again = await authJson(
    `${apiBase}/api/provider-accounts/oauth/claude-oauth/start`,
    { method: 'POST', body: JSON.stringify({}) }
  );
  await authJson(
    `${apiBase}/api/provider-accounts/oauth/sessions/${s1Again.data.data.sessionId}/submit`,
    { method: 'POST', body: JSON.stringify({ response: 'abc123#claude-st-1' }) }
  );
  const doneAgain = await waitForSessionDone(s1Again.data.data.sessionId);
  assert.equal(doneAgain.action, 'updated');
  assert.equal(doneAgain.account.id, done1.account.id);

  // Add second Claude account: keeps first as default
  writeFileSync(
    claudeIdentityFile,
    JSON.stringify({
      accountUuid: 'cl-acc-2',
      organizationUuid: 'cl-org-2',
      email: 'claude-two@anthropic.test',
      orgName: 'Team Two',
    })
  );
  const s2 = await authJson(
    `${apiBase}/api/provider-accounts/oauth/claude-oauth/start`,
    { method: 'POST', body: JSON.stringify({}) }
  );
  await authJson(
    `${apiBase}/api/provider-accounts/oauth/sessions/${s2.data.data.sessionId}/submit`,
    { method: 'POST', body: JSON.stringify({ response: 'def456#claude-st-1' }) }
  );
  const done2 = await waitForSessionDone(s2.data.data.sessionId);
  assert.equal(done2.action, 'created');
  assert.equal(done2.account.isDefault, false);

  // Turn 1 uses account 1; switch default and Turn 2 uses account 2
  const r1 = await pluginService.executePluginRequest(
    'claude-sonnet-4-6',
    [{ id: 'm1', role: 'user', content: 'hello 1', timestamp: Date.now() }],
    {},
    TEST_USER,
    'claude-oauth'
  );
  assert.match(r1.choices[0].message.content, /claude-one@anthropic\.test/);

  await providerAccountService.setDefaultAccount(done2.account.id, TEST_USER);
  const r2 = await pluginService.executePluginRequest(
    'claude-sonnet-4-6',
    [{ id: 'm2', role: 'user', content: 'hello 2', timestamp: Date.now() }],
    {},
    TEST_USER,
    'claude-oauth'
  );
  assert.match(r2.choices[0].message.content, /claude-two@anthropic\.test/);

  // Local import creates isolated copy for local-claude@anthropic.test
  const imported = await authJson(
    `${apiBase}/api/provider-accounts/oauth/claude-oauth/import-local`,
    { method: 'POST', body: JSON.stringify({}) }
  );
  assert.equal(imported.status, 201);
  assert.equal(imported.data.data.account.displayName, 'local-claude@anthropic.test');
});

test('Antigravity (antigravity-oauth): acp --login strict validation, 5-bucket quota, isolated streaming chat, and 429 before spawn', async () => {
  const s1 = await authJson(
    `${apiBase}/api/provider-accounts/oauth/antigravity-oauth/start`,
    { method: 'POST', body: JSON.stringify({}) }
  );
  assert.equal(s1.status, 201);
  assert.match(
    s1.data.data.authorizeUrl,
    /^https:\/\/accounts\.google\.com\/o\/oauth2\/auth/
  );

  // Reject callback with wrong state
  const badSubmit = await authJson(
    `${apiBase}/api/provider-accounts/oauth/sessions/${s1.data.data.sessionId}/submit`,
    {
      method: 'POST',
      body: JSON.stringify({
        response: 'https://antigravity.google/oauth-callback?state=wrong&code=abc',
      }),
    }
  );
  assert.equal(badSubmit.status, 400);

  // Accept valid callback URL
  const goodSubmit = await authJson(
    `${apiBase}/api/provider-accounts/oauth/sessions/${s1.data.data.sessionId}/submit`,
    {
      method: 'POST',
      body: JSON.stringify({
        response:
          'https://antigravity.google/oauth-callback?state=agy-state-xyz&code=google-code-1',
      }),
    }
  );
  assert.equal(goodSubmit.status, 200);
  const done1 = await waitForSessionDone(s1.data.data.sessionId);
  assert.equal(done1.status, 'completed');
  assert.equal(done1.account.displayName, 'agy-one@google.test');

  const dash = await providerAccountService.getQuotaDashboard(TEST_USER, {
    pluginId: 'antigravity-oauth',
  });
  const agyPool = dash.pools.find(p => p.pool.accountId === done1.account.id);
  assert.ok(agyPool);
  assert.ok(agyPool.pool.windows.some(w => w.windowId === 'agy-pct-gemini-5h' && w.remaining === 72));

  // Add second Antigravity account so we prove default is preserved even on 429
  writeFileSync(
    agyIdentityFile,
    JSON.stringify({
      idToken: makeJwt({ sub: 'agy-sub-2', email: 'agy-two@google.test' }),
    })
  );
  const s2 = await authJson(
    `${apiBase}/api/provider-accounts/oauth/antigravity-oauth/start`,
    { method: 'POST', body: JSON.stringify({}) }
  );
  await authJson(
    `${apiBase}/api/provider-accounts/oauth/sessions/${s2.data.data.sessionId}/submit`,
    {
      method: 'POST',
      body: JSON.stringify({
        response:
          'https://antigravity.google/oauth-callback?state=agy-state-xyz&code=google-code-2',
      }),
    }
  );
  const done2 = await waitForSessionDone(s2.data.data.sessionId);
  assert.equal(done2.account.isDefault, false);

  let streamed = '';
  for await (const chunk of pluginService.executePluginStreamRequest(
    'gemini-2.5-pro',
    [{ id: 'u1', role: 'user', content: 'ping agy', timestamp: Date.now() }],
    {},
    TEST_USER,
    'antigravity-oauth'
  )) {
    if (chunk.type === 'content' && chunk.content) streamed += chunk.content;
  }
  assert.match(streamed, /agy-one@google\.test\): ping agy/);

  // Exhaust pool on acc1 -> must throw 429 BEFORE spawning agy subprocess and keep acc1 default
  const spawnCountBefore = (
    await import('node:fs')
  ).readFileSync(agySpawnLogPath, 'utf8').trim().split('\n').length;
  await providerAccountService.upsertQuotaPool(done1.account.id, TEST_USER, {
    poolId: agyPool.pool.id,
    poolKey: agyPool.pool.poolKey,
    scopeKind: agyPool.pool.scopeKind,
    displayName: agyPool.pool.displayName,
    unit: 'compute_units',
    sourceKind: 'measured',
    windows: [
      {
        windowId: 'agy-pct-gemini-5h',
        label: 'Gemini 5h',
        windowType: 'rolling',
        unit: 'compute_units',
        limit: 100,
        used: 100,
        remaining: 0,
      },
    ],
  });

  await assert.rejects(
    async () => {
      for await (const chunk of pluginService.executePluginStreamRequest(
        'gemini-2.5-pro',
        [{ id: 'u2', role: 'user', content: 'blocked', timestamp: Date.now() }],
        {},
        TEST_USER,
        'antigravity-oauth'
      )) {
        void chunk;
      }
    },
    err => err && err.statusCode === 429
  );
  const spawnCountAfter = (
    await import('node:fs')
  ).readFileSync(agySpawnLogPath, 'utf8').trim().split('\n').length;
  assert.equal(spawnCountAfter, spawnCountBefore);
  const stillDefault = await providerAccountService.getAccount(
    done1.account.id,
    TEST_USER
  );
  assert.equal(stillDefault.isDefault, true);
});

test('DeepSeek (deepseek-oauth): PKCE S256 loopback, auth_cancel, wallet balances, and chat guard', async () => {
  // Cancel path calls auth_cancel
  const sCancel = await authJson(
    `${apiBase}/api/provider-accounts/oauth/deepseek-oauth/start`,
    { method: 'POST', body: JSON.stringify({}) }
  );
  assert.equal(sCancel.status, 201);
  assert.equal(sCancel.data.data.flowType, 'pkce_loopback');
  await authJson(
    `${apiBase}/api/provider-accounts/oauth/sessions/${sCancel.data.data.sessionId}/cancel`,
    { method: 'POST', body: JSON.stringify({}) }
  );
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(dshCancelCount, 1);

  // Complete loopback callback
  const sOk = await authJson(
    `${apiBase}/api/provider-accounts/oauth/deepseek-oauth/start`,
    { method: 'POST', body: JSON.stringify({}) }
  );
  const cbUrl = `${sOk.data.data.redirectUri}?code=dsh-code-1&state=${encodeURIComponent(dshAuthorizeState)}`;
  const cbRes = await fetch(cbUrl);
  assert.equal(cbRes.status, 200);
  const done = await waitForSessionDone(sOk.data.data.sessionId);
  assert.equal(done.status, 'completed');
  assert.equal(done.account.displayName, 'DeepSeek Tester');

  const dash = await providerAccountService.getQuotaDashboard(TEST_USER, {
    pluginId: 'deepseek-oauth',
  });
  const walletWindows = dash.pools[0].pool.windows;
  assert.ok(walletWindows.some(w => w.windowId === 'deepseek-wallet-main-usd' && w.remaining === 12.5));
  assert.ok(walletWindows.some(w => w.windowId === 'deepseek-wallet-bonus-usd' && w.remaining === 3.25));
  assert.equal(walletWindows.some(w => w.windowId === 'deepseek-wallet-bonus-cny'), false);

  await assert.rejects(
    async () =>
      pluginService.executePluginRequest(
        'deepseek-chat',
        [{ id: 'd1', role: 'user', content: 'hi', timestamp: Date.now() }],
        {},
        TEST_USER,
        'deepseek-oauth'
      ),
    err => err && err.statusCode === 400
  );
});

test('Gemini CLI, Qoder (Global & CN), CodeBuddy (allowlist enforced), and WorkBuddy ($wbEncrypted preserved)', async () => {
  // Gemini local import + CLI execution
  const gemImport = await authJson(
    `${apiBase}/api/provider-accounts/oauth/gemini-oauth/import-local`,
    { method: 'POST', body: JSON.stringify({}) }
  );
  assert.equal(gemImport.status, 201);
  assert.equal(gemImport.data.data.account.displayName, 'gemini-cli@google.test');
  const gemReply = await pluginService.executePluginRequest(
    'gemini-2.5-flash',
    [{ id: 'g1', role: 'user', content: 'ping gem', timestamp: Date.now() }],
    {},
    TEST_USER,
    'gemini-oauth'
  );
  assert.match(gemReply.choices[0].message.content, /gemini-cli@google\.test\): ping gem/);

  // Qoder CN login + execution
  const qStart = await authJson(
    `${apiBase}/api/provider-accounts/oauth/qoder-oauth/start`,
    { method: 'POST', body: JSON.stringify({ region: 'mainland-cn' }) }
  );
  assert.equal(qStart.status, 201);
  const qDone = await waitForSessionDone(qStart.data.data.sessionId);
  assert.equal(qDone.status, 'completed');
  assert.equal(qDone.account.metadata.oauthRegion, 'mainland-cn');
  const qReply = await pluginService.executePluginRequest(
    'qoder-default',
    [{ id: 'q1', role: 'user', content: 'ping qoder', timestamp: Date.now() }],
    {},
    TEST_USER,
    'qoder-oauth'
  );
  assert.match(qReply.choices[0].message.content, /qoder-cn: ping qoder/);

  // CodeBuddy local import + quota + strict domain allowlist security check
  const cbImport = await authJson(
    `${apiBase}/api/provider-accounts/oauth/codebuddy-oauth/import-local`,
    { method: 'POST', body: JSON.stringify({}) }
  );
  assert.equal(cbImport.status, 201);
  assert.equal(cbImport.data.data.account.planName, 'CodeBuddy Pro');
  assert.ok(codebuddyQuotaCalls >= 1);

  const savedOverride = process.env.CODEBUDDY_QUOTA_BASE_URL;
  delete process.env.CODEBUDDY_QUOTA_BASE_URL;
  const { fetchCodebuddyQuota } = await import(
    dist('services/ccSwitchHttpAdapters.js')
  );
  const evilRes = await fetchCodebuddyQuota(
    JSON.stringify({
      account: { uid: 'cb-uid-1' },
      auth: { domain: 'evil.example.com', accessToken: 'cb-secret-never-send' },
    })
  );
  assert.equal(evilRes.ok, false);
  assert.match(evilRes.message, /unallowlisted/i);
  process.env.CODEBUDDY_QUOTA_BASE_URL = savedOverride;

  // WorkBuddy local snapshot import preserves $wbEncrypted untouched
  const wbImport = await authJson(
    `${apiBase}/api/provider-accounts/oauth/workbuddy-account/import-local`,
    { method: 'POST', body: JSON.stringify({}) }
  );
  assert.equal(wbImport.status, 201);
  assert.equal(wbImport.data.data.account.displayName, 'WorkBuddy User');
  assert.equal(wbImport.data.data.account.planName, 'Pro');
  const wbTest = await authJson(
    `${apiBase}/api/provider-accounts/${wbImport.data.data.account.id}/test`,
    { method: 'POST' }
  );
  assert.equal(wbTest.data.data.ok, true);
});

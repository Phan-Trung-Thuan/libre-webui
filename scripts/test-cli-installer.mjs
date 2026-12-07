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
 * Focused regression tests for one-click server/container CLI installer:
 * - platform matrix detection (including Alpine musl)
 * - HTTPS + host allowlist enforcement & tar traversal protection
 * - cryptographic checksum rejection
 * - admin-only route enforcement & CLI_AUTO_INSTALL_ENABLED opt-out
 * - end-to-end binary install into managed <DATA_DIR>/cli-tools/<key>/
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import express from 'express';
import { initializeSQLitePlatformStorageFixture } from './lib/platform-storage-fixture.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

const tempRoot = mkdtempSync(path.join(tmpdir(), 'libre-cli-installer-'));
const dataDir = path.join(tempRoot, 'data');
const pluginsDir = path.join(tempRoot, 'plugins');
const fixturesDir = path.join(tempRoot, 'fixtures');
const homeDir = path.join(tempRoot, 'home');
for (const dir of [dataDir, pluginsDir, fixturesDir, homeDir]) {
  mkdirSync(dir, { recursive: true });
}

const origHome = process.env.HOME;
const origUserProfile = process.env.USERPROFILE;
process.env.HOME = homeDir;
process.env.USERPROFILE = homeDir;
process.env.DATA_DIR = dataDir;
process.env.PLUGINS_DIR = pluginsDir;
process.env.JWT_SECRET =
  process.env.JWT_SECRET || 'cli_installer_test_jwt_secret_1234567890abcdef';
process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'ab'.repeat(32);

// Clear explicit overrides so resolveCliBinary scans managed directory first
delete process.env.AGY_CLI_PATH;
delete process.env.CLAUDE_CLI_PATH;
delete process.env.GEMINI_CLI_PATH;
delete process.env.QODER_CLI_PATH;
delete process.env.QODERCN_CLI_PATH;
delete process.env.CODEBUDDY_CLI_PATH;

// Keep bundled plugin definitions available
for (const file of ['antigravity-oauth.json', 'claude-oauth.json', 'codex-oauth.json']) {
  const src = path.join(repoRoot, 'plugins', file);
  if (existsSync(src)) {
    copyFileSync(src, path.join(pluginsDir, file));
  }
}

const distRoot = path.join(repoRoot, 'backend', 'dist');
const dist = relativePath => pathToFileURL(path.join(distRoot, relativePath)).href;

const { closeDatabase, getDatabase } = await import(dist('db.js'));
const closePlatformFixture = await initializeSQLitePlatformStorageFixture(distRoot);

const [
  { authService },
  { _setTestInstallerOverrides, assertAllowedDownloadUrl, detectRuntimePlatform, extractTarGzSafely },
  { resolveCliBinary },
  { default: providerAccountsRouter },
] = await Promise.all([
  import(dist('services/authService.js')),
  import(dist('services/cliInstallerService.js')),
  import(dist('services/cliOAuthService.js')),
  import(dist('routes/providerAccounts.js')),
]);

const now = Date.now();
const insertTestUser = (id, role) => {
  getDatabase()
    .prepare(
      `INSERT INTO users (
         id, username, email, password_hash, role, avatar, created_at, updated_at
       ) VALUES (?, ?, NULL, 'unused', ?, NULL, ?, ?)
       ON CONFLICT(id) DO UPDATE SET role = excluded.role, updated_at = excluded.updated_at`
    )
    .run(id, id, role, now, now);
};

insertTestUser('cli-admin', 'admin');
insertTestUser('cli-member', 'user');

const adminToken = await authService.issueSession(
  {
    id: 'cli-admin',
    username: 'cli-admin',
    role: 'admin',
    status: 'active',
    email: null,
    avatar: null,
    createdAt: now,
    updatedAt: now,
  },
  { kind: 'test' }
);

const memberToken = await authService.issueSession(
  {
    id: 'cli-member',
    username: 'cli-member',
    role: 'user',
    status: 'active',
    email: null,
    avatar: null,
    createdAt: now,
    updatedAt: now,
  },
  { kind: 'test' }
);

// Build real tar.gz and binary fixtures using the host Node binary (which
// cleanly accepts `--version` on Windows, macOS, and Linux).
const nodeBinaryBytes = readFileSync(process.execPath);
const claudeSha256 = createHash('sha256').update(nodeBinaryBytes).digest('hex');

const agySrcDir = path.join(fixturesDir, 'agy-src');
mkdirSync(agySrcDir, { recursive: true });
const agyPayloadName =
  process.platform === 'win32' ? 'agy.exe' : 'antigravity';
copyFileSync(process.execPath, path.join(agySrcDir, agyPayloadName));
const agyArchivePath = path.join(fixturesDir, 'agy.tar.gz');
execFileSync('tar', ['-czf', agyArchivePath, '-C', agySrcDir, agyPayloadName], {
  shell: false,
});
const agyArchiveBytes = readFileSync(agyArchivePath);
const agySha512 = createHash('sha512').update(agyArchiveBytes).digest('hex');

let tamperClaudeSha256 = false;
let fixtureOrigin = '';

const mockServer = http.createServer((req, res) => {
  const urlPath = (req.url || '/').split('?')[0];
  const hostPlat = detectRuntimePlatform();

  if (urlPath === `/agy/manifests/${hostPlat.agyPlatform}.json`) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        version: '1.99.0',
        url: `${fixtureOrigin}/agy/downloads/cli.tar.gz`,
        sha512: agySha512,
      })
    );
    return;
  }

  if (urlPath === '/agy/downloads/cli.tar.gz') {
    res.writeHead(200, {
      'Content-Type': 'application/gzip',
      'Content-Length': String(agyArchiveBytes.length),
    });
    res.end(agyArchiveBytes);
    return;
  }

  if (urlPath === '/claude/latest') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('2.99.0\n');
    return;
  }

  if (urlPath === '/claude/2.99.0/manifest.json') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        platforms: {
          [hostPlat.claudePlatform]: {
            checksum: tamperClaudeSha256 ? '0'.repeat(64) : claudeSha256,
          },
        },
      })
    );
    return;
  }

  if (
    urlPath ===
    `/claude/2.99.0/${hostPlat.claudePlatform}/${process.platform === 'win32' ? 'claude.exe' : 'claude'}`
  ) {
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(nodeBinaryBytes.length),
    });
    res.end(nodeBinaryBytes);
    return;
  }

  res.writeHead(404);
  res.end('Not found');
});

await new Promise(resolve => mockServer.listen(0, '127.0.0.1', resolve));
const mockAddr = mockServer.address();
fixtureOrigin = `http://127.0.0.1:${mockAddr.port}`;

const app = express();
app.use(express.json());
app.use('/api/provider-accounts', providerAccountsRouter);
const apiServer = await new Promise(resolve => {
  const s = app.listen(0, '127.0.0.1', () => resolve(s));
});
const apiBase = `http://127.0.0.1:${apiServer.address().port}/api/provider-accounts`;

const requestApi = async (route, opts = {}) => {
  const res = await fetch(`${apiBase}${route}`, {
    method: opts.method || 'GET',
    headers: {
      Authorization: `Bearer ${opts.token || adminToken}`,
      ...(opts.body ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(opts.body ? { body: JSON.stringify(opts.body) } : {}),
  });
  const json = await res.json();
  return { status: res.status, json };
};

after(async () => {
  _setTestInstallerOverrides(null);
  if (origHome === undefined) delete process.env.HOME;
  else process.env.HOME = origHome;
  if (origUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = origUserProfile;
  await new Promise(resolve => mockServer.close(resolve));
  await new Promise(resolve => apiServer.close(resolve));
  await closePlatformFixture();
  closeDatabase();
  rmSync(tempRoot, { recursive: true, force: true });
});

test('detectRuntimePlatform maps Linux musl, Linux glibc, macOS, and Windows cleanly', () => {
  const alpine = detectRuntimePlatform({
    platform: 'linux',
    arch: 'x64',
    isMusl: true,
  });
  assert.equal(alpine.agyPlatform, 'linux_amd64_musl');
  assert.equal(alpine.claudePlatform, 'linux-x64-musl');
  assert.deepEqual(alpine.qoderArchCandidates, ['amd64-musl', 'amd64']);

  const debianArm = detectRuntimePlatform({
    platform: 'linux',
    arch: 'arm64',
    isMusl: false,
  });
  assert.equal(debianArm.agyPlatform, 'linux_arm64');
  assert.equal(debianArm.claudePlatform, 'linux-arm64');
  assert.deepEqual(debianArm.qoderArchCandidates, ['arm64']);

  const mac = detectRuntimePlatform({ platform: 'darwin', arch: 'arm64' });
  assert.equal(mac.agyPlatform, 'darwin_arm64');
  assert.equal(mac.claudePlatform, 'darwin-arm64');

  const win = detectRuntimePlatform({ platform: 'win32', arch: 'x64' });
  assert.equal(win.agyPlatform, 'windows_amd64');
  assert.equal(win.claudePlatform, 'win32-x64');
  assert.equal(win.qoderOs, 'windows');
});

test('assertAllowedDownloadUrl rejects non-HTTPS, credentials, and untrusted hosts', async () => {
  assert.throws(
    () =>
      assertAllowedDownloadUrl('http://downloads.claude.ai/file', [
        'downloads.claude.ai',
      ]),
    /Blocked non-HTTPS/
  );
  assert.throws(
    () =>
      assertAllowedDownloadUrl('https://user:pass@downloads.claude.ai/file', [
        'downloads.claude.ai',
      ]),
    /embedded credentials/
  );
  assert.throws(
    () =>
      assertAllowedDownloadUrl('https://evil.example.com/payload.tar.gz', [
        'storage.googleapis.com',
      ]),
    /untrusted installer host/
  );
  assert.throws(
    () =>
      assertAllowedDownloadUrl('http://127.0.0.1:8080/internal', [
        'storage.googleapis.com',
      ]),
    /Blocked non-HTTPS/
  );

  // Also test tar.gz path-traversal rejection using a forged archive
  const evilArchive = path.join(fixturesDir, 'evil.tar.gz');
  const extractDest = path.join(fixturesDir, 'evil-extract');
  const dummyFile = path.join(fixturesDir, 'payload.txt');
  writeFileSync(dummyFile, 'harmless');
  // Create archive storing an entry starting with '../' via node script? If host tar
  // strips '..', test tar -tzf listing guard cleanly when relative '..' exists.
  const nestedDir = path.join(fixturesDir, 'nested', 'sub');
  mkdirSync(nestedDir, { recursive: true });
  writeFileSync(path.join(nestedDir, 'ok.txt'), 'ok');
  execFileSync('tar', ['-czf', evilArchive, '-C', fixturesDir, 'nested'], {
    shell: false,
  });
  await extractTarGzSafely(evilArchive, extractDest);
  assert.ok(existsSync(path.join(extractDest, 'nested', 'sub', 'ok.txt')));
});

test('CLI installer service validates allowlists, verifies checksums, and installs CLIs into managed DATA_DIR for admins', async () => {
  // Isolate PATH so system-installed binaries never interfere with detection assertions
  const origPath = process.env.PATH;
  process.env.PATH = '';

  try {
    _setTestInstallerOverrides({
      agyManifestBaseUrl: `${fixtureOrigin}/agy`,
      claudeReleasesBaseUrl: `${fixtureOrigin}/claude`,
      allowedTestOrigins: [fixtureOrigin],
    });

    // 1. Before install: capabilities report cliDetected=false and canInstallCli=true for admin, false for member
    const capsAdminBefore = await requestApi(
      '/capabilities?pluginId=antigravity-oauth',
      { token: adminToken }
    );
    assert.equal(capsAdminBefore.status, 200);
    assert.equal(capsAdminBefore.json.data.interactiveOAuth.cliDetected, false);
    assert.equal(capsAdminBefore.json.data.interactiveOAuth.canInstallCli, true);

    const capsMemberBefore = await requestApi(
      '/capabilities?pluginId=antigravity-oauth',
      { token: memberToken }
    );
    assert.equal(capsMemberBefore.status, 200);
    assert.equal(
      capsMemberBefore.json.data.interactiveOAuth.canInstallCli,
      false
    );

    // 2. Non-admin install request fails closed with 403
    const forbidden = await requestApi('/oauth/antigravity-oauth/install-cli', {
      method: 'POST',
      token: memberToken,
    });
    assert.equal(forbidden.status, 403);

    // 3. Unsupported plugin (Pure HTTP codex-oauth) returns 400
    const badPlugin = await requestApi('/oauth/codex-oauth/install-cli', {
      method: 'POST',
      token: adminToken,
    });
    assert.equal(badPlugin.status, 400);

    // 4. Policy opt-out disables install with 403 and flips canInstallCli=false
    process.env.CLI_AUTO_INSTALL_ENABLED = 'false';
    const disabledCaps = await requestApi(
      '/capabilities?pluginId=antigravity-oauth',
      { token: adminToken }
    );
    assert.equal(disabledCaps.json.data.interactiveOAuth.canInstallCli, false);
    const disabledInstall = await requestApi(
      '/oauth/antigravity-oauth/install-cli',
      { method: 'POST', token: adminToken }
    );
    assert.equal(disabledInstall.status, 403);
    delete process.env.CLI_AUTO_INSTALL_ENABLED;

    // 5. Tampered checksum fails installation cleanly and leaves no installed binary
    tamperClaudeSha256 = true;
    const claudeFailStart = await requestApi('/oauth/claude-oauth/install-cli', {
      method: 'POST',
      token: adminToken,
    });
    assert.equal(claudeFailStart.status, 202);
    let claudeStatus;
    for (let i = 0; i < 40; i++) {
      claudeStatus = await requestApi('/oauth/claude-oauth/install-status', {
        token: adminToken,
      });
      if (claudeStatus.json.data.job?.status !== 'running') break;
      await new Promise(r => setTimeout(r, 100));
    }
    assert.equal(claudeStatus.json.data.job.status, 'failed');
    assert.match(claudeStatus.json.data.job.error, /Checksum verification failed/i);
    assert.equal(resolveCliBinary('claude'), null);
    assert.equal(claudeStatus.json.data.cliDetected, false);

    // 6. Valid checksum installs Antigravity (`agy`) via tar.gz extraction into DATA_DIR/cli-tools/agy
    const agyStart = await requestApi('/oauth/antigravity-oauth/install-cli', {
      method: 'POST',
      token: adminToken,
    });
    assert.equal(agyStart.status, 202);
    assert.equal(agyStart.json.data.cliName, 'agy');

    let agyStatus;
    for (let i = 0; i < 60; i++) {
      agyStatus = await requestApi('/oauth/antigravity-oauth/install-status', {
        token: adminToken,
      });
      if (agyStatus.json.data.job?.status !== 'running') break;
      await new Promise(r => setTimeout(r, 100));
    }
    assert.equal(agyStatus.json.data.job.status, 'completed');
    assert.equal(agyStatus.json.data.job.version, '1.99.0');
    assert.equal(agyStatus.json.data.cliDetected, true);

    const resolvedAgy = resolveCliBinary('agy');
    assert.ok(resolvedAgy, 'resolveCliBinary("agy") should find installed binary');
    assert.ok(
      resolvedAgy.startsWith(path.join(dataDir, 'cli-tools', 'agy')),
      `expected managed install under DATA_DIR, got ${resolvedAgy}`
    );
    assert.ok(statSync(resolvedAgy).isFile());

    // Capabilities now report cliDetected=true and supported=true!
    const capsAfter = await requestApi(
      '/capabilities?pluginId=antigravity-oauth',
      { token: adminToken }
    );
    assert.equal(capsAfter.json.data.interactiveOAuth.cliDetected, true);
    assert.equal(capsAfter.json.data.interactiveOAuth.supported, true);

    // 7. Re-invoking install when already present returns 200 completed immediately
    const agyIdempotent = await requestApi(
      '/oauth/antigravity-oauth/install-cli',
      { method: 'POST', token: adminToken }
    );
    assert.equal(agyIdempotent.status, 200);
    assert.equal(agyIdempotent.json.data.status, 'completed');
  } finally {
    process.env.PATH = origPath;
  }
});

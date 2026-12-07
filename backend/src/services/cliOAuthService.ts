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

import { type ChildProcess, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type {
  CodexOAuthLoginSessionStatus,
  CodexOAuthLoginSessionView,
  ProviderAccountView,
  QuotaWindow,
} from '../types/index.js';
import { resolveDataDirectory } from '../utils/dataDirectory.js';
import { createLogger } from '../utils/logger.js';
import { providerRequest } from '../utils/providerFetch.js';
import {
  parseAgyUsagePayload,
  parseClaudeUsagePayload,
} from '../utils/quotaHeaders.js';
import { redactSensitiveError } from '../utils/secretRedaction.js';
import { decodeJwtClaims } from './codexOAuthService.js';
import {
  ANTIGRAVITY_OAUTH_PLUGIN_ID,
  CLAUDE_OAUTH_PLUGIN_ID,
  CODEBUDDY_OAUTH_PLUGIN_ID,
  GEMINI_OAUTH_PLUGIN_ID,
  QODER_OAUTH_PLUGIN_ID,
} from './oauthProviderAdapters.js';
import providerAccountService, {
  ProviderAccountError,
} from './providerAccountService.js';

const logger = createLogger('services:cli-oauth');

export type CliBinaryKey =
  'claude' | 'agy' | 'gemini' | 'qoder' | 'qodercn' | 'codebuddy';

const CLI_ENV_OVERRIDE: Record<CliBinaryKey, string> = {
  claude: 'CLAUDE_CLI_PATH',
  agy: 'AGY_CLI_PATH',
  gemini: 'GEMINI_CLI_PATH',
  qoder: 'QODER_CLI_PATH',
  qodercn: 'QODERCN_CLI_PATH',
  codebuddy: 'CODEBUDDY_CLI_PATH',
};

const CLI_DISPLAY_NAME: Record<CliBinaryKey, string> = {
  claude: 'claude',
  agy: 'agy',
  gemini: 'gemini',
  qoder: 'qoder',
  qodercn: 'qodercn',
  codebuddy: 'codebuddy',
};

export const CLAUDE_ACCOUNT_UNSET = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_MODEL',
  'ANTHROPIC_CUSTOM_HEADERS',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_REFRESH_TOKEN',
  'CLAUDE_CODE_OAUTH_SCOPES',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
  'CLAUDE_CODE_USE_GATEWAY',
  'CLAUDE_CODE_USE_MANTLE',
  'CLAUDE_CODE_USE_ANTHROPIC_AWS',
  'CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD',
  'CLAUDE_SECURESTORAGE_CONFIG_DIR',
  'CLAUDECODE',
  'CLAUDE_CODE_ENTRYPOINT',
] as const;

const SAFE_PROFILE_ID_RE = /^[a-zA-Z0-9_-]{8,64}$/;
const SAFE_PROVIDER_KEY_RE = /^[a-z0-9-]+$/;
const ANTIGRAVITY_REDIRECT_URI = 'https://antigravity.google/oauth-callback';
const LOGIN_TIMEOUT_MS = 10 * 60 * 1000;
const COMPLETED_SESSION_RETENTION_MS = 15 * 60 * 1000;
const QUOTA_COOLDOWN_MS = 10 * 60 * 1000;

const getLinkWaitTimeoutMs = (): number => {
  const raw = Number(process.env.CLI_OAUTH_LINK_WAIT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : 30_000;
};

// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_RE = /\u001B\[[0-?]*[ -/]*[@-~]/g;
const stripAnsi = (raw: string): string => raw.replace(ANSI_ESCAPE_RE, '');

export function resolveCliToolsBaseDir(): string {
  return path.resolve(resolveDataDirectory(), 'cli-tools');
}

export function resolveManagedCliDir(key: CliBinaryKey): string {
  return path.join(resolveCliToolsBaseDir(), key);
}

function isRunnableCandidate(candidate: string): boolean {
  const lower = candidate.toLowerCase();
  try {
    if (
      lower.endsWith('.js') ||
      lower.endsWith('.mjs') ||
      lower.endsWith('.cjs')
    ) {
      return fsSync.statSync(candidate).isFile();
    }
    if (process.platform === 'win32') {
      return fsSync.statSync(candidate).isFile();
    }
    if (!fsSync.statSync(candidate).isFile()) {
      return false;
    }
    fsSync.accessSync(candidate, fsSync.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function hasNodeShebang(binaryPath: string): boolean {
  try {
    const fd = fsSync.openSync(binaryPath, 'r');
    try {
      const buf = Buffer.alloc(64);
      const bytesRead = fsSync.readSync(fd, buf, 0, 64, 0);
      const firstLine =
        buf.subarray(0, bytesRead).toString('utf8').split(/\r?\n/)[0] ?? '';
      return firstLine.startsWith('#!') && /\bnode\b/.test(firstLine);
    } finally {
      fsSync.closeSync(fd);
    }
  } catch {
    return false;
  }
}

export function resolveCliBinary(key: CliBinaryKey): string | null {
  const overrideVar = CLI_ENV_OVERRIDE[key];
  const overridePath = process.env[overrideVar]?.trim();
  if (overridePath) {
    return fsSync.existsSync(overridePath) ? overridePath : null;
  }

  const command = CLI_DISPLAY_NAME[key];
  const extensions =
    process.platform === 'win32'
      ? ['', '.exe', '.cmd', '.bat', '.ps1', '.js', '.mjs', '.cjs']
      : ['', '.js', '.mjs', '.cjs'];

  // Check Libre WebUI's managed persistent CLI directory first.
  const managedDir = resolveManagedCliDir(key);
  const managedCandidates: string[] = [];
  for (const ext of extensions) {
    managedCandidates.push(path.join(managedDir, 'bin', `${command}${ext}`));
  }
  if (key === 'gemini') {
    managedCandidates.push(
      path.join(managedDir, 'pkg', 'package', 'bundle', 'gemini.js')
    );
  }
  if (key === 'codebuddy') {
    managedCandidates.push(
      path.join(managedDir, 'pkg', 'package', 'bin', 'codebuddy'),
      path.join(managedDir, 'pkg', 'node_modules', '.bin', 'codebuddy'),
      path.join(managedDir, 'pkg', 'node_modules', '.bin', 'codebuddy.cmd')
    );
  }
  for (const candidate of managedCandidates) {
    if (isRunnableCandidate(candidate)) {
      return candidate;
    }
  }

  const pathValue = process.env.PATH || '';
  const pathExtensions =
    process.platform === 'win32' ? ['', '.exe', '.cmd', '.bat', '.ps1'] : [''];

  for (const dir of pathValue.split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of pathExtensions) {
      const candidate = path.join(dir, `${command}${ext}`);
      try {
        if (process.platform === 'win32') {
          if (fsSync.statSync(candidate).isFile()) return candidate;
        } else {
          fsSync.accessSync(candidate, fsSync.constants.X_OK);
          return candidate;
        }
      } catch {
        // continue scanning PATH
      }
    }
  }

  // Fallback to ~/.local/bin where official install scripts place binaries.
  const localBinDir = path.join(os.homedir(), '.local', 'bin');
  for (const ext of pathExtensions) {
    const candidate = path.join(localBinDir, `${command}${ext}`);
    if (isRunnableCandidate(candidate)) {
      return candidate;
    }
  }
  return null;
}

export function spawnCliProcess(
  binaryPath: string,
  args: string[],
  options: {
    env: NodeJS.ProcessEnv;
    cwd?: string;
    stdio?: ['pipe' | 'ignore', 'pipe', 'pipe'];
  }
): ChildProcess {
  const lower = binaryPath.toLowerCase();
  const baseOpts = {
    env: options.env,
    cwd: options.cwd || os.homedir(),
    stdio: options.stdio ?? (['pipe', 'pipe', 'pipe'] as const),
    windowsHide: true,
    shell: false,
  };

  if (
    lower.endsWith('.mjs') ||
    lower.endsWith('.js') ||
    lower.endsWith('.cjs')
  ) {
    return spawn(process.execPath, [binaryPath, ...args], baseOpts);
  }
  if (process.platform === 'win32' && lower.endsWith('.ps1')) {
    return spawn(
      'powershell.exe',
      [
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        binaryPath,
        ...args,
      ],
      baseOpts
    );
  }
  if (
    process.platform === 'win32' &&
    (lower.endsWith('.cmd') || lower.endsWith('.bat'))
  ) {
    return spawn('cmd.exe', ['/c', binaryPath, ...args], baseOpts);
  }
  if (!lower.endsWith('.exe') && hasNodeShebang(binaryPath)) {
    return spawn(process.execPath, [binaryPath, ...args], baseOpts);
  }
  return spawn(binaryPath, args, baseOpts);
}

export function providerKeyForPlugin(pluginId: string): string {
  return pluginId.replace(/[^a-z0-9-]/gi, '-').toLowerCase();
}

export function resolveIsolatedProfileDir(
  pluginId: string,
  userId: string,
  profileId: string
): string {
  const providerKey = providerKeyForPlugin(pluginId);
  if (!SAFE_PROVIDER_KEY_RE.test(providerKey)) {
    throw new ProviderAccountError('Invalid OAuth provider key', 400);
  }
  if (!SAFE_PROFILE_ID_RE.test(profileId)) {
    throw new ProviderAccountError(
      'Invalid isolated CLI profile identifier',
      400
    );
  }
  const userBucket = createHash('sha256')
    .update(userId)
    .digest('hex')
    .slice(0, 16);
  const baseDir = path.resolve(
    resolveDataDirectory(),
    'oauth-profiles',
    providerKey,
    userBucket
  );
  const targetDir = path.resolve(baseDir, profileId);
  const relative = path.relative(baseDir, targetDir);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new ProviderAccountError('Profile path escapes isolated root', 400);
  }
  return targetDir;
}

async function ensureProfileDir(
  pluginId: string,
  userId: string,
  profileId?: string | null
): Promise<{ profileId: string; profileDir: string }> {
  const id =
    profileId && SAFE_PROFILE_ID_RE.test(profileId) ? profileId : randomUUID();
  const profileDir = resolveIsolatedProfileDir(pluginId, userId, id);
  await fs.mkdir(profileDir, { recursive: true, mode: 0o700 });
  return { profileId: id, profileDir };
}

export async function cleanupProfileDir(
  pluginId: string,
  userId: string,
  profileId?: string | null
): Promise<void> {
  if (!profileId || !SAFE_PROFILE_ID_RE.test(profileId)) return;
  try {
    const profileDir = resolveIsolatedProfileDir(pluginId, userId, profileId);
    await fs.rm(profileDir, { recursive: true, force: true });
  } catch {
    // ignore cleanup failures
  }
}

async function copyFileIfExists(src: string, dest: string): Promise<boolean> {
  try {
    const data = await fs.readFile(src);
    await fs.mkdir(path.dirname(dest), { recursive: true, mode: 0o700 });
    await fs.writeFile(dest, data, { mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

async function copyDirIfExists(src: string, dest: string): Promise<boolean> {
  try {
    const stat = await fs.stat(src);
    if (!stat.isDirectory()) return false;
    await fs.cp(src, dest, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

export function buildClaudeCleanEnv(profileDir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of CLAUDE_ACCOUNT_UNSET) {
    delete env[key];
  }
  env.CLAUDE_CONFIG_DIR = profileDir;
  env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = '1';
  env.DISABLE_TELEMETRY = '1';
  env.DISABLE_ERROR_REPORTING = '1';
  env.DISABLE_AUTOUPDATER = '1';
  return env;
}

export function buildAgyIsolatedEnv(
  profileDir: string,
  suppressBrowser = false
): {
  env: NodeJS.ProcessEnv;
  geminiDir: string;
  appDataDir: string;
} {
  const geminiDir = path.join(profileDir, 'gemini');
  const appDataDir = path.join(profileDir, 'app');
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.GEMINI_API_KEY;
  delete env.GOOGLE_GEMINI_BASE_URL;
  delete env.SSH_CONNECTION;
  delete env.SSH_CLIENT;
  delete env.SSH_TTY;
  env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = '1';
  if (suppressBrowser) {
    env.BROWSER = '__libre_no_browser__';
  }
  return { env, geminiDir, appDataDir };
}

export function buildGeminiCleanEnv(profileDir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.GEMINI_API_KEY;
  delete env.GOOGLE_API_KEY;
  env.GEMINI_CLI_HOME = profileDir;
  env.HOME = profileDir;
  if (process.platform === 'win32') {
    env.USERPROFILE = profileDir;
  }
  return env;
}

export function buildQoderCleanEnv(
  profileDir: string,
  region: 'global' | 'mainland-cn',
  isolated = true
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.QODER_SDK_AUTH_PAYLOAD_FILE;
  delete env.QODER_SDK_AUTH_CONFIG_DIR;
  if (isolated) {
    for (const prefix of ['QODER', 'QODERCN']) {
      for (const suffix of [
        'PERSONAL_ACCESS_TOKEN',
        'JOB_TOKEN',
        'SERVICE_ACCOUNT_KEY',
        'SDK_ACCESS_TOKEN',
      ]) {
        delete env[`${prefix}_${suffix}`];
      }
    }
  }
  const varName =
    region === 'mainland-cn' ? 'QODERCN_CONFIG_DIR' : 'QODER_CONFIG_DIR';
  env[varName] = profileDir;
  env.BROWSER = 'www-browser';
  env.NO_COLOR = '1';
  return env;
}

function runCliCapture(
  binaryPath: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  timeoutMs: number
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise(resolve => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const child = spawnCliProcess(binaryPath, args, {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    };
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // ignore
      }
      finish(null);
    }, timeoutMs);
    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdout.length < 512_000) stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < 128_000) stderr += chunk.toString('utf8');
    });
    child.on('error', err => {
      stderr += err.message;
      finish(null);
    });
    child.on('close', code => finish(code));
  });
}

function extractFirstJsonObject(raw: string): Record<string, unknown> | null {
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(raw.slice(start, end + 1)) as unknown;
    return parsed && typeof parsed === 'object'
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function parseAgyAuthorizationUrl(line: string): {
  authorizationUrl: string;
  redirectUri: string;
  state: string;
} | null {
  const trimmed = stripAnsi(line).trim();
  if (!trimmed || trimmed.length > 16_384 || /\s/.test(trimmed)) {
    return null;
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (
    url.protocol !== 'https:' ||
    url.hostname !== 'accounts.google.com' ||
    url.port !== '' ||
    url.pathname !== '/o/oauth2/auth' ||
    url.username !== '' ||
    url.password !== '' ||
    url.hash !== ''
  ) {
    return null;
  }
  const states = url.searchParams.getAll('state');
  const redirects = url.searchParams.getAll('redirect_uri');
  const responseTypes = url.searchParams.getAll('response_type');
  if (
    states.length !== 1 ||
    redirects.length !== 1 ||
    responseTypes.length !== 1
  ) {
    return null;
  }
  if (
    responseTypes[0] !== 'code' ||
    redirects[0] !== ANTIGRAVITY_REDIRECT_URI ||
    !states[0] ||
    states[0].length > 512 ||
    /\s/.test(states[0])
  ) {
    return null;
  }
  return {
    authorizationUrl: trimmed,
    redirectUri: redirects[0],
    state: states[0],
  };
}

export function validateAgyLoginResponse(
  expectedState: string,
  raw: string
): string | null {
  const value = raw.trim();
  if (value && value.length <= 2048 && /^[\w./~-]+$/.test(value)) {
    return value;
  }
  if (!value || value.length > 16_384 || /\s/.test(value)) {
    return null;
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (
    url.protocol !== 'https:' ||
    url.hostname !== 'antigravity.google' ||
    url.port !== '' ||
    url.pathname !== '/oauth-callback' ||
    url.username !== '' ||
    url.password !== ''
  ) {
    return null;
  }
  const states = url.searchParams.getAll('state');
  const codes = url.searchParams.getAll('code');
  if (states.length !== 1 || codes.length !== 1) return null;
  if (states[0] !== expectedState || !codes[0]) return null;
  return value;
}

function isClaudeAuthorizeUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return (
      parsed.protocol === 'https:' &&
      (parsed.hostname === 'claude.ai' ||
        parsed.hostname === 'console.anthropic.com' ||
        parsed.hostname.endsWith('.claude.ai'))
    );
  } catch {
    return false;
  }
}

function isGoogleAuthorizeUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return (
      parsed.protocol === 'https:' && parsed.hostname === 'accounts.google.com'
    );
  } catch {
    return false;
  }
}

function isQoderAuthorizeUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return (
      parsed.protocol === 'https:' &&
      (parsed.hostname.includes('qoder') ||
        parsed.hostname.includes('aliyun') ||
        parsed.hostname.includes('taobao') ||
        parsed.pathname.includes('auth'))
    );
  } catch {
    return false;
  }
}

interface PendingCliSession {
  sessionId: string;
  userId: string;
  pluginId: string;
  targetAccountId?: string;
  profileId: string;
  profileDir: string;
  region?: 'global' | 'mainland-cn';
  status: CodexOAuthLoginSessionStatus;
  authorizeUrl?: string;
  expectedState?: string;
  callbackPort?: number;
  acceptsPaste: boolean;
  pastePlaceholder: string | null;
  browserOpened: boolean;
  child?: ChildProcess;
  timer?: ReturnType<typeof setTimeout>;
  createdAt: number;
  expiresAt: number;
  action?: 'created' | 'updated';
  account?: ProviderAccountView;
  error?: string | null;
  reauthExistingDir?: boolean;
}

const quotaCooldownByProfile = new Map<string, number>();

class CliOAuthService {
  private readonly sessions = new Map<string, PendingCliSession>();

  private cleanupExpired(now = Date.now()): void {
    for (const [id, session] of this.sessions.entries()) {
      if (session.status === 'pending' && session.expiresAt <= now) {
        session.status = 'expired';
        session.error = 'CLI login timed out. Please try again.';
        this.terminateSessionProcess(session);
        if (!session.reauthExistingDir) {
          void cleanupProfileDir(
            session.pluginId,
            session.userId,
            session.profileId
          );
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

  private terminateSessionProcess(session: PendingCliSession): void {
    if (session.timer) {
      clearTimeout(session.timer);
      session.timer = undefined;
    }
    if (session.child && !session.child.killed) {
      try {
        session.child.kill();
      } catch {
        // ignore
      }
    }
    session.child = undefined;
  }

  private toView(session: PendingCliSession): CodexOAuthLoginSessionView {
    return {
      sessionId: session.sessionId,
      pluginId: session.pluginId,
      status: session.status,
      flowType: 'cli_paste',
      ...(session.authorizeUrl ? { authorizeUrl: session.authorizeUrl } : {}),
      acceptsPaste: session.acceptsPaste,
      pastePlaceholder: session.pastePlaceholder,
      browserOpened: session.browserOpened,
      ...(session.region ? { region: session.region } : {}),
      expiresAt: session.expiresAt,
      ...(session.action ? { action: session.action } : {}),
      ...(session.account ? { account: session.account } : {}),
      ...(session.error ? { error: session.error } : {}),
    };
  }

  async getCliRuntimeStatus(
    pluginId: string,
    region: 'global' | 'mainland-cn' = 'global'
  ): Promise<{
    available: boolean;
    cliName: string | null;
    binaryPath: string | null;
    canImportLocal: boolean;
    reason: string | null;
  }> {
    if (pluginId === CLAUDE_OAUTH_PLUGIN_ID) {
      const bin = resolveCliBinary('claude');
      const hasLocal = await this.hasLocalClaudeSession();
      return {
        available: Boolean(bin),
        cliName: 'claude',
        binaryPath: bin,
        canImportLocal: hasLocal,
        reason: bin
          ? null
          : 'Claude Code CLI (`claude`) is not installed in this runtime. Click Install claude to install it automatically, or set CLAUDE_CLI_PATH.',
      };
    }
    if (pluginId === ANTIGRAVITY_OAUTH_PLUGIN_ID) {
      const bin = resolveCliBinary('agy');
      const hasLocal = await this.hasLocalAntigravitySession();
      return {
        available: Boolean(bin),
        cliName: 'agy',
        binaryPath: bin,
        canImportLocal: hasLocal,
        reason: bin
          ? null
          : 'Antigravity CLI (`agy`) is not installed in this runtime. Click Install agy to install it automatically, or set AGY_CLI_PATH.',
      };
    }
    if (pluginId === GEMINI_OAUTH_PLUGIN_ID) {
      const bin = resolveCliBinary('gemini');
      const hasLocal = await this.hasLocalGeminiSession();
      return {
        available: Boolean(bin),
        cliName: 'gemini',
        binaryPath: bin,
        canImportLocal: hasLocal,
        reason: bin
          ? null
          : 'Gemini CLI (`gemini`) is not installed in this runtime. Click Install gemini to install it automatically, or set GEMINI_CLI_PATH.',
      };
    }
    if (pluginId === QODER_OAUTH_PLUGIN_ID) {
      const key: CliBinaryKey = region === 'mainland-cn' ? 'qodercn' : 'qoder';
      const bin = resolveCliBinary(key);
      const hasLocal = await this.hasLocalQoderSession(region);
      return {
        available: Boolean(bin),
        cliName: key,
        binaryPath: bin,
        canImportLocal: hasLocal,
        reason: bin
          ? null
          : `Qoder CLI (\`${key}\`) is not installed in this runtime. Click Install ${key} to install it automatically, or set ${CLI_ENV_OVERRIDE[key]}.`,
      };
    }
    if (pluginId === CODEBUDDY_OAUTH_PLUGIN_ID) {
      const bin = resolveCliBinary('codebuddy');
      return {
        available: Boolean(bin),
        cliName: 'codebuddy',
        binaryPath: bin,
        canImportLocal: false,
        reason: bin
          ? null
          : 'CodeBuddy CLI (`codebuddy`) is not installed in this runtime. Click Install codebuddy to install it automatically, or import a local credential snapshot.',
      };
    }
    return {
      available: false,
      cliName: null,
      binaryPath: null,
      canImportLocal: false,
      reason: null,
    };
  }

  private async hasLocalClaudeSession(): Promise<boolean> {
    const { configFile, credsFile } = this.localClaudePaths();
    return (
      fsSync.existsSync(configFile) &&
      (fsSync.existsSync(credsFile) || fsSync.existsSync(configFile))
    );
  }

  private localClaudePaths(): {
    baseDir: string;
    configFile: string;
    credsFile: string;
  } {
    const overrideDir = process.env.CLAUDE_LOCAL_CONFIG_DIR?.trim();
    if (overrideDir) {
      return {
        baseDir: overrideDir,
        configFile: path.join(overrideDir, '.claude.json'),
        credsFile: path.join(overrideDir, '.credentials.json'),
      };
    }
    const baseDir = path.join(os.homedir(), '.claude');
    const innerConfig = path.join(baseDir, '.claude.json');
    const homeConfig = path.join(os.homedir(), '.claude.json');
    return {
      baseDir,
      configFile: fsSync.existsSync(innerConfig) ? innerConfig : homeConfig,
      credsFile: path.join(baseDir, '.credentials.json'),
    };
  }

  private async hasLocalAntigravitySession(): Promise<boolean> {
    const overrideFile = process.env.AGY_LOCAL_TOKEN_FILE?.trim();
    const tokenFile =
      overrideFile ||
      path.join(os.homedir(), '.gemini', 'jetski-standalone-oauth-token');
    return fsSync.existsSync(tokenFile);
  }

  private localGeminiDir(): string {
    return (
      process.env.GEMINI_LOCAL_DIR?.trim() || path.join(os.homedir(), '.gemini')
    );
  }

  private async hasLocalGeminiSession(): Promise<boolean> {
    const creds = path.join(this.localGeminiDir(), 'oauth_creds.json');
    return fsSync.existsSync(creds);
  }

  private localQoderDir(region: 'global' | 'mainland-cn'): string {
    const override =
      region === 'mainland-cn'
        ? process.env.QODERCN_LOCAL_CONFIG_DIR?.trim()
        : process.env.QODER_LOCAL_CONFIG_DIR?.trim();
    if (override) return override;
    return path.join(
      os.homedir(),
      region === 'mainland-cn' ? '.qodercn' : '.qoder'
    );
  }

  private async hasLocalQoderSession(
    region: 'global' | 'mainland-cn'
  ): Promise<boolean> {
    const authDir = path.join(this.localQoderDir(region), '.auth');
    return fsSync.existsSync(authDir);
  }

  async startSession(
    userId: string,
    pluginId: string,
    options: {
      targetAccountId?: string;
      region?: 'mainland-cn' | 'global';
    } = {}
  ): Promise<CodexOAuthLoginSessionView> {
    this.cleanupExpired();

    let existingProfileId: string | undefined;
    if (options.targetAccountId) {
      const existing = await providerAccountService.getAccount(
        options.targetAccountId,
        userId
      );
      if (existing?.metadata.cliProfile) {
        existingProfileId = existing.metadata.cliProfile;
      }
    }

    if (pluginId === CLAUDE_OAUTH_PLUGIN_ID) {
      return this.startClaudeSession(
        userId,
        options.targetAccountId,
        existingProfileId
      );
    }
    if (pluginId === ANTIGRAVITY_OAUTH_PLUGIN_ID) {
      return this.startAntigravitySession(
        userId,
        options.targetAccountId,
        existingProfileId
      );
    }
    if (pluginId === GEMINI_OAUTH_PLUGIN_ID) {
      return this.startGeminiSession(
        userId,
        options.targetAccountId,
        existingProfileId
      );
    }
    if (pluginId === QODER_OAUTH_PLUGIN_ID) {
      return this.startQoderSession(
        userId,
        options.region || 'global',
        options.targetAccountId,
        existingProfileId
      );
    }

    throw new ProviderAccountError(
      `Interactive CLI login is not supported for ${pluginId}`,
      400
    );
  }

  private async startClaudeSession(
    userId: string,
    targetAccountId?: string,
    existingProfileId?: string
  ): Promise<CodexOAuthLoginSessionView> {
    const bin = resolveCliBinary('claude');
    if (!bin) {
      throw new ProviderAccountError(
        'Claude Code CLI (`claude`) is not installed on this server.',
        400
      );
    }
    const { profileId, profileDir } = await ensureProfileDir(
      CLAUDE_OAUTH_PLUGIN_ID,
      userId,
      existingProfileId
    );
    const env = buildClaudeCleanEnv(profileDir);
    env.BROWSER = '__libre_no_browser__';
    env.NO_COLOR = '1';

    return this.spawnAndWaitForAuthorizeUrl({
      userId,
      pluginId: CLAUDE_OAUTH_PLUGIN_ID,
      targetAccountId,
      profileId,
      profileDir,
      reauthExistingDir: Boolean(existingProfileId),
      binaryPath: bin,
      args: ['auth', 'login', '--claudeai'],
      env,
      acceptsPaste: true,
      pastePlaceholder:
        'Paste authorization code#state or localhost callback URL',
      extractAuthorizeUrl: line => {
        const matches = line.match(/https:\/\/\S+/g);
        if (!matches) return null;
        for (const candidate of matches) {
          if (isClaudeAuthorizeUrl(candidate)) {
            let callbackPort: number | undefined;
            try {
              const u = new URL(candidate);
              const ru = u.searchParams.get('redirect_uri');
              if (ru) {
                const ruParsed = new URL(ru);
                if (
                  ruParsed.protocol === 'http:' &&
                  (ruParsed.hostname === 'localhost' ||
                    ruParsed.hostname === '127.0.0.1') &&
                  ruParsed.port
                ) {
                  callbackPort = Number(ruParsed.port);
                }
              }
            } catch {
              // ignore
            }
            return { url: candidate, callbackPort };
          }
        }
        return null;
      },
      onExitZero: async session => {
        const result = await this.finalizeClaudeProfile(
          userId,
          session.profileId,
          session.profileDir,
          session.targetAccountId
        );
        return result;
      },
    });
  }

  private async startAntigravitySession(
    userId: string,
    targetAccountId?: string,
    existingProfileId?: string
  ): Promise<CodexOAuthLoginSessionView> {
    const bin = resolveCliBinary('agy');
    if (!bin) {
      throw new ProviderAccountError(
        'Antigravity CLI (`agy`) is not installed on this server.',
        400
      );
    }
    const { profileId, profileDir } = await ensureProfileDir(
      ANTIGRAVITY_OAUTH_PLUGIN_ID,
      userId,
      existingProfileId
    );
    const { env, geminiDir, appDataDir } = buildAgyIsolatedEnv(
      profileDir,
      true
    );
    await fs.mkdir(geminiDir, { recursive: true, mode: 0o700 });
    await fs.mkdir(appDataDir, { recursive: true, mode: 0o700 });

    return this.spawnAndWaitForAuthorizeUrl({
      userId,
      pluginId: ANTIGRAVITY_OAUTH_PLUGIN_ID,
      targetAccountId,
      profileId,
      profileDir,
      reauthExistingDir: Boolean(existingProfileId),
      binaryPath: bin,
      args: [
        'acp',
        '--login',
        '--gemini-dir',
        geminiDir,
        '--app-data-dir',
        appDataDir,
      ],
      env,
      acceptsPaste: true,
      pastePlaceholder:
        'Paste Google authorization code or https://antigravity.google/oauth-callback?... URL',
      extractAuthorizeUrl: line => {
        const parsed = parseAgyAuthorizationUrl(line);
        if (!parsed) return null;
        return {
          url: parsed.authorizationUrl,
          expectedState: parsed.state,
        };
      },
      onExitZero: async session =>
        this.finalizeAntigravityProfile(
          userId,
          session.profileId,
          session.profileDir,
          session.targetAccountId
        ),
    });
  }

  private async startGeminiSession(
    userId: string,
    targetAccountId?: string,
    existingProfileId?: string
  ): Promise<CodexOAuthLoginSessionView> {
    const bin = resolveCliBinary('gemini');
    if (!bin) {
      throw new ProviderAccountError(
        'Gemini CLI (`gemini`) is not installed on this server.',
        400
      );
    }
    const { profileId, profileDir } = await ensureProfileDir(
      GEMINI_OAUTH_PLUGIN_ID,
      userId,
      existingProfileId
    );
    const env = buildGeminiCleanEnv(profileDir);
    env.NO_BROWSER = 'true';
    env.BROWSER = '__libre_no_browser__';

    return this.spawnAndWaitForAuthorizeUrl({
      userId,
      pluginId: GEMINI_OAUTH_PLUGIN_ID,
      targetAccountId,
      profileId,
      profileDir,
      reauthExistingDir: Boolean(existingProfileId),
      binaryPath: bin,
      args: [],
      env,
      acceptsPaste: true,
      pastePlaceholder: 'Paste authorization code if prompted',
      extractAuthorizeUrl: line => {
        const matches = line.match(/https:\/\/\S+/g);
        if (!matches) return null;
        const found = matches.find(isGoogleAuthorizeUrl);
        return found ? { url: found } : null;
      },
      onExitZero: async session =>
        this.finalizeGeminiProfile(
          userId,
          session.profileId,
          session.profileDir,
          session.targetAccountId
        ),
    });
  }

  private async startQoderSession(
    userId: string,
    region: 'global' | 'mainland-cn',
    targetAccountId?: string,
    existingProfileId?: string
  ): Promise<CodexOAuthLoginSessionView> {
    const key: CliBinaryKey = region === 'mainland-cn' ? 'qodercn' : 'qoder';
    const bin = resolveCliBinary(key);
    if (!bin) {
      throw new ProviderAccountError(
        `Qoder CLI (\`${key}\`) is not installed on this server.`,
        400
      );
    }
    const { profileId, profileDir } = await ensureProfileDir(
      QODER_OAUTH_PLUGIN_ID,
      userId,
      existingProfileId
    );
    const env = buildQoderCleanEnv(profileDir, region, true);

    return this.spawnAndWaitForAuthorizeUrl({
      userId,
      pluginId: QODER_OAUTH_PLUGIN_ID,
      region,
      targetAccountId,
      profileId,
      profileDir,
      reauthExistingDir: Boolean(existingProfileId),
      binaryPath: bin,
      args: ['login'],
      env,
      acceptsPaste: false,
      pastePlaceholder: null,
      extractAuthorizeUrl: line => {
        const matches = line.match(/https:\/\/\S+/g);
        if (!matches) return null;
        const found = matches.find(isQoderAuthorizeUrl) ?? matches[0];
        return found ? { url: found } : null;
      },
      onExitZero: async session =>
        this.finalizeQoderProfile(
          userId,
          region,
          session.profileId,
          session.profileDir,
          session.targetAccountId
        ),
    });
  }

  private async spawnAndWaitForAuthorizeUrl(params: {
    userId: string;
    pluginId: string;
    region?: 'global' | 'mainland-cn';
    targetAccountId?: string;
    profileId: string;
    profileDir: string;
    reauthExistingDir: boolean;
    binaryPath: string;
    args: string[];
    env: NodeJS.ProcessEnv;
    acceptsPaste: boolean;
    pastePlaceholder: string | null;
    extractAuthorizeUrl: (line: string) => {
      url: string;
      callbackPort?: number;
      expectedState?: string;
    } | null;
    onExitZero: (session: PendingCliSession) => Promise<{
      account: ProviderAccountView;
      action: 'created' | 'updated';
    }>;
  }): Promise<CodexOAuthLoginSessionView> {
    const sessionId = randomUUID();
    const createdAt = Date.now();
    const expiresAt = createdAt + LOGIN_TIMEOUT_MS;

    const child = spawnCliProcess(params.binaryPath, params.args, {
      env: params.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const session: PendingCliSession = {
      sessionId,
      userId: params.userId,
      pluginId: params.pluginId,
      region: params.region,
      targetAccountId: params.targetAccountId,
      profileId: params.profileId,
      profileDir: params.profileDir,
      reauthExistingDir: params.reauthExistingDir,
      status: 'pending',
      acceptsPaste: params.acceptsPaste,
      pastePlaceholder: params.pastePlaceholder,
      browserOpened: false,
      child,
      createdAt,
      expiresAt,
    };

    session.timer = setTimeout(() => {
      if (session.status === 'pending') {
        session.status = 'expired';
        session.error = 'CLI login timed out. Please try again.';
        this.terminateSessionProcess(session);
      }
    }, LOGIN_TIMEOUT_MS);
    session.timer.unref?.();

    this.sessions.set(sessionId, session);

    const lastLineRef = { text: '' };
    let urlFoundResolver:
      ((value: { url?: string; exitedEarly?: string }) => void) | null = null;
    const urlPromise = new Promise<{ url?: string; exitedEarly?: string }>(
      resolve => {
        urlFoundResolver = resolve;
      }
    );

    const handleChunk = (buf: Buffer) => {
      const text = stripAnsi(buf.toString('utf8'));
      for (const rawLine of text.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        lastLineRef.text = line;
        if (!session.authorizeUrl) {
          const extracted = params.extractAuthorizeUrl(line);
          if (extracted) {
            session.authorizeUrl = extracted.url;
            session.callbackPort = extracted.callbackPort;
            session.expectedState = extracted.expectedState;
            urlFoundResolver?.({ url: extracted.url });
            urlFoundResolver = null;
          }
        }
      }
    };

    child.stdout?.on('data', handleChunk);
    child.stderr?.on('data', handleChunk);

    child.on('error', err => {
      session.status = 'failed';
      session.error = err.message;
      this.terminateSessionProcess(session);
      urlFoundResolver?.({ exitedEarly: err.message });
      urlFoundResolver = null;
    });

    child.on('close', code => {
      if (session.status === 'cancelled' || session.status === 'expired') {
        urlFoundResolver?.({ exitedEarly: session.error || 'Cancelled' });
        urlFoundResolver = null;
        return;
      }
      if (code === 0) {
        void params
          .onExitZero(session)
          .then(result => {
            session.status = 'completed';
            session.account = result.account;
            session.action = result.action;
            this.terminateSessionProcess(session);
            urlFoundResolver?.({ url: session.authorizeUrl });
            urlFoundResolver = null;
          })
          .catch(err => {
            session.status = 'failed';
            session.error =
              err instanceof Error ? err.message : 'Failed to finalize login';
            this.terminateSessionProcess(session);
            urlFoundResolver?.({ exitedEarly: session.error });
            urlFoundResolver = null;
          });
        return;
      }
      session.status = 'failed';
      session.error =
        lastLineRef.text ||
        `CLI login did not complete (exit code ${String(code ?? 'unknown')})`;
      this.terminateSessionProcess(session);
      urlFoundResolver?.({ exitedEarly: session.error });
      urlFoundResolver = null;
    });

    const waitMs = getLinkWaitTimeoutMs();
    const race = await Promise.race([
      urlPromise,
      new Promise<{ timedOut: true }>(resolve =>
        setTimeout(() => resolve({ timedOut: true }), waitMs)
      ),
    ]);

    if ('timedOut' in race) {
      session.status = 'failed';
      session.error = 'Timed out waiting for CLI sign-in URL.';
      this.terminateSessionProcess(session);
      throw new ProviderAccountError(session.error, 504);
    }

    if (race.exitedEarly && session.status === 'failed') {
      throw new ProviderAccountError(race.exitedEarly, 400);
    }

    return this.toView(session);
  }

  async submitPaste(
    sessionId: string,
    userId: string,
    rawResponse: string
  ): Promise<CodexOAuthLoginSessionView> {
    const session = this.sessions.get(sessionId);
    if (!session || session.userId !== userId) {
      throw new ProviderAccountError('OAuth login session not found', 404);
    }
    if (session.status !== 'pending') {
      throw new ProviderAccountError(
        'This sign-in session has already ended.',
        400
      );
    }

    const trimmed = rawResponse.trim();
    if (!trimmed) {
      throw new ProviderAccountError(
        'Authorization code or URL is required',
        400
      );
    }

    if (session.pluginId === ANTIGRAVITY_OAUTH_PLUGIN_ID) {
      const validated = validateAgyLoginResponse(
        session.expectedState || '',
        trimmed
      );
      if (!validated) {
        throw new ProviderAccountError(
          'Paste the code shown on the Google sign-in page, or the full https://antigravity.google/oauth-callback URL for this session.',
          400
        );
      }
      if (!session.child?.stdin?.writable) {
        throw new ProviderAccountError(
          'CLI login process is no longer accepting input.',
          400
        );
      }
      session.child.stdin.write(`${validated}\n`);
      return this.toView(session);
    }

    if (session.callbackPort && /^https?:\/\//i.test(trimmed)) {
      let parsed: URL;
      try {
        parsed = new URL(trimmed);
      } catch {
        throw new ProviderAccountError('Invalid callback URL', 400);
      }
      if (
        parsed.protocol === 'http:' &&
        (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')
      ) {
        const localUrl = `http://127.0.0.1:${session.callbackPort}${parsed.pathname}${parsed.search}`;
        await providerRequest({
          url: localUrl,
          method: 'GET',
          timeoutMs: 8_000,
          redirect: 'manual',
        });
        return this.toView(session);
      }
    }

    if (!session.child?.stdin?.writable) {
      throw new ProviderAccountError(
        'CLI login process is no longer accepting input.',
        400
      );
    }
    session.child.stdin.write(`${trimmed}\n`);
    return this.toView(session);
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

  cancelSession(
    sessionId: string,
    userId: string
  ): CodexOAuthLoginSessionView | null {
    const session = this.sessions.get(sessionId);
    if (!session || session.userId !== userId) return null;
    if (session.status === 'pending') {
      session.status = 'cancelled';
      session.error = 'Sign-in cancelled by user.';
      this.terminateSessionProcess(session);
      if (!session.reauthExistingDir) {
        void cleanupProfileDir(
          session.pluginId,
          session.userId,
          session.profileId
        );
      }
    }
    return this.toView(session);
  }

  private async reconcileProfileDirWithExisting(
    userId: string,
    pluginId: string,
    stableIdentityKey: string,
    tempProfileId: string,
    tempProfileDir: string
  ): Promise<{ profileId: string; profileDir: string }> {
    const accounts = await providerAccountService.listAccounts(userId, {
      pluginId,
    });
    const matched = accounts.find(
      a => a.metadata.providerIdentityId === stableIdentityKey
    );
    const existingProfileId = matched?.metadata.cliProfile;
    if (
      existingProfileId &&
      existingProfileId !== tempProfileId &&
      SAFE_PROFILE_ID_RE.test(existingProfileId)
    ) {
      const targetDir = resolveIsolatedProfileDir(
        pluginId,
        userId,
        existingProfileId
      );
      await fs.mkdir(targetDir, { recursive: true, mode: 0o700 });
      await fs.cp(tempProfileDir, targetDir, { recursive: true, force: true });
      await cleanupProfileDir(pluginId, userId, tempProfileId);
      return { profileId: existingProfileId, profileDir: targetDir };
    }
    return { profileId: tempProfileId, profileDir: tempProfileDir };
  }

  private async finalizeClaudeProfile(
    userId: string,
    tempProfileId: string,
    tempProfileDir: string,
    targetAccountId?: string
  ): Promise<{ account: ProviderAccountView; action: 'created' | 'updated' }> {
    let profileJson: Record<string, unknown> | null = null;
    try {
      const raw = await fs.readFile(
        path.join(tempProfileDir, '.claude.json'),
        'utf8'
      );
      profileJson = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      profileJson = null;
    }
    const oauthAccount =
      profileJson?.oauthAccount && typeof profileJson.oauthAccount === 'object'
        ? (profileJson.oauthAccount as Record<string, unknown>)
        : null;

    let statusEmail: string | null = null;
    let statusOrgName: string | null = null;
    let statusPlan: string | null = null;
    const bin = resolveCliBinary('claude');
    if (bin) {
      const statusRes = await runCliCapture(
        bin,
        ['auth', 'status', '--json'],
        buildClaudeCleanEnv(tempProfileDir),
        15_000
      );
      const parsedStatus = extractFirstJsonObject(statusRes.stdout);
      if (parsedStatus) {
        if (typeof parsedStatus.email === 'string') {
          statusEmail = parsedStatus.email.trim() || null;
        }
        if (typeof parsedStatus.orgName === 'string') {
          statusOrgName = parsedStatus.orgName.trim() || null;
        }
        if (typeof parsedStatus.subscriptionType === 'string') {
          statusPlan = parsedStatus.subscriptionType.trim() || null;
        }
      }
    }

    const accountUuid =
      typeof oauthAccount?.accountUuid === 'string'
        ? oauthAccount.accountUuid.trim()
        : '';
    const orgUuid =
      typeof oauthAccount?.organizationUuid === 'string'
        ? oauthAccount.organizationUuid.trim()
        : '';
    const email =
      (typeof oauthAccount?.emailAddress === 'string'
        ? oauthAccount.emailAddress.trim()
        : '') ||
      statusEmail ||
      null;
    const orgName =
      (typeof oauthAccount?.organizationName === 'string'
        ? oauthAccount.organizationName.trim()
        : '') ||
      statusOrgName ||
      null;

    let rateLimitTier: string | null = null;
    let expiresAtMs: number | null = null;
    try {
      const credsRaw = await fs.readFile(
        path.join(tempProfileDir, '.credentials.json'),
        'utf8'
      );
      const creds = JSON.parse(credsRaw) as Record<string, unknown>;
      const entry =
        (creds.claudeAiOauth as Record<string, unknown> | undefined) ??
        (creds['claude.ai_oauth'] as Record<string, unknown> | undefined);
      if (typeof entry?.rateLimitTier === 'string') {
        rateLimitTier = entry.rateLimitTier.trim() || null;
      }
      if (
        typeof entry?.expiresAt === 'number' &&
        Number.isFinite(entry.expiresAt)
      ) {
        expiresAtMs =
          entry.expiresAt > 1e12
            ? Math.round(entry.expiresAt)
            : Math.round(entry.expiresAt * 1000);
      }
    } catch {
      // optional credentials metadata
    }

    if (!accountUuid && !email) {
      throw new ProviderAccountError(
        'Claude authentication completed without writing account identity to .claude.json',
        400
      );
    }

    const stableIdentityKey = accountUuid
      ? `claude:${accountUuid}:${orgUuid}`
      : `claude:${email?.toLowerCase()}`;

    const reconciled = await this.reconcileProfileDirWithExisting(
      userId,
      CLAUDE_OAUTH_PLUGIN_ID,
      stableIdentityKey,
      tempProfileId,
      tempProfileDir
    );

    const quota = await this.fetchClaudeQuota(
      userId,
      reconciled.profileId,
      accountUuid || undefined
    ).catch(() => ({ ok: false, windows: [] as QuotaWindow[], message: '' }));

    return providerAccountService.upsertOAuthAccount(userId, {
      pluginId: CLAUDE_OAUTH_PLUGIN_ID,
      targetAccountId,
      authType: 'oauth',
      displayName:
        email || orgName || `Claude (${stableIdentityKey.slice(7, 13)})`,
      accessToken: '',
      expiresAtMs,
      identity: {
        stableIdentityKey,
        externalAccountId: accountUuid || null,
        email,
        displayName: email || orgName,
        planName: statusPlan,
      },
      metadata: {
        cliProfile: reconciled.profileId,
        organizationName: orgName,
        rateLimitTier,
      },
      observedWindows: quota.windows,
      successMessage: 'Signed in via Claude Code CLI',
    });
  }

  private async readAntigravityIdentity(profileDir: string): Promise<{
    sub: string | null;
    email: string | null;
    name: string | null;
    expiresAtMs: number | null;
  }> {
    const candidates = [
      path.join(profileDir, 'gemini', 'jetski-standalone-oauth-token'),
      path.join(profileDir, 'gemini', 'oauth_creds.json'),
      path.join(profileDir, 'app', 'jetski-standalone-oauth-token'),
    ];
    for (const filePath of candidates) {
      try {
        const raw = await fs.readFile(filePath, 'utf8');
        const cleaned = raw.startsWith('go-keyring-base64:')
          ? Buffer.from(
              raw.slice('go-keyring-base64:'.length),
              'base64'
            ).toString('utf8')
          : raw;
        const parsed = JSON.parse(cleaned) as Record<string, unknown>;
        const idToken =
          typeof parsed.id_token === 'string' ? parsed.id_token : null;
        const claims = idToken ? decodeJwtClaims(idToken) : null;
        const tokenObj =
          parsed.token && typeof parsed.token === 'object'
            ? (parsed.token as Record<string, unknown>)
            : parsed;
        const sub =
          typeof claims?.sub === 'string' && claims.sub.trim()
            ? claims.sub.trim()
            : typeof parsed.sub === 'string' && parsed.sub.trim()
              ? parsed.sub.trim()
              : null;
        const email =
          (typeof claims?.email === 'string' ? claims.email.trim() : null) ||
          (typeof parsed.id_token_email === 'string'
            ? parsed.id_token_email.trim()
            : null) ||
          (typeof parsed.email === 'string' ? parsed.email.trim() : null);
        const name =
          typeof claims?.name === 'string' && claims.name.trim()
            ? claims.name.trim()
            : null;
        let expiresAtMs: number | null = null;
        if (typeof tokenObj.expiry === 'string') {
          const ms = Date.parse(tokenObj.expiry);
          if (Number.isFinite(ms)) expiresAtMs = ms;
        } else if (typeof tokenObj.expiry_date === 'number') {
          expiresAtMs = tokenObj.expiry_date;
        }
        if (sub || email) {
          return { sub, email, name, expiresAtMs };
        }
      } catch {
        // check next candidate
      }
    }
    return { sub: null, email: null, name: null, expiresAtMs: null };
  }

  private async finalizeAntigravityProfile(
    userId: string,
    tempProfileId: string,
    tempProfileDir: string,
    targetAccountId?: string
  ): Promise<{ account: ProviderAccountView; action: 'created' | 'updated' }> {
    const ident = await this.readAntigravityIdentity(tempProfileDir);
    const stableIdentityKey = ident.sub
      ? `agy:${ident.sub}`
      : ident.email
        ? `agy:${ident.email.toLowerCase()}`
        : `agy:${createHash('sha256').update(tempProfileId).digest('hex').slice(0, 16)}`;

    const reconciled = await this.reconcileProfileDirWithExisting(
      userId,
      ANTIGRAVITY_OAUTH_PLUGIN_ID,
      stableIdentityKey,
      tempProfileId,
      tempProfileDir
    );

    const quota = await this.fetchAntigravityQuota(
      userId,
      reconciled.profileId
    ).catch(() => ({ ok: false, windows: [] as QuotaWindow[], message: '' }));

    return providerAccountService.upsertOAuthAccount(userId, {
      pluginId: ANTIGRAVITY_OAUTH_PLUGIN_ID,
      targetAccountId,
      authType: 'oauth',
      displayName:
        ident.email ||
        ident.name ||
        `Google (${stableIdentityKey.slice(4, 10)})`,
      accessToken: '',
      expiresAtMs: ident.expiresAtMs,
      identity: {
        stableIdentityKey,
        externalAccountId: ident.sub,
        email: ident.email,
        displayName: ident.email || ident.name,
      },
      metadata: {
        cliProfile: reconciled.profileId,
      },
      observedWindows: quota.windows,
      successMessage: 'Signed in via Antigravity CLI (agy)',
    });
  }

  private async finalizeGeminiProfile(
    userId: string,
    tempProfileId: string,
    tempProfileDir: string,
    targetAccountId?: string
  ): Promise<{ account: ProviderAccountView; action: 'created' | 'updated' }> {
    const geminiDir = path.join(tempProfileDir, '.gemini');
    let credsRaw: string;
    try {
      credsRaw = await fs.readFile(
        path.join(geminiDir, 'oauth_creds.json'),
        'utf8'
      );
    } catch {
      throw new ProviderAccountError(
        'Gemini CLI sign-in did not produce oauth_creds.json',
        400
      );
    }

    const creds = JSON.parse(credsRaw) as Record<string, unknown>;
    const claims =
      typeof creds.id_token === 'string'
        ? decodeJwtClaims(creds.id_token)
        : null;
    let activeEmail: string | null =
      typeof claims?.email === 'string' ? claims.email.trim() : null;
    if (!activeEmail) {
      try {
        const ga = JSON.parse(
          await fs.readFile(
            path.join(geminiDir, 'google_accounts.json'),
            'utf8'
          )
        ) as { active?: unknown };
        if (typeof ga.active === 'string' && ga.active.trim()) {
          activeEmail = ga.active.trim();
        }
      } catch {
        // optional
      }
    }
    const sub =
      typeof claims?.sub === 'string' && claims.sub.trim()
        ? claims.sub.trim()
        : null;
    const expiresAtMs =
      typeof creds.expiry_date === 'number' &&
      Number.isFinite(creds.expiry_date)
        ? creds.expiry_date
        : null;

    const stableIdentityKey = sub
      ? `gemini:${sub}`
      : activeEmail
        ? `gemini:${activeEmail.toLowerCase()}`
        : `gemini:${createHash('sha256').update(credsRaw).digest('hex').slice(0, 16)}`;

    const reconciled = await this.reconcileProfileDirWithExisting(
      userId,
      GEMINI_OAUTH_PLUGIN_ID,
      stableIdentityKey,
      tempProfileId,
      tempProfileDir
    );

    return providerAccountService.upsertOAuthAccount(userId, {
      pluginId: GEMINI_OAUTH_PLUGIN_ID,
      targetAccountId,
      authType: 'oauth',
      displayName: activeEmail || 'Gemini CLI Account',
      accessToken: '',
      expiresAtMs,
      identity: {
        stableIdentityKey,
        externalAccountId: sub,
        email: activeEmail,
        displayName: activeEmail || 'Gemini CLI Account',
      },
      metadata: {
        cliProfile: reconciled.profileId,
      },
      successMessage: 'Signed in via Gemini CLI',
    });
  }

  private async finalizeQoderProfile(
    userId: string,
    region: 'global' | 'mainland-cn',
    tempProfileId: string,
    tempProfileDir: string,
    targetAccountId?: string
  ): Promise<{ account: ProviderAccountView; action: 'created' | 'updated' }> {
    const key: CliBinaryKey = region === 'mainland-cn' ? 'qodercn' : 'qoder';
    const bin = resolveCliBinary(key);
    if (!bin) {
      throw new ProviderAccountError(`Qoder CLI (\`${key}\`) not found`, 400);
    }

    const res = await runCliCapture(
      bin,
      ['status', '--output', 'json'],
      buildQoderCleanEnv(tempProfileDir, region, true),
      15_000
    );
    const statusObj = extractFirstJsonObject(res.stdout);
    if (!statusObj || statusObj.logged_in !== true) {
      throw new ProviderAccountError(
        'Qoder status reported not logged in after sign-in.',
        400
      );
    }
    const email =
      typeof statusObj.email === 'string' && statusObj.email.trim()
        ? statusObj.email.trim()
        : null;
    const username =
      typeof statusObj.username === 'string' && statusObj.username.trim()
        ? statusObj.username.trim()
        : null;
    const plan =
      typeof statusObj.plan === 'string' && statusObj.plan.trim()
        ? statusObj.plan.trim()
        : null;
    const orgId =
      typeof statusObj.org_id === 'string' && statusObj.org_id.trim()
        ? statusObj.org_id.trim()
        : null;

    const stableIdentityKey = `qoder:${region}:${(email || username || orgId || tempProfileId).toLowerCase()}`;
    const reconciled = await this.reconcileProfileDirWithExisting(
      userId,
      QODER_OAUTH_PLUGIN_ID,
      stableIdentityKey,
      tempProfileId,
      tempProfileDir
    );

    return providerAccountService.upsertOAuthAccount(userId, {
      pluginId: QODER_OAUTH_PLUGIN_ID,
      targetAccountId,
      authType: 'oauth',
      displayName: email || username || `Qoder (${region})`,
      accessToken: '',
      expiresAtMs: null,
      identity: {
        stableIdentityKey,
        externalAccountId: orgId || username,
        email,
        displayName: email || username,
        planName: plan,
      },
      metadata: {
        cliProfile: reconciled.profileId,
        oauthRegion: region,
      },
      successMessage: `Signed in via Qoder (${region})`,
    });
  }

  async importLocalAccount(
    userId: string,
    pluginId: string,
    options: { region?: 'mainland-cn' | 'global' } = {}
  ): Promise<{ account: ProviderAccountView; action: 'created' | 'updated' }> {
    if (pluginId === CLAUDE_OAUTH_PLUGIN_ID) {
      const local = this.localClaudePaths();
      if (!fsSync.existsSync(local.configFile)) {
        throw new ProviderAccountError(
          'Local Claude Code session (.claude.json) was not found.',
          404
        );
      }
      const { profileId, profileDir } = await ensureProfileDir(
        CLAUDE_OAUTH_PLUGIN_ID,
        userId
      );
      await copyFileIfExists(
        local.configFile,
        path.join(profileDir, '.claude.json')
      );
      await copyFileIfExists(
        local.credsFile,
        path.join(profileDir, '.credentials.json')
      );
      try {
        return await this.finalizeClaudeProfile(userId, profileId, profileDir);
      } catch (err) {
        await cleanupProfileDir(CLAUDE_OAUTH_PLUGIN_ID, userId, profileId);
        throw err;
      }
    }

    if (pluginId === ANTIGRAVITY_OAUTH_PLUGIN_ID) {
      const tokenFile =
        process.env.AGY_LOCAL_TOKEN_FILE?.trim() ||
        path.join(os.homedir(), '.gemini', 'jetski-standalone-oauth-token');
      if (!fsSync.existsSync(tokenFile)) {
        throw new ProviderAccountError(
          'Local Antigravity file token (jetski-standalone-oauth-token) was not found.',
          404
        );
      }
      const { profileId, profileDir } = await ensureProfileDir(
        ANTIGRAVITY_OAUTH_PLUGIN_ID,
        userId
      );
      await copyFileIfExists(
        tokenFile,
        path.join(profileDir, 'gemini', 'jetski-standalone-oauth-token')
      );
      await fs.mkdir(path.join(profileDir, 'app'), {
        recursive: true,
        mode: 0o700,
      });
      try {
        return await this.finalizeAntigravityProfile(
          userId,
          profileId,
          profileDir
        );
      } catch (err) {
        await cleanupProfileDir(ANTIGRAVITY_OAUTH_PLUGIN_ID, userId, profileId);
        throw err;
      }
    }

    if (pluginId === GEMINI_OAUTH_PLUGIN_ID) {
      const localDir = this.localGeminiDir();
      if (!fsSync.existsSync(path.join(localDir, 'oauth_creds.json'))) {
        throw new ProviderAccountError(
          'Local Gemini CLI session (~/.gemini/oauth_creds.json) was not found.',
          404
        );
      }
      const { profileId, profileDir } = await ensureProfileDir(
        GEMINI_OAUTH_PLUGIN_ID,
        userId
      );
      await copyFileIfExists(
        path.join(localDir, 'oauth_creds.json'),
        path.join(profileDir, '.gemini', 'oauth_creds.json')
      );
      await copyFileIfExists(
        path.join(localDir, 'google_accounts.json'),
        path.join(profileDir, '.gemini', 'google_accounts.json')
      );
      try {
        return await this.finalizeGeminiProfile(userId, profileId, profileDir);
      } catch (err) {
        await cleanupProfileDir(GEMINI_OAUTH_PLUGIN_ID, userId, profileId);
        throw err;
      }
    }

    if (pluginId === QODER_OAUTH_PLUGIN_ID) {
      const region = options.region || 'global';
      const localDir = this.localQoderDir(region);
      const { profileId, profileDir } = await ensureProfileDir(
        QODER_OAUTH_PLUGIN_ID,
        userId
      );
      const copied = await copyDirIfExists(
        path.join(localDir, '.auth'),
        path.join(profileDir, '.auth')
      );
      if (!copied) {
        await cleanupProfileDir(QODER_OAUTH_PLUGIN_ID, userId, profileId);
        throw new ProviderAccountError(
          `Local Qoder session (.auth) was not found in ${localDir}.`,
          404
        );
      }
      try {
        return await this.finalizeQoderProfile(
          userId,
          region,
          profileId,
          profileDir
        );
      } catch (err) {
        await cleanupProfileDir(QODER_OAUTH_PLUGIN_ID, userId, profileId);
        throw err;
      }
    }

    throw new ProviderAccountError(
      `Local import is not supported for ${pluginId}`,
      400
    );
  }

  async fetchClaudeQuota(
    userId: string,
    profileId: string,
    expectedAccountUuid?: string
  ): Promise<{ ok: boolean; windows: QuotaWindow[]; message: string }> {
    const profileDir = resolveIsolatedProfileDir(
      CLAUDE_OAUTH_PLUGIN_ID,
      userId,
      profileId
    );
    const cacheKey = `${CLAUDE_OAUTH_PLUGIN_ID}:${profileDir}`;
    const readCache = async (): Promise<QuotaWindow[] | null> => {
      try {
        const raw = await fs.readFile(
          path.join(profileDir, '.claude.json'),
          'utf8'
        );
        const doc = JSON.parse(raw) as {
          cachedUsageUtilization?: {
            accountUuid?: unknown;
            fetchedAtMs?: unknown;
            utilization?: unknown;
          };
        };
        const cached = doc.cachedUsageUtilization;
        if (!cached || typeof cached !== 'object') return null;
        if (
          expectedAccountUuid &&
          typeof cached.accountUuid === 'string' &&
          cached.accountUuid !== expectedAccountUuid
        ) {
          return null;
        }
        const parsed = parseClaudeUsagePayload(cached.utilization);
        return parsed.windows.length > 0 ? parsed.windows : null;
      } catch {
        return null;
      }
    };

    const lastRun = quotaCooldownByProfile.get(cacheKey);
    const bin = resolveCliBinary('claude');
    if (bin && (!lastRun || Date.now() - lastRun >= QUOTA_COOLDOWN_MS)) {
      quotaCooldownByProfile.set(cacheKey, Date.now());
      const res = await runCliCapture(
        bin,
        [
          '-p',
          '/usage',
          '--output-format',
          'json',
          '--tools',
          '',
          '--strict-mcp-config',
          '--setting-sources',
          '',
          '--no-session-persistence',
        ],
        buildClaudeCleanEnv(profileDir),
        45_000
      );
      const stdoutObj = extractFirstJsonObject(res.stdout);
      if (stdoutObj) {
        const direct = parseClaudeUsagePayload(stdoutObj).windows;
        if (direct.length > 0) {
          return {
            ok: true,
            windows: direct,
            message: 'Claude quota verified',
          };
        }
      }
    }

    const cachedWindows = await readCache();
    if (cachedWindows && cachedWindows.length > 0) {
      return {
        ok: true,
        windows: cachedWindows,
        message: 'Claude quota verified',
      };
    }

    return {
      ok:
        Boolean(bin) ||
        fsSync.existsSync(path.join(profileDir, '.claude.json')),
      windows: [],
      message: bin ? 'Connected via Claude Code CLI' : 'Claude profile stored',
    };
  }

  async fetchAntigravityQuota(
    userId: string,
    profileId: string
  ): Promise<{ ok: boolean; windows: QuotaWindow[]; message: string }> {
    const profileDir = resolveIsolatedProfileDir(
      ANTIGRAVITY_OAUTH_PLUGIN_ID,
      userId,
      profileId
    );
    const bin = resolveCliBinary('agy');
    if (!bin) {
      return {
        ok: fsSync.existsSync(profileDir),
        windows: [],
        message: 'Antigravity CLI not found in runtime; using stored profile',
      };
    }
    const { env, geminiDir, appDataDir } = buildAgyIsolatedEnv(profileDir);
    const res = await runCliCapture(
      bin,
      [
        '-p',
        '/usage',
        '--output-format',
        'json',
        '--gemini-dir',
        geminiDir,
        '--app-data-dir',
        appDataDir,
      ],
      env,
      30_000
    );
    const parsedObj = extractFirstJsonObject(res.stdout);
    const windows = parsedObj ? parseAgyUsagePayload(parsedObj).windows : [];
    if (res.code !== 0 && windows.length === 0) {
      logger.warn(
        `Antigravity /usage check exited ${String(res.code)}: ${redactSensitiveError(res.stderr || res.stdout)}`
      );
      return {
        ok: false,
        windows: [],
        message: 'Antigravity CLI session check failed; try signing in again',
      };
    }
    return {
      ok: true,
      windows,
      message:
        windows.length > 0
          ? 'Antigravity quota verified'
          : 'Connected via Antigravity CLI',
    };
  }

  async checkCliAccountHealth(
    pluginId: string,
    userId: string,
    profileId: string,
    region: 'global' | 'mainland-cn' = 'global',
    expectedExternalAccountId?: string | null
  ): Promise<{
    ok: boolean;
    expired: boolean;
    windows: QuotaWindow[];
    planName?: string | null;
    message: string;
  }> {
    if (pluginId === CLAUDE_OAUTH_PLUGIN_ID) {
      const q = await this.fetchClaudeQuota(
        userId,
        profileId,
        expectedExternalAccountId ?? undefined
      );
      return {
        ok: q.ok,
        expired: false,
        windows: q.windows,
        message: q.message,
      };
    }
    if (pluginId === ANTIGRAVITY_OAUTH_PLUGIN_ID) {
      const q = await this.fetchAntigravityQuota(userId, profileId);
      return {
        ok: q.ok,
        expired: !q.ok,
        windows: q.windows,
        message: q.message,
      };
    }
    if (pluginId === GEMINI_OAUTH_PLUGIN_ID) {
      const profileDir = resolveIsolatedProfileDir(pluginId, userId, profileId);
      const exists = fsSync.existsSync(
        path.join(profileDir, '.gemini', 'oauth_creds.json')
      );
      return {
        ok: exists,
        expired: !exists,
        windows: [],
        message: exists
          ? 'Connected via Gemini CLI profile'
          : 'Gemini CLI credentials missing',
      };
    }
    if (pluginId === QODER_OAUTH_PLUGIN_ID) {
      const profileDir = resolveIsolatedProfileDir(pluginId, userId, profileId);
      const key: CliBinaryKey = region === 'mainland-cn' ? 'qodercn' : 'qoder';
      const bin = resolveCliBinary(key);
      if (!bin) {
        const exists = fsSync.existsSync(path.join(profileDir, '.auth'));
        return {
          ok: exists,
          expired: false,
          windows: [],
          message: exists
            ? 'Qoder profile stored'
            : 'Qoder credentials missing',
        };
      }
      const res = await runCliCapture(
        bin,
        ['status', '--output', 'json'],
        buildQoderCleanEnv(profileDir, region, true),
        15_000
      );
      const obj = extractFirstJsonObject(res.stdout);
      const loggedIn = obj?.logged_in === true;
      return {
        ok: loggedIn,
        expired: !loggedIn,
        windows: [],
        planName: typeof obj?.plan === 'string' ? obj.plan : null,
        message: loggedIn
          ? 'Connected via Qoder CLI'
          : 'Qoder CLI reported signed out',
      };
    }
    return {
      ok: false,
      expired: false,
      windows: [],
      message: 'Unsupported CLI profile check',
    };
  }

  shutdown(): void {
    for (const session of this.sessions.values()) {
      this.terminateSessionProcess(session);
    }
    this.sessions.clear();
  }
}

export const cliOAuthService = new CliOAuthService();
export default cliOAuthService;

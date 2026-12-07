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

import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { promisify } from 'node:util';
import type { CliInstallJobStage, CliInstallJobView } from '../types/index.js';
import { createLogger } from '../utils/logger.js';
import { redactSensitiveError } from '../utils/secretRedaction.js';
import {
  type CliBinaryKey,
  resolveCliBinary,
  resolveCliToolsBaseDir,
  resolveManagedCliDir,
  spawnCliProcess,
} from './cliOAuthService.js';
import {
  ANTIGRAVITY_OAUTH_PLUGIN_ID,
  CLAUDE_OAUTH_PLUGIN_ID,
  CODEBUDDY_OAUTH_PLUGIN_ID,
  GEMINI_OAUTH_PLUGIN_ID,
  QODER_OAUTH_PLUGIN_ID,
} from './oauthProviderAdapters.js';
import { ProviderAccountError } from './providerAccountService.js';
import { recordAuditEvent } from './securityAuditService.js';

const execFileAsync = promisify(execFile);
const logger = createLogger('services:cli-installer');

const MAX_ARTIFACT_BYTES = 512 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 240_000;
const METADATA_TIMEOUT_MS = 20_000;
const JOB_RETENTION_MS = 30 * 60 * 1000;
const MAX_NPM_PACKAGES = 64;
const MAX_REDIRECT_HOPS = 5;

const SAFE_SEMVER_RE = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.-]+)?$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;
const SHA512_HEX_RE = /^[a-f0-9]{128}$/i;
const SHA1_HEX_RE = /^[a-f0-9]{40}$/i;

const AGY_HOSTS = [
  'antigravity-cli-auto-updater-974169037036.us-central1.run.app',
  'storage.googleapis.com',
] as const;

const CLAUDE_HOSTS = ['downloads.claude.ai', 'storage.googleapis.com'] as const;

const QODER_HOSTS = [
  'qoder-ide.oss-accelerate.aliyuncs.com',
  'static.qoder.com.cn',
] as const;

const NPM_HOSTS = ['registry.npmjs.org'] as const;

export interface CliInstallerTestOverrides {
  agyManifestBaseUrl?: string;
  claudeReleasesBaseUrl?: string;
  qoderBaseUrl?: string;
  qoderCnBaseUrl?: string;
  npmRegistryBaseUrl?: string;
  allowedTestOrigins?: string[];
  platform?: {
    platform?: NodeJS.Platform;
    arch?: string;
    isMusl?: boolean;
  };
}

let testOverrides: CliInstallerTestOverrides | null = null;

/**
 * Test-only hook allowing automated suites to inject local HTTP fixture
 * servers and synthetic host OS/arch detection without touching the network.
 */
export function _setTestInstallerOverrides(
  overrides: CliInstallerTestOverrides | null
): void {
  testOverrides = overrides;
}

export function isCliAutoInstallEnabled(): boolean {
  return process.env.CLI_AUTO_INSTALL_ENABLED !== 'false';
}

export function isPluginCliInstallable(pluginId: string): boolean {
  return (
    pluginId === ANTIGRAVITY_OAUTH_PLUGIN_ID ||
    pluginId === CLAUDE_OAUTH_PLUGIN_ID ||
    pluginId === GEMINI_OAUTH_PLUGIN_ID ||
    pluginId === QODER_OAUTH_PLUGIN_ID ||
    pluginId === CODEBUDDY_OAUTH_PLUGIN_ID
  );
}

export function resolveCliKeyForPlugin(
  pluginId: string,
  region?: 'global' | 'mainland-cn'
): CliBinaryKey | null {
  if (pluginId === ANTIGRAVITY_OAUTH_PLUGIN_ID) return 'agy';
  if (pluginId === CLAUDE_OAUTH_PLUGIN_ID) return 'claude';
  if (pluginId === GEMINI_OAUTH_PLUGIN_ID) return 'gemini';
  if (pluginId === QODER_OAUTH_PLUGIN_ID) {
    return region === 'mainland-cn' ? 'qodercn' : 'qoder';
  }
  if (pluginId === CODEBUDDY_OAUTH_PLUGIN_ID) return 'codebuddy';
  return null;
}

export interface DetectedRuntimePlatform {
  os: 'linux' | 'darwin' | 'win32';
  arch: 'amd64' | 'arm64';
  isMusl: boolean;
  agyPlatform: string;
  claudePlatform: string;
  qoderOs: 'linux' | 'darwin' | 'windows';
  qoderArchCandidates: string[];
}

function detectLinuxMusl(): boolean {
  if (
    fsSync.existsSync('/lib/libc.musl-x86_64.so.1') ||
    fsSync.existsSync('/lib/libc.musl-aarch64.so.1') ||
    fsSync.existsSync('/lib/ld-musl-x86_64.so.1') ||
    fsSync.existsSync('/lib/ld-musl-aarch64.so.1')
  ) {
    return true;
  }
  try {
    const report = process.report?.getReport() as
      { header?: { glibcVersionRuntime?: string } } | undefined;
    if (report?.header && !report.header.glibcVersionRuntime) {
      return true;
    }
  } catch {
    // ignore report fallback failures
  }
  return false;
}

export function detectRuntimePlatform(opts?: {
  platform?: NodeJS.Platform;
  arch?: string;
  isMusl?: boolean;
}): DetectedRuntimePlatform {
  const effective = opts ?? testOverrides?.platform;
  const plat = effective?.platform ?? process.platform;
  const rawArch = effective?.arch ?? process.arch;

  let os: 'linux' | 'darwin' | 'win32';
  if (plat === 'linux' || plat === 'darwin' || plat === 'win32') {
    os = plat;
  } else {
    throw new ProviderAccountError(
      `Automatic CLI installation is not supported on OS "${plat}".`,
      400
    );
  }

  let arch: 'amd64' | 'arm64';
  if (rawArch === 'x64' || rawArch === 'amd64') {
    arch = 'amd64';
  } else if (rawArch === 'arm64' || rawArch === 'aarch64') {
    arch = 'arm64';
  } else {
    throw new ProviderAccountError(
      `Automatic CLI installation is not supported on CPU architecture "${rawArch}".`,
      400
    );
  }

  const isMusl =
    os === 'linux' ? (effective?.isMusl ?? detectLinuxMusl()) : false;

  const claudeArch = arch === 'amd64' ? 'x64' : 'arm64';
  const agyPlatform =
    os === 'win32'
      ? 'windows_amd64'
      : os === 'darwin'
        ? `darwin_${arch}`
        : isMusl
          ? `linux_${arch}_musl`
          : `linux_${arch}`;

  const claudePlatform =
    os === 'win32'
      ? `win32-${claudeArch}`
      : os === 'darwin'
        ? `darwin-${claudeArch}`
        : isMusl
          ? `linux-${claudeArch}-musl`
          : `linux-${claudeArch}`;

  const qoderOs: 'linux' | 'darwin' | 'windows' =
    os === 'win32' ? 'windows' : os;
  const qoderArchCandidates =
    os === 'linux' && isMusl ? [`${arch}-musl`, arch] : [arch];

  return {
    os,
    arch,
    isMusl,
    agyPlatform,
    claudePlatform,
    qoderOs,
    qoderArchCandidates,
  };
}

function getAllowedTestOrigins(): string[] {
  return testOverrides?.allowedTestOrigins ?? [];
}

export function assertAllowedDownloadUrl(
  rawUrl: string,
  allowedHosts: readonly string[]
): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new ProviderAccountError(
      `Invalid CLI installer download URL: ${rawUrl}`,
      400
    );
  }

  if (parsed.username || parsed.password) {
    throw new ProviderAccountError(
      'Installer URL must not include embedded credentials.',
      400
    );
  }

  const testOrigins = getAllowedTestOrigins();
  if (
    parsed.protocol === 'http:' &&
    (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost') &&
    testOrigins.includes(parsed.origin)
  ) {
    return parsed;
  }

  if (parsed.protocol !== 'https:') {
    throw new ProviderAccountError(
      `Blocked non-HTTPS installer URL: ${parsed.origin}`,
      400
    );
  }

  const normalizedHost = parsed.hostname.toLowerCase();
  if (!allowedHosts.some(host => host.toLowerCase() === normalizedHost)) {
    throw new ProviderAccountError(
      `Blocked untrusted installer host: ${parsed.hostname}`,
      400
    );
  }

  return parsed;
}

async function fetchWithValidatedRedirects(
  rawUrl: string,
  allowedHosts: readonly string[],
  timeoutMs: number
): Promise<Response> {
  let currentUrl = assertAllowedDownloadUrl(rawUrl, allowedHosts).toString();
  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
    const response = await fetch(currentUrl, {
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        'User-Agent': 'Libre-WebUI-CLI-Installer/1.0',
      },
    });
    if (
      response.status >= 300 &&
      response.status < 400 &&
      response.headers.get('location')
    ) {
      const nextUrl = new URL(
        response.headers.get('location')!,
        currentUrl
      ).toString();
      currentUrl = assertAllowedDownloadUrl(nextUrl, allowedHosts).toString();
      continue;
    }
    return response;
  }
  throw new ProviderAccountError(
    'Too many redirects while fetching CLI installer artifact.',
    502
  );
}

async function fetchJsonValidated<T>(
  rawUrl: string,
  allowedHosts: readonly string[]
): Promise<T> {
  const response = await fetchWithValidatedRedirects(
    rawUrl,
    allowedHosts,
    METADATA_TIMEOUT_MS
  );
  if (!response.ok) {
    throw new ProviderAccountError(
      `Failed to fetch release metadata (${response.status} ${response.statusText})`,
      502
    );
  }
  return (await response.json()) as T;
}

async function fetchTextValidated(
  rawUrl: string,
  allowedHosts: readonly string[]
): Promise<string> {
  const response = await fetchWithValidatedRedirects(
    rawUrl,
    allowedHosts,
    METADATA_TIMEOUT_MS
  );
  if (!response.ok) {
    throw new ProviderAccountError(
      `Failed to fetch release version metadata (${response.status} ${response.statusText})`,
      502
    );
  }
  return await response.text();
}

interface HashExpectation {
  algorithm: 'sha512' | 'sha256' | 'sha1';
  expectedDigest: string;
  encoding: 'hex' | 'base64';
}

async function downloadFileWithDigest(
  rawUrl: string,
  allowedHosts: readonly string[],
  destPath: string,
  checksum: HashExpectation,
  onProgress?: (percent: number | null) => void
): Promise<void> {
  const response = await fetchWithValidatedRedirects(
    rawUrl,
    allowedHosts,
    DOWNLOAD_TIMEOUT_MS
  );
  if (!response.ok || !response.body) {
    throw new ProviderAccountError(
      `Failed to download CLI artifact (${response.status} ${response.statusText})`,
      502
    );
  }

  const contentLengthRaw = response.headers.get('content-length');
  const totalBytes = contentLengthRaw ? Number(contentLengthRaw) : NaN;
  const knownTotal =
    Number.isFinite(totalBytes) && totalBytes > 0 ? totalBytes : null;
  if (knownTotal && knownTotal > MAX_ARTIFACT_BYTES) {
    throw new ProviderAccountError(
      'CLI download exceeds maximum permitted artifact size.',
      400
    );
  }

  await fs.mkdir(path.dirname(destPath), { recursive: true, mode: 0o700 });
  const hash = createHash(checksum.algorithm);
  const fileStream = fsSync.createWriteStream(destPath, { mode: 0o700 });
  const nodeStream = Readable.fromWeb(
    response.body as import('node:stream/web').ReadableStream<Uint8Array>
  );

  let receivedBytes = 0;
  let lastReportedPercent = -1;

  try {
    await new Promise<void>((resolve, reject) => {
      nodeStream.on('data', (chunk: Buffer) => {
        receivedBytes += chunk.length;
        if (receivedBytes > MAX_ARTIFACT_BYTES) {
          nodeStream.destroy(
            new ProviderAccountError(
              'CLI download exceeded maximum permitted artifact size.',
              400
            )
          );
          return;
        }
        hash.update(chunk);
        if (knownTotal && onProgress) {
          const pct = Math.min(
            99,
            Math.max(0, Math.floor((receivedBytes / knownTotal) * 100))
          );
          if (pct !== lastReportedPercent) {
            lastReportedPercent = pct;
            onProgress(pct);
          }
        }
      });

      nodeStream.on('error', reject);
      fileStream.on('error', reject);
      fileStream.on('finish', () => resolve());
      nodeStream.pipe(fileStream);
    });
  } catch (error) {
    await fs.rm(destPath, { force: true }).catch(() => {});
    throw error;
  }

  const actualDigest = hash.digest(checksum.encoding);
  const normalizedExpected =
    checksum.encoding === 'hex'
      ? checksum.expectedDigest.toLowerCase()
      : checksum.expectedDigest;
  const normalizedActual =
    checksum.encoding === 'hex' ? actualDigest.toLowerCase() : actualDigest;

  if (normalizedActual !== normalizedExpected) {
    await fs.rm(destPath, { force: true }).catch(() => {});
    throw new ProviderAccountError(
      `Checksum verification failed for downloaded CLI artifact (${checksum.algorithm}).`,
      502
    );
  }
  onProgress?.(100);
}

function validateArchiveEntryPath(entry: string): void {
  const normalized = entry.replace(/\\/g, '/').trim();
  if (!normalized) return;
  if (normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) {
    throw new ProviderAccountError(
      `Blocked unsafe archive entry path: ${entry}`,
      400
    );
  }
  const segments = normalized.split('/');
  if (segments.includes('..')) {
    throw new ProviderAccountError(
      `Blocked archive traversal entry: ${entry}`,
      400
    );
  }
}

function resolveTarExecutable(): string {
  if (process.platform === 'win32') {
    const systemTar = path.join(
      process.env.SystemRoot || 'C:\\Windows',
      'System32',
      'tar.exe'
    );
    return fsSync.existsSync(systemTar) ? systemTar : 'tar';
  }
  for (const candidate of ['/bin/tar', '/usr/bin/tar']) {
    if (fsSync.existsSync(candidate)) return candidate;
  }
  return 'tar';
}

export async function extractTarGzSafely(
  archivePath: string,
  destDir: string
): Promise<void> {
  const tarBin = resolveTarExecutable();
  const { stdout: listing } = await execFileAsync(
    tarBin,
    ['-tzf', archivePath],
    {
      shell: false,
      timeout: 30_000,
      maxBuffer: 16 * 1024 * 1024,
    }
  );

  const entries = listing
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean);
  if (entries.length === 0) {
    throw new ProviderAccountError('Downloaded tar.gz archive is empty.', 502);
  }
  for (const entry of entries) {
    validateArchiveEntryPath(entry);
  }

  await fs.mkdir(destDir, { recursive: true, mode: 0o700 });
  await execFileAsync(tarBin, ['-xzf', archivePath, '-C', destDir], {
    shell: false,
    timeout: 60_000,
    maxBuffer: 16 * 1024 * 1024,
  });
}

async function extractZipSafely(
  archivePath: string,
  destDir: string
): Promise<void> {
  if (process.platform === 'win32') {
    await fs.mkdir(destDir, { recursive: true, mode: 0o700 });
    await execFileAsync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        'param($src,$dst) Add-Type -AssemblyName System.IO.Compression.FileSystem; $zip=[System.IO.Compression.ZipFile]::OpenRead($src); try { foreach ($e in $zip.Entries) { if ($e.FullName -match "(^|[\\\\/])\\.\\.([\\\\/]|$)" -or [System.IO.Path]::IsPathRooted($e.FullName)) { throw "Unsafe zip entry" } } } finally { $zip.Dispose() }; Expand-Archive -LiteralPath $src -DestinationPath $dst -Force',
        archivePath,
        destDir,
      ],
      { shell: false, timeout: 60_000 }
    );
    return;
  }
  await fs.mkdir(destDir, { recursive: true, mode: 0o700 });
  await execFileAsync('unzip', ['-q', '-o', archivePath, '-d', destDir], {
    shell: false,
    timeout: 60_000,
  });
}

async function findExtractedFileByNames(
  rootDir: string,
  candidateNames: readonly string[]
): Promise<string | null> {
  const lowerNames = candidateNames.map(n => n.toLowerCase());
  const queue: string[] = [rootDir];
  while (queue.length > 0) {
    const current = queue.shift()!;
    const entries = await fs.readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        queue.push(fullPath);
        continue;
      }
      if (entry.isFile() && lowerNames.includes(entry.name.toLowerCase())) {
        return fullPath;
      }
    }
  }
  return null;
}

async function smokeCheckBinary(binaryPath: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    let stderr = '';
    let settled = false;
    const child = spawnCliProcess(binaryPath, ['--version'], {
      env: { ...process.env, NO_COLOR: '1' },
      cwd: path.dirname(binaryPath),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill();
      } catch {
        // ignore
      }
      resolve();
    }, 10_000);

    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < 4096) stderr += chunk.toString('utf8');
    });

    child.on('error', err => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(
        new ProviderAccountError(
          `Installed CLI binary failed runtime launch check: ${err.message}`,
          500
        )
      );
    });

    child.on('close', code => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (
        code === 126 ||
        code === 127 ||
        /error loading shared library|cannot execute binary file|not found.*ld-/i.test(
          stderr
        )
      ) {
        reject(
          new ProviderAccountError(
            `Installed CLI binary could not run in this runtime (${stderr.trim() || `exit ${code}`}).`,
            500
          )
        );
        return;
      }
      resolve();
    });
  });
}

async function promoteStagedDirectory(
  stagingDir: string,
  targetDir: string
): Promise<void> {
  await fs.mkdir(path.dirname(targetDir), { recursive: true, mode: 0o755 });
  await fs.rm(targetDir, { recursive: true, force: true });
  try {
    await fs.rename(stagingDir, targetDir);
  } catch {
    await fs.cp(stagingDir, targetDir, { recursive: true, force: true });
    await fs.rm(stagingDir, { recursive: true, force: true });
  }
}

function parseSemverTuple(raw: string): [number, number, number] | null {
  const m = raw
    .trim()
    .replace(/^v/, '')
    .match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function compareSemver(a: string, b: string): number {
  const pa = parseSemverTuple(a);
  const pb = parseSemverTuple(b);
  if (!pa || !pb) return a.localeCompare(b);
  for (let i = 0; i < 3; i++) {
    if (pa[i]! !== pb[i]!) return pa[i]! - pb[i]!;
  }
  // Prefer stable over prerelease when major.minor.patch match
  const aPre = a.includes('-');
  const bPre = b.includes('-');
  if (aPre !== bPre) return aPre ? -1 : 1;
  return 0;
}

function satisfiesSimpleComparator(version: string, comp: string): boolean {
  const v = parseSemverTuple(version);
  if (!v) return false;
  const trimmed = comp.trim();
  if (!trimmed || trimmed === '*' || trimmed === 'latest') return true;
  if (trimmed.startsWith('^')) {
    const t = parseSemverTuple(trimmed.slice(1));
    if (!t) return false;
    if (compareSemver(version, trimmed.slice(1)) < 0) return false;
    if (t[0] > 0) return v[0] === t[0];
    if (t[1] > 0) return v[0] === 0 && v[1] === t[1];
    return v[0] === 0 && v[1] === 0 && v[2] === t[2];
  }
  if (trimmed.startsWith('~')) {
    const t = parseSemverTuple(trimmed.slice(1));
    if (!t) return false;
    return (
      v[0] === t[0] &&
      v[1] === t[1] &&
      compareSemver(version, trimmed.slice(1)) >= 0
    );
  }
  if (trimmed.startsWith('>=')) {
    return compareSemver(version, trimmed.slice(2)) >= 0;
  }
  if (trimmed.startsWith('<=')) {
    return compareSemver(version, trimmed.slice(2)) <= 0;
  }
  if (trimmed.startsWith('>')) {
    return compareSemver(version, trimmed.slice(1)) > 0;
  }
  if (trimmed.startsWith('<')) {
    return compareSemver(version, trimmed.slice(1)) < 0;
  }
  const clean = trimmed.replace(/^=/, '');
  const exact = parseSemverTuple(clean);
  if (!exact) return false;
  return v[0] === exact[0] && v[1] === exact[1] && v[2] === exact[2];
}

function satisfiesRange(version: string, range: string): boolean {
  const branches = range
    .split('||')
    .map(part => part.trim())
    .filter(Boolean);
  if (branches.length === 0) return true;
  return branches.some(branch =>
    branch
      .split(/\s+/)
      .filter(Boolean)
      .every(comp => satisfiesSimpleComparator(version, comp))
  );
}

interface NpmDistMeta {
  tarball?: string;
  integrity?: string;
  shasum?: string;
}

interface NpmVersionMeta {
  version?: string;
  dist?: NpmDistMeta;
  dependencies?: Record<string, string>;
}

interface NpmPackument {
  'dist-tags'?: Record<string, string>;
  versions?: Record<string, NpmVersionMeta>;
}

function checksumFromNpmDist(dist: NpmDistMeta | undefined): HashExpectation {
  const integrity = dist?.integrity?.trim();
  if (integrity && integrity.startsWith('sha512-')) {
    return {
      algorithm: 'sha512',
      expectedDigest: integrity.slice('sha512-'.length),
      encoding: 'base64',
    };
  }
  if (integrity && integrity.startsWith('sha256-')) {
    return {
      algorithm: 'sha256',
      expectedDigest: integrity.slice('sha256-'.length),
      encoding: 'base64',
    };
  }
  const shasum = dist?.shasum?.trim();
  if (shasum && SHA1_HEX_RE.test(shasum)) {
    return {
      algorithm: 'sha1',
      expectedDigest: shasum,
      encoding: 'hex',
    };
  }
  throw new ProviderAccountError(
    'NPM package metadata did not contain a valid integrity checksum.',
    502
  );
}

class CliInstallerService {
  private readonly jobsByKey = new Map<CliBinaryKey, CliInstallJobView>();

  private cleanupOldJobs(now = Date.now()): void {
    for (const [key, job] of this.jobsByKey.entries()) {
      if (
        job.status !== 'running' &&
        job.completedAt &&
        job.completedAt + JOB_RETENTION_MS <= now
      ) {
        this.jobsByKey.delete(key);
      }
    }
  }

  getInstallStatus(
    pluginId: string,
    region: 'global' | 'mainland-cn' = 'global'
  ): CliInstallJobView | null {
    this.cleanupOldJobs();
    const key = resolveCliKeyForPlugin(pluginId, region);
    if (!key) return null;
    const job = this.jobsByKey.get(key);
    return job ? { ...job } : null;
  }

  private updateJob(
    key: CliBinaryKey,
    patch: Partial<CliInstallJobView> & { stage?: CliInstallJobStage }
  ): CliInstallJobView | null {
    const existing = this.jobsByKey.get(key);
    if (!existing) return null;
    const next: CliInstallJobView = {
      ...existing,
      ...patch,
      updatedAt: Date.now(),
    };
    this.jobsByKey.set(key, next);
    return next;
  }

  async startInstall(
    userId: string,
    pluginId: string,
    options: { region?: 'global' | 'mainland-cn' } = {}
  ): Promise<CliInstallJobView> {
    this.cleanupOldJobs();

    if (!isCliAutoInstallEnabled()) {
      throw new ProviderAccountError(
        'Automatic CLI installation is disabled by server policy (CLI_AUTO_INSTALL_ENABLED=false).',
        403
      );
    }

    const region = options.region === 'mainland-cn' ? 'mainland-cn' : 'global';
    const key = resolveCliKeyForPlugin(pluginId, region);
    if (!key) {
      throw new ProviderAccountError(
        `Plugin ${pluginId} does not support automatic CLI installation.`,
        400
      );
    }

    const activeJob = this.jobsByKey.get(key);
    if (activeJob && activeJob.status === 'running') {
      return { ...activeJob };
    }

    const existingBinary = resolveCliBinary(key);
    if (existingBinary) {
      const now = Date.now();
      const completed: CliInstallJobView = {
        jobId: randomUUID(),
        pluginId,
        cliName: key,
        status: 'completed',
        stage: 'completed',
        progressPercent: 100,
        version: null,
        binaryPath: existingBinary,
        error: null,
        startedAt: now,
        updatedAt: now,
        completedAt: now,
      };
      this.jobsByKey.set(key, completed);
      return { ...completed };
    }

    const now = Date.now();
    const job: CliInstallJobView = {
      jobId: randomUUID(),
      pluginId,
      cliName: key,
      status: 'running',
      stage: 'starting',
      progressPercent: 0,
      version: null,
      binaryPath: null,
      error: null,
      startedAt: now,
      updatedAt: now,
      completedAt: null,
    };
    this.jobsByKey.set(key, job);

    void this.runInstallJob(userId, pluginId, key, region);
    return { ...job };
  }

  private async runInstallJob(
    userId: string,
    pluginId: string,
    key: CliBinaryKey,
    region: 'global' | 'mainland-cn'
  ): Promise<void> {
    const baseToolsDir = resolveCliToolsBaseDir();
    const stagingDir = path.join(
      baseToolsDir,
      '.staging',
      `${key}-${randomUUID()}`
    );
    const targetDir = resolveManagedCliDir(key);

    try {
      await fs.mkdir(stagingDir, { recursive: true, mode: 0o755 });
      const plat = detectRuntimePlatform();
      let installedVersion: string | null = null;
      let stagedBinaryPath: string;

      if (key === 'agy') {
        const result = await this.stageAntigravity(key, plat, stagingDir);
        installedVersion = result.version;
        stagedBinaryPath = result.binaryPath;
      } else if (key === 'claude') {
        const result = await this.stageClaude(key, plat, stagingDir);
        installedVersion = result.version;
        stagedBinaryPath = result.binaryPath;
      } else if (key === 'qoder' || key === 'qodercn') {
        const result = await this.stageQoder(key, plat, region, stagingDir);
        installedVersion = result.version;
        stagedBinaryPath = result.binaryPath;
      } else if (key === 'gemini') {
        const result = await this.stageNpmPackageCli(
          key,
          '@google/gemini-cli',
          'bundle/gemini.js',
          stagingDir,
          false
        );
        installedVersion = result.version;
        stagedBinaryPath = result.binaryPath;
      } else if (key === 'codebuddy') {
        const result = await this.stageNpmPackageCli(
          key,
          '@tencent-ai/codebuddy-code',
          'bin/codebuddy',
          stagingDir,
          true
        );
        installedVersion = result.version;
        stagedBinaryPath = result.binaryPath;
      } else {
        throw new ProviderAccountError(`Unsupported CLI target: ${key}`, 400);
      }

      this.updateJob(key, { stage: 'verifying' });
      await smokeCheckBinary(stagedBinaryPath);

      await promoteStagedDirectory(stagingDir, targetDir);
      const resolvedFinal = resolveCliBinary(key);
      if (!resolvedFinal) {
        throw new ProviderAccountError(
          `CLI binary "${key}" was installed but could not be resolved at ${targetDir}.`,
          500
        );
      }

      const now = Date.now();
      this.updateJob(key, {
        status: 'completed',
        stage: 'completed',
        progressPercent: 100,
        version: installedVersion,
        binaryPath: resolvedFinal,
        error: null,
        completedAt: now,
      });

      recordAuditEvent({
        actorUserId: userId,
        action: 'provider.cli.install',
        targetType: 'cli-tool',
        targetId: key,
        result: 'success',
        details: {
          pluginId,
          cliName: key,
          version: installedVersion,
        },
      });
      logger.info(`Installed CLI "${key}" (${installedVersion ?? 'unknown'})`);
    } catch (error) {
      const rawMessage =
        error instanceof Error ? error.message : 'CLI installation failed';
      const sanitized =
        redactSensitiveError(rawMessage) || 'CLI installation failed';
      const now = Date.now();
      this.updateJob(key, {
        status: 'failed',
        stage: 'failed',
        error: sanitized,
        completedAt: now,
      });
      recordAuditEvent({
        actorUserId: userId,
        action: 'provider.cli.install',
        targetType: 'cli-tool',
        targetId: key,
        result: 'failure',
        details: {
          pluginId,
          cliName: key,
          error: sanitized,
        },
      });
      logger.warn(`CLI installation failed for "${key}": ${sanitized}`);
    } finally {
      await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  private async stageAntigravity(
    key: CliBinaryKey,
    plat: DetectedRuntimePlatform,
    stagingDir: string
  ): Promise<{ version: string | null; binaryPath: string }> {
    this.updateJob(key, { stage: 'fetching_manifest' });
    const base =
      testOverrides?.agyManifestBaseUrl ??
      'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app';
    const manifestUrl = `${base.replace(/\/$/, '')}/manifests/${plat.agyPlatform}.json`;
    const manifest = await fetchJsonValidated<{
      version?: string;
      url?: string;
      sha512?: string;
    }>(manifestUrl, AGY_HOSTS);

    const downloadUrl = manifest.url?.trim();
    const sha512 = manifest.sha512?.trim();
    if (!downloadUrl || !sha512 || !SHA512_HEX_RE.test(sha512)) {
      throw new ProviderAccountError(
        'Invalid Antigravity CLI manifest payload.',
        502
      );
    }

    const version = manifest.version?.trim() || null;
    this.updateJob(key, { stage: 'downloading', version, progressPercent: 0 });

    const binDir = path.join(stagingDir, 'bin');
    await fs.mkdir(binDir, { recursive: true, mode: 0o755 });

    if (downloadUrl.toLowerCase().includes('.tar.gz')) {
      const archivePath = path.join(stagingDir, 'agy.tar.gz');
      const extractDir = path.join(stagingDir, 'extract');
      await downloadFileWithDigest(
        downloadUrl,
        AGY_HOSTS,
        archivePath,
        { algorithm: 'sha512', expectedDigest: sha512, encoding: 'hex' },
        pct => this.updateJob(key, { progressPercent: pct })
      );
      this.updateJob(key, { stage: 'extracting' });
      await extractTarGzSafely(archivePath, extractDir);
      await fs.rm(archivePath, { force: true }).catch(() => {});
      const candidates =
        plat.os === 'win32'
          ? ['agy.exe', 'antigravity.exe', 'agy', 'antigravity']
          : ['agy', 'antigravity'];
      const found = await findExtractedFileByNames(extractDir, candidates);
      if (!found) {
        throw new ProviderAccountError(
          'Extracted Antigravity archive did not contain an agy binary.',
          502
        );
      }
      const targetBin = path.join(
        binDir,
        plat.os === 'win32' ? 'agy.exe' : 'agy'
      );
      await fs.rename(found, targetBin);
      if (plat.os !== 'win32') {
        await fs.chmod(targetBin, 0o755);
      }
      await fs.rm(extractDir, { recursive: true, force: true }).catch(() => {});
      return { version, binaryPath: targetBin };
    }

    const targetBin = path.join(
      binDir,
      plat.os === 'win32' ? 'agy.exe' : 'agy'
    );
    await downloadFileWithDigest(
      downloadUrl,
      AGY_HOSTS,
      targetBin,
      { algorithm: 'sha512', expectedDigest: sha512, encoding: 'hex' },
      pct => this.updateJob(key, { progressPercent: pct })
    );
    if (plat.os !== 'win32') {
      await fs.chmod(targetBin, 0o755);
    }
    return { version, binaryPath: targetBin };
  }

  private async stageClaude(
    key: CliBinaryKey,
    plat: DetectedRuntimePlatform,
    stagingDir: string
  ): Promise<{ version: string | null; binaryPath: string }> {
    this.updateJob(key, { stage: 'fetching_manifest' });
    const base =
      testOverrides?.claudeReleasesBaseUrl ??
      'https://downloads.claude.ai/claude-code-releases';
    const trimmedBase = base.replace(/\/$/, '');

    const latestVersion = (
      await fetchTextValidated(`${trimmedBase}/latest`, CLAUDE_HOSTS)
    ).trim();
    if (!SAFE_SEMVER_RE.test(latestVersion)) {
      throw new ProviderAccountError(
        'Claude Code release server returned an unexpected version format.',
        502
      );
    }

    const manifest = await fetchJsonValidated<{
      platforms?: Record<string, { checksum?: string }>;
    }>(`${trimmedBase}/${latestVersion}/manifest.json`, CLAUDE_HOSTS);

    const checksum =
      manifest.platforms?.[plat.claudePlatform]?.checksum?.trim();
    if (!checksum || !SHA256_HEX_RE.test(checksum)) {
      throw new ProviderAccountError(
        `Claude Code release ${latestVersion} does not ship platform ${plat.claudePlatform}.`,
        502
      );
    }

    const binaryName = plat.os === 'win32' ? 'claude.exe' : 'claude';
    const downloadUrl = `${trimmedBase}/${latestVersion}/${plat.claudePlatform}/${binaryName}`;
    const binDir = path.join(stagingDir, 'bin');
    await fs.mkdir(binDir, { recursive: true, mode: 0o755 });
    const targetBin = path.join(binDir, binaryName);

    this.updateJob(key, {
      stage: 'downloading',
      version: latestVersion,
      progressPercent: 0,
    });
    await downloadFileWithDigest(
      downloadUrl,
      CLAUDE_HOSTS,
      targetBin,
      { algorithm: 'sha256', expectedDigest: checksum, encoding: 'hex' },
      pct => this.updateJob(key, { progressPercent: pct })
    );
    if (plat.os !== 'win32') {
      await fs.chmod(targetBin, 0o755);
    }
    return { version: latestVersion, binaryPath: targetBin };
  }

  private async stageQoder(
    key: CliBinaryKey,
    plat: DetectedRuntimePlatform,
    region: 'global' | 'mainland-cn',
    stagingDir: string
  ): Promise<{ version: string | null; binaryPath: string }> {
    this.updateJob(key, { stage: 'fetching_manifest' });
    const base =
      region === 'mainland-cn'
        ? (testOverrides?.qoderCnBaseUrl ??
          'https://static.qoder.com.cn/qoder-cli-cn')
        : (testOverrides?.qoderBaseUrl ??
          'https://qoder-ide.oss-accelerate.aliyuncs.com/qodercli');

    const manifest = await fetchJsonValidated<{
      latest?: string;
      files?: Array<{
        os?: string;
        arch?: string;
        url?: string;
        sha256?: string;
      }>;
    }>(`${base.replace(/\/$/, '')}/channels/manifest.json`, QODER_HOSTS);

    const files = Array.isArray(manifest.files) ? manifest.files : [];
    let matched:
      { os?: string; arch?: string; url?: string; sha256?: string } | undefined;
    for (const candidateArch of plat.qoderArchCandidates) {
      matched = files.find(
        entry =>
          entry.os === plat.qoderOs && entry.arch === candidateArch && entry.url
      );
      if (matched) break;
    }

    const downloadUrl = matched?.url?.trim();
    const sha256 = matched?.sha256?.trim();
    if (!downloadUrl || !sha256 || !SHA256_HEX_RE.test(sha256)) {
      throw new ProviderAccountError(
        `No valid Qoder CLI release found for ${plat.qoderOs}/${plat.qoderArchCandidates[0]}.`,
        502
      );
    }

    const version = manifest.latest?.trim() || null;
    this.updateJob(key, { stage: 'downloading', version, progressPercent: 0 });

    const binDir = path.join(stagingDir, 'bin');
    await fs.mkdir(binDir, { recursive: true, mode: 0o755 });
    const extractDir = path.join(stagingDir, 'extract');
    const isZip = downloadUrl.toLowerCase().includes('.zip');
    const archivePath = path.join(
      stagingDir,
      isZip ? 'qoder.zip' : 'qoder.tar.gz'
    );

    await downloadFileWithDigest(
      downloadUrl,
      QODER_HOSTS,
      archivePath,
      { algorithm: 'sha256', expectedDigest: sha256, encoding: 'hex' },
      pct => this.updateJob(key, { progressPercent: pct })
    );

    this.updateJob(key, { stage: 'extracting' });
    if (isZip) {
      await extractZipSafely(archivePath, extractDir);
    } else {
      await extractTarGzSafely(archivePath, extractDir);
    }
    await fs.rm(archivePath, { force: true }).catch(() => {});

    const candidates =
      plat.os === 'win32'
        ? [`${key}.exe`, 'qoder.exe', 'qodercn.exe', 'qodercli.exe']
        : [key, 'qoder', 'qodercn', 'qodercli'];
    const found = await findExtractedFileByNames(extractDir, candidates);
    if (!found) {
      throw new ProviderAccountError(
        `Extracted Qoder archive did not contain ${key} executable.`,
        502
      );
    }

    const targetBin = path.join(
      binDir,
      plat.os === 'win32' ? `${key}.exe` : key
    );
    await fs.rename(found, targetBin);
    if (plat.os !== 'win32') {
      await fs.chmod(targetBin, 0o755);
    }
    await fs.rm(extractDir, { recursive: true, force: true }).catch(() => {});
    return { version, binaryPath: targetBin };
  }

  private async stageNpmPackageCli(
    key: CliBinaryKey,
    packageName: string,
    entryRelativePath: string,
    stagingDir: string,
    installDependencies: boolean
  ): Promise<{ version: string | null; binaryPath: string }> {
    this.updateJob(key, { stage: 'fetching_manifest' });
    const registryBase = (
      testOverrides?.npmRegistryBaseUrl ?? 'https://registry.npmjs.org'
    ).replace(/\/$/, '');

    const latestMeta = await fetchJsonValidated<NpmVersionMeta>(
      `${registryBase}/${encodeURIComponent(packageName)}/latest`,
      NPM_HOSTS
    );
    const tarballUrl = latestMeta.dist?.tarball?.trim();
    if (!tarballUrl) {
      throw new ProviderAccountError(
        `NPM registry metadata for ${packageName} is missing tarball URL.`,
        502
      );
    }
    const version = latestMeta.version?.trim() || null;
    const checksum = checksumFromNpmDist(latestMeta.dist);

    this.updateJob(key, { stage: 'downloading', version, progressPercent: 0 });
    const pkgRoot = path.join(stagingDir, 'pkg');
    const archivePath = path.join(stagingDir, 'pkg.tgz');
    await downloadFileWithDigest(
      tarballUrl,
      NPM_HOSTS,
      archivePath,
      checksum,
      pct => this.updateJob(key, { progressPercent: pct })
    );

    this.updateJob(key, { stage: 'extracting' });
    await extractTarGzSafely(archivePath, pkgRoot);
    await fs.rm(archivePath, { force: true }).catch(() => {});

    const packageDir = path.join(pkgRoot, 'package');
    if (installDependencies && latestMeta.dependencies) {
      const visited = new Set<string>();
      const packumentCache = new Map<string, NpmPackument>();
      await this.installNpmDependenciesRecursive(
        registryBase,
        packageDir,
        latestMeta.dependencies,
        stagingDir,
        visited,
        packumentCache
      );
    }

    const entryPath = path.join(packageDir, ...entryRelativePath.split('/'));
    if (!fsSync.existsSync(entryPath)) {
      throw new ProviderAccountError(
        `Installed package ${packageName} is missing entry ${entryRelativePath}.`,
        502
      );
    }
    if (process.platform !== 'win32') {
      await fs.chmod(entryPath, 0o755);
    }
    return { version, binaryPath: entryPath };
  }

  private async installNpmDependenciesRecursive(
    registryBase: string,
    parentPkgDir: string,
    deps: Record<string, string>,
    stagingDir: string,
    visited: Set<string>,
    packumentCache: Map<string, NpmPackument>
  ): Promise<void> {
    const nodeModulesDir = path.join(parentPkgDir, 'node_modules');
    for (const [depName, depRange] of Object.entries(deps)) {
      if (visited.size >= MAX_NPM_PACKAGES) {
        throw new ProviderAccountError(
          'CLI dependency tree exceeded bounded installer limit.',
          500
        );
      }

      let packument = packumentCache.get(depName);
      if (!packument) {
        packument = await fetchJsonValidated<NpmPackument>(
          `${registryBase}/${encodeURIComponent(depName)}`,
          NPM_HOSTS
        );
        packumentCache.set(depName, packument);
      }

      const versions = Object.keys(packument.versions ?? {}).sort(
        compareSemver
      );
      const matching = versions.filter(v => satisfiesRange(v, depRange));
      const chosenVersion =
        matching[matching.length - 1] ??
        packument['dist-tags']?.latest ??
        versions[versions.length - 1];
      if (!chosenVersion || !packument.versions?.[chosenVersion]) {
        throw new ProviderAccountError(
          `Could not resolve compatible version for ${depName}@${depRange}.`,
          502
        );
      }

      const installTarget = path.join(nodeModulesDir, ...depName.split('/'));
      const visitKey = `${installTarget}@${chosenVersion}`;
      if (visited.has(visitKey) || fsSync.existsSync(installTarget)) {
        continue;
      }
      visited.add(visitKey);

      const verMeta = packument.versions[chosenVersion]!;
      const tarball = verMeta.dist?.tarball?.trim();
      if (!tarball) {
        throw new ProviderAccountError(
          `Missing tarball for transitive dependency ${depName}@${chosenVersion}.`,
          502
        );
      }
      const checksum = checksumFromNpmDist(verMeta.dist);
      const tmpExtract = path.join(stagingDir, `dep-${visited.size}`);
      const depArchive = path.join(stagingDir, `dep-${visited.size}.tgz`);

      await downloadFileWithDigest(tarball, NPM_HOSTS, depArchive, checksum);
      await extractTarGzSafely(depArchive, tmpExtract);
      await fs.rm(depArchive, { force: true }).catch(() => {});

      const extractedPkg = path.join(tmpExtract, 'package');
      await fs.mkdir(path.dirname(installTarget), {
        recursive: true,
        mode: 0o755,
      });
      await fs.rename(extractedPkg, installTarget);
      await fs.rm(tmpExtract, { recursive: true, force: true }).catch(() => {});

      if (
        verMeta.dependencies &&
        Object.keys(verMeta.dependencies).length > 0
      ) {
        await this.installNpmDependenciesRecursive(
          registryBase,
          installTarget,
          verMeta.dependencies,
          stagingDir,
          visited,
          packumentCache
        );
      }
    }
  }
}

export const cliInstallerService = new CliInstallerService();
export default cliInstallerService;

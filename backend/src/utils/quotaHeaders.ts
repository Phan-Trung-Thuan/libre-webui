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

import type {
  ProviderAccountView,
  ProviderQuotaPoolView,
  QuotaDashboardSummary,
  QuotaDashboardUnitTotal,
  QuotaPoolStatus,
  QuotaSourceKind,
  QuotaUnit,
  QuotaWindow,
  QuotaWindowInput,
} from '../types/providerAccounts.js';

type HeaderInput =
  Headers | Record<string, string | string[] | undefined> | undefined;

const UNIT_MS: Record<string, number> = {
  ms: 1,
  s: 1000,
  m: 60 * 1000,
  h: 60 * 60 * 1000,
  d: 24 * 60 * 60 * 1000,
};

const nonNegativeNumber = (value: unknown): number | null => {
  if (value === null || value === undefined || value === '') return null;
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) return null;
  return parsed;
};

/** Parse OpenAI/HTTP duration literals (`1m30s`, `500ms`, `60`, ISO date). */
export function parseResetHeaderValue(
  raw: string | undefined,
  now = Date.now()
): { resetAt: number | null; durationMs: number | null } {
  if (!raw) return { resetAt: null, durationMs: null };
  const trimmed = raw.trim();
  if (!trimmed) return { resetAt: null, durationMs: null };

  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const numeric = Number(trimmed);
    if (!Number.isFinite(numeric) || numeric < 0) {
      return { resetAt: null, durationMs: null };
    }
    if (numeric > 1e12) {
      return {
        resetAt: Math.round(numeric),
        durationMs: Math.max(0, Math.round(numeric - now)),
      };
    }
    if (numeric > 1e9) {
      const resetAt = Math.round(numeric * 1000);
      return {
        resetAt,
        durationMs: Math.max(0, resetAt - now),
      };
    }
    const durationMs = Math.round(numeric * 1000);
    return { resetAt: now + durationMs, durationMs };
  }

  let matchedDuration = false;
  let totalMs = 0;
  const durationRegex = /(\d+(?:\.\d+)?)(ms|s|m|h|d)/gi;
  let remainder = trimmed;
  for (const match of trimmed.matchAll(durationRegex)) {
    matchedDuration = true;
    const amount = Number(match[1]);
    const unit = match[2]!.toLowerCase();
    totalMs += amount * (UNIT_MS[unit] ?? 0);
    remainder = remainder.replace(match[0], '');
  }
  if (matchedDuration && remainder.trim() === '' && Number.isFinite(totalMs)) {
    const durationMs = Math.max(0, Math.round(totalMs));
    return { resetAt: now + durationMs, durationMs };
  }

  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate)) {
    return {
      resetAt: parsedDate,
      durationMs: Math.max(0, parsedDate - now),
    };
  }

  return { resetAt: null, durationMs: null };
}

function toHeaderMap(headers: HeaderInput): Record<string, string> {
  const map: Record<string, string> = {};
  if (!headers) return map;
  if (typeof (headers as Headers).forEach === 'function') {
    (headers as Headers).forEach((value, key) => {
      map[key.toLowerCase()] = value;
    });
    return map;
  }
  for (const [key, value] of Object.entries(headers)) {
    if (typeof value === 'string') {
      map[key.toLowerCase()] = value;
    } else if (Array.isArray(value) && value.length > 0) {
      map[key.toLowerCase()] = value.join(', ');
    }
  }
  return map;
}

function buildMeasuredHeaderWindow(options: {
  windowId: string;
  label: string;
  unit: QuotaUnit;
  limitRaw?: string;
  remainingRaw?: string;
  resetRaw?: string;
  now: number;
  forceExhausted?: boolean;
}): QuotaWindow | null {
  const limit = nonNegativeNumber(options.limitRaw);
  const parsedRemaining = nonNegativeNumber(options.remainingRaw);
  const remaining = options.forceExhausted ? 0 : parsedRemaining;
  const { resetAt, durationMs } = parseResetHeaderValue(
    options.resetRaw,
    options.now
  );
  if (limit === null && remaining === null && resetAt === null) {
    return null;
  }
  const used =
    limit !== null && remaining !== null
      ? Math.max(0, limit - remaining)
      : null;

  return {
    windowId: options.windowId,
    label: options.label,
    windowType: 'rolling',
    windowDurationMs: durationMs,
    unit: options.unit,
    limit,
    used,
    remaining,
    resetAt,
    source: 'measured',
    updatedAt: options.now,
  };
}

/**
 * Extracts measured rate-limit windows from standard OpenAI, Anthropic, and
 * HTTP Retry-After response headers without fabricating missing fields.
 */
export function parseProviderRateLimitHeaders(
  headers: HeaderInput,
  options: { now?: number; httpStatus?: number } = {}
): QuotaWindow[] {
  const now = options.now ?? Date.now();
  const isRateLimited = options.httpStatus === 429;
  const map = toHeaderMap(headers);
  const windows: QuotaWindow[] = [];

  const openAiRequests = buildMeasuredHeaderWindow({
    windowId: 'provider-requests',
    label: 'Requests window',
    unit: 'requests',
    limitRaw: map['x-ratelimit-limit-requests'],
    remainingRaw: map['x-ratelimit-remaining-requests'],
    resetRaw: map['x-ratelimit-reset-requests'],
    now,
  });
  if (openAiRequests) windows.push(openAiRequests);

  const openAiTokens = buildMeasuredHeaderWindow({
    windowId: 'provider-tokens',
    label: 'Tokens window',
    unit: 'tokens',
    limitRaw: map['x-ratelimit-limit-tokens'],
    remainingRaw: map['x-ratelimit-remaining-tokens'],
    resetRaw: map['x-ratelimit-reset-tokens'],
    now,
  });
  if (openAiTokens) windows.push(openAiTokens);

  const codexPrimary = buildCodexHeaderWindow(
    map,
    'primary',
    now,
    isRateLimited
  );
  if (codexPrimary) windows.push(codexPrimary);

  const codexSecondary = buildCodexHeaderWindow(
    map,
    'secondary',
    now,
    isRateLimited
  );
  if (codexSecondary) windows.push(codexSecondary);

  const anthropicRequests = buildMeasuredHeaderWindow({
    windowId: 'anthropic-requests',
    label: 'Requests window',
    unit: 'requests',
    limitRaw: map['anthropic-ratelimit-requests-limit'],
    remainingRaw: map['anthropic-ratelimit-requests-remaining'],
    resetRaw: map['anthropic-ratelimit-requests-reset'],
    now,
  });
  if (anthropicRequests) windows.push(anthropicRequests);

  const anthropicTokens = buildMeasuredHeaderWindow({
    windowId: 'anthropic-tokens',
    label: 'Tokens window',
    unit: 'tokens',
    limitRaw: map['anthropic-ratelimit-tokens-limit'],
    remainingRaw: map['anthropic-ratelimit-tokens-remaining'],
    resetRaw: map['anthropic-ratelimit-tokens-reset'],
    now,
  });
  if (anthropicTokens) windows.push(anthropicTokens);

  if (map['retry-after']) {
    const retryWindow = buildMeasuredHeaderWindow({
      windowId: 'retry-after',
      label: 'Provider cooldown',
      unit: 'requests',
      resetRaw: map['retry-after'],
      now,
      forceExhausted: isRateLimited,
    });
    if (retryWindow && (isRateLimited || windows.length === 0)) {
      windows.push(retryWindow);
    }
  } else if (isRateLimited && windows.length === 0) {
    windows.push({
      windowId: 'rate-limit-429',
      label: 'Provider rate limit',
      windowType: 'rolling',
      windowDurationMs: null,
      unit: 'requests',
      limit: null,
      used: null,
      remaining: 0,
      resetAt: null,
      source: 'measured',
      updatedAt: now,
    });
  }

  return windows;
}

const clampPercent = (value: number): number =>
  Math.min(100, Math.max(0, Math.round(value * 100) / 100));

function formatCodexWindowLabel(
  minutesOrSeconds: number | null,
  isSeconds: boolean,
  tier: 'primary' | 'secondary'
): string {
  if (minutesOrSeconds === null || minutesOrSeconds <= 0) {
    return tier === 'primary' ? 'Primary window' : 'Weekly window';
  }
  const minutes = isSeconds ? minutesOrSeconds / 60 : minutesOrSeconds;
  if (Math.abs(minutes - 300) <= 15) return '5h rolling';
  if (Math.abs(minutes - 10_080) <= 120) return '7d rolling';
  if (Math.abs(minutes - 43_200) <= 720) return '30d rolling';
  if (minutes >= 1440 && Math.round(minutes) % 1440 === 0) {
    return `${Math.round(minutes / 1440)}d rolling`;
  }
  if (minutes >= 60) {
    return `${Math.round(minutes / 60)}h rolling`;
  }
  return `${Math.round(minutes)}m rolling`;
}

function buildCodexHeaderWindow(
  map: Record<string, string>,
  tier: 'primary' | 'secondary',
  now: number,
  forceExhausted: boolean
): QuotaWindow | null {
  const usedRaw = nonNegativeNumber(map[`x-codex-${tier}-used-percent`]);
  const windowMinutes = nonNegativeNumber(
    map[`x-codex-${tier}-window-minutes`]
  );
  const resetAtHeader = map[`x-codex-${tier}-reset-at`];
  const resetAfterHeader = map[`x-codex-${tier}-reset-after-seconds`];
  if (
    usedRaw === null &&
    windowMinutes === null &&
    !resetAtHeader &&
    !resetAfterHeader
  ) {
    return null;
  }

  const used =
    forceExhausted && usedRaw === null
      ? 100
      : usedRaw !== null
        ? clampPercent(usedRaw)
        : null;
  const remaining = used !== null ? clampPercent(100 - used) : null;
  const resetAtParsed = parseResetHeaderValue(
    resetAtHeader ?? resetAfterHeader,
    now
  );
  const windowDurationMs =
    windowMinutes !== null ? Math.round(windowMinutes * 60_000) : null;

  return {
    windowId: `codex-${tier}`,
    label: formatCodexWindowLabel(windowMinutes, false, tier),
    windowType: 'rolling',
    windowDurationMs,
    unit: 'compute_units',
    limit: used !== null ? 100 : null,
    used,
    remaining,
    resetAt: resetAtParsed.resetAt,
    source: 'measured',
    updatedAt: now,
  };
}

interface RawCodexUsageWindow {
  used_percent?: unknown;
  limit_window_seconds?: unknown;
  reset_at?: unknown;
  reset_after_seconds?: unknown;
}

function parseCodexUsageWindow(
  raw: unknown,
  tier: 'primary' | 'secondary',
  now: number,
  forceExhausted: boolean
): QuotaWindow | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as RawCodexUsageWindow;
  const usedRaw = nonNegativeNumber(record.used_percent);
  const windowSeconds = nonNegativeNumber(record.limit_window_seconds);
  const resetAtNum = nonNegativeNumber(record.reset_at);
  const resetAfterSec = nonNegativeNumber(record.reset_after_seconds);

  if (
    usedRaw === null &&
    windowSeconds === null &&
    resetAtNum === null &&
    resetAfterSec === null
  ) {
    return null;
  }

  const used =
    forceExhausted && (usedRaw === null || usedRaw >= 100)
      ? 100
      : usedRaw !== null
        ? clampPercent(usedRaw)
        : null;
  const remaining =
    forceExhausted && (used === null || used >= 100)
      ? 0
      : used !== null
        ? clampPercent(100 - used)
        : null;

  let resetAt: number | null = null;
  if (resetAtNum !== null) {
    resetAt =
      resetAtNum > 1e12
        ? Math.round(resetAtNum)
        : Math.round(resetAtNum * 1000);
  } else if (resetAfterSec !== null) {
    resetAt = Math.round(now + resetAfterSec * 1000);
  }

  return {
    windowId: `codex-${tier}`,
    label: formatCodexWindowLabel(windowSeconds, true, tier),
    windowType: 'rolling',
    windowDurationMs:
      windowSeconds !== null ? Math.round(windowSeconds * 1000) : null,
    unit: 'compute_units',
    limit: used !== null ? 100 : null,
    used,
    remaining,
    resetAt,
    source: 'measured',
    updatedAt: now,
  };
}

/**
 * Parses ChatGPT / Codex WHAM usage responses (`plan_type`, `rate_limit`) into
 * normalized quota windows without fabricating missing values.
 */
export function parseCodexUsagePayload(
  payload: unknown,
  now = Date.now()
): {
  planName: string | null;
  windows: QuotaWindow[];
  rateLimited: boolean;
  completeWindows?: boolean;
} {
  if (!payload || typeof payload !== 'object') {
    return { planName: null, windows: [], rateLimited: false };
  }
  const data = payload as {
    plan_type?: unknown;
    rate_limit?: {
      allowed?: unknown;
      limit_reached?: unknown;
      primary_window?: unknown;
      secondary_window?: unknown;
    } | null;
  };
  const rawPlan =
    typeof data.plan_type === 'string' && data.plan_type.trim()
      ? data.plan_type.trim()
      : null;
  const planName = rawPlan
    ? rawPlan.charAt(0).toUpperCase() + rawPlan.slice(1).toLowerCase()
    : null;

  const rateLimit =
    data.rate_limit && typeof data.rate_limit === 'object'
      ? data.rate_limit
      : null;
  const rateLimited = Boolean(
    rateLimit?.limit_reached === true || rateLimit?.allowed === false
  );

  const windows: QuotaWindow[] = [];
  const primary = parseCodexUsageWindow(
    rateLimit?.primary_window,
    'primary',
    now,
    rateLimited
  );
  if (primary) windows.push(primary);
  const secondary = parseCodexUsageWindow(
    rateLimit?.secondary_window,
    'secondary',
    now,
    false
  );
  if (secondary) windows.push(secondary);

  if (
    rateLimited &&
    primary &&
    (primary.remaining === null || primary.remaining > 0)
  ) {
    primary.remaining = 0;
  }

  return {
    planName,
    windows,
    rateLimited,
    ...(rateLimit?.allowed === true &&
      primary?.remaining != null &&
      (secondary?.remaining != null || rateLimit.secondary_window == null) && {
        completeWindows: true,
      }),
  };
}

interface RawCopilotQuotaSnapshot {
  entitlement?: unknown;
  remaining?: unknown;
  percent_remaining?: unknown;
  unlimited?: unknown;
  has_quota?: unknown;
}

/**
 * Parses GitHub Copilot `/copilot_internal/user` usage snapshots without
 * fabricating missing metrics or treating unlimited allowances as finite.
 */
export function parseCopilotUsagePayload(
  payload: unknown,
  now = Date.now()
): {
  planName: string | null;
  windows: QuotaWindow[];
  apiEndpoint: string | null;
} {
  if (!payload || typeof payload !== 'object') {
    return { planName: null, windows: [], apiEndpoint: null };
  }

  const data = payload as {
    copilot_plan?: unknown;
    access_type_sku?: unknown;
    quota_reset_date?: unknown;
    quota_reset_date_utc?: unknown;
    quota_snapshots?: {
      premium_interactions?: RawCopilotQuotaSnapshot;
      chat?: RawCopilotQuotaSnapshot;
      completions?: RawCopilotQuotaSnapshot;
    } | null;
    endpoints?: { api?: unknown } | null;
  };

  const sku =
    typeof data.access_type_sku === 'string'
      ? data.access_type_sku.trim().toLowerCase()
      : '';
  const rawPlan =
    typeof data.copilot_plan === 'string' && data.copilot_plan.trim()
      ? data.copilot_plan.trim()
      : null;

  let planName: string | null = null;
  if (sku === 'free_limited_copilot' || sku.includes('free_limited')) {
    planName = 'Free';
  } else if (sku.includes('max_monthly')) {
    planName = 'Pro+';
  } else if (rawPlan) {
    planName = rawPlan.charAt(0).toUpperCase() + rawPlan.slice(1).toLowerCase();
  }

  const resetRaw =
    typeof data.quota_reset_date_utc === 'string' &&
    data.quota_reset_date_utc.trim()
      ? data.quota_reset_date_utc.trim()
      : typeof data.quota_reset_date === 'string' &&
          data.quota_reset_date.trim()
        ? data.quota_reset_date.trim()
        : undefined;
  const resetAt = parseResetHeaderValue(resetRaw, now).resetAt;

  const apiEndpoint =
    typeof data.endpoints?.api === 'string' && data.endpoints.api.trim()
      ? data.endpoints.api.trim().replace(/\/+$/, '')
      : null;

  const snapshots = data.quota_snapshots;
  const windows: QuotaWindow[] = [];
  const tiers: Array<{
    key: 'premium_interactions' | 'chat' | 'completions';
    windowId: string;
    label: string;
  }> = [
    {
      key: 'premium_interactions',
      windowId: 'copilot-pct-premium',
      label: 'Premium requests',
    },
    {
      key: 'chat',
      windowId: 'copilot-pct-chat',
      label: 'Chat quota',
    },
    {
      key: 'completions',
      windowId: 'copilot-pct-completions',
      label: 'Completions quota',
    },
  ];

  for (const tier of tiers) {
    const snap = snapshots?.[tier.key];
    if (!snap || typeof snap !== 'object') continue;
    if (snap.has_quota === false || snap.unlimited === true) continue;

    const entitlement = nonNegativeNumber(snap.entitlement);
    const rawRemaining = nonNegativeNumber(snap.remaining);
    const rawPercentRemaining = nonNegativeNumber(snap.percent_remaining);

    let percentRemaining: number | null = null;
    if (rawPercentRemaining !== null) {
      percentRemaining = clampPercent(rawPercentRemaining);
    } else if (
      entitlement !== null &&
      entitlement > 0 &&
      rawRemaining !== null
    ) {
      percentRemaining = clampPercent((rawRemaining / entitlement) * 100);
    }

    if (percentRemaining === null) continue;
    const percentUsed = clampPercent(100 - percentRemaining);

    windows.push({
      windowId: tier.windowId,
      label: tier.label,
      windowType: 'fixed',
      windowDurationMs: 30 * 24 * 60 * 60 * 1000,
      unit: 'compute_units',
      limit: 100,
      used: percentUsed,
      remaining: percentRemaining,
      resetAt,
      source: 'measured',
      updatedAt: now,
    });
  }

  return { planName, windows, apiEndpoint };
}

interface RawKimiLimitDetail {
  limit?: unknown;
  remaining?: unknown;
  used?: unknown;
  resetTime?: unknown;
  reset_at?: unknown;
}

/**
 * Parses Kimi Code `/usages` payloads into normalized quota windows without
 * guessing missing bounds.
 */
export function parseKimiUsagePayload(
  payload: unknown,
  now = Date.now()
): { windows: QuotaWindow[] } {
  if (!payload || typeof payload !== 'object') {
    return { windows: [] };
  }

  const data = payload as {
    usage?: RawKimiLimitDetail | null;
    limits?: Array<{
      window?: { duration?: unknown; timeUnit?: unknown } | null;
      detail?: RawKimiLimitDetail | null;
    }> | null;
  };

  const windows: QuotaWindow[] = [];

  const toWindow = (
    detail: RawKimiLimitDetail | null | undefined,
    windowId: string,
    label: string,
    durationMs: number | null
  ): QuotaWindow | null => {
    if (!detail || typeof detail !== 'object') return null;
    const limit = nonNegativeNumber(detail.limit);
    const remainingDirect = nonNegativeNumber(detail.remaining);
    const usedDirect = nonNegativeNumber(detail.used);
    const resetRaw =
      typeof detail.resetTime === 'string'
        ? detail.resetTime
        : typeof detail.reset_at === 'string'
          ? detail.reset_at
          : undefined;
    const resetAt = parseResetHeaderValue(resetRaw, now).resetAt;

    if (
      limit === null &&
      remainingDirect === null &&
      usedDirect === null &&
      resetAt === null
    ) {
      return null;
    }

    const remaining =
      remainingDirect !== null
        ? remainingDirect
        : limit !== null && usedDirect !== null
          ? Math.max(0, limit - usedDirect)
          : null;
    const used =
      usedDirect !== null
        ? usedDirect
        : limit !== null && remaining !== null
          ? Math.max(0, limit - remaining)
          : null;

    return {
      windowId,
      label,
      windowType: 'rolling',
      windowDurationMs: durationMs,
      unit: 'requests',
      limit,
      used,
      remaining,
      resetAt,
      source: 'measured',
      updatedAt: now,
    };
  };

  const mainWindow = toWindow(data.usage, 'kimi-usage', 'Usage quota', null);
  if (mainWindow) windows.push(mainWindow);

  if (Array.isArray(data.limits)) {
    for (const [index, entry] of data.limits.entries()) {
      if (!entry || typeof entry !== 'object') continue;
      const duration = nonNegativeNumber(entry.window?.duration);
      const timeUnitRaw =
        typeof entry.window?.timeUnit === 'string'
          ? entry.window.timeUnit.toUpperCase()
          : '';
      let durationMs: number | null = null;
      let label = `Rate limit ${index + 1}`;
      if (duration !== null) {
        if (timeUnitRaw.includes('MINUTE')) {
          durationMs = Math.round(duration * 60_000);
          label = `${Math.round(duration)}m limit`;
        } else if (timeUnitRaw.includes('HOUR')) {
          durationMs = Math.round(duration * 3_600_000);
          label = `${Math.round(duration)}h limit`;
        } else if (timeUnitRaw.includes('DAY')) {
          durationMs = Math.round(duration * 86_400_000);
          label = `${Math.round(duration)}d limit`;
        }
      }
      const parsed = toWindow(
        entry.detail,
        `kimi-limit-${index}`,
        label,
        durationMs
      );
      if (parsed) windows.push(parsed);
    }
  }

  return { windows };
}

interface RawClaudeUtilizationBucket {
  utilization?: unknown;
  resets_at?: unknown;
  resetsAt?: unknown;
}

/**
 * Parses Claude Code `/api/oauth/usage` / `cachedUsageUtilization` payloads
 * into percentage QuotaWindows (`claude-pct-*`).
 */
export function parseClaudeUsagePayload(
  payload: unknown,
  now = Date.now()
): { windows: QuotaWindow[] } {
  if (!payload || typeof payload !== 'object') {
    return { windows: [] };
  }
  const root = payload as Record<string, unknown>;
  const usage =
    root.utilization && typeof root.utilization === 'object'
      ? (root.utilization as Record<string, unknown>)
      : root;

  const specs: Array<{
    key: string;
    windowId: string;
    label: string;
    windowType: 'rolling' | 'fixed';
    durationMs: number;
  }> = [
    {
      key: 'five_hour',
      windowId: 'claude-pct-5h',
      label: '5-hour session',
      windowType: 'rolling',
      durationMs: 5 * 60 * 60 * 1000,
    },
    {
      key: 'seven_day',
      windowId: 'claude-pct-7d',
      label: '7-day limit',
      windowType: 'rolling',
      durationMs: 7 * 24 * 60 * 60 * 1000,
    },
    {
      key: 'seven_day_sonnet',
      windowId: 'claude-pct-7d-sonnet',
      label: '7-day Sonnet',
      windowType: 'rolling',
      durationMs: 7 * 24 * 60 * 60 * 1000,
    },
    {
      key: 'seven_day_opus',
      windowId: 'claude-pct-7d-opus',
      label: '7-day Opus',
      windowType: 'rolling',
      durationMs: 7 * 24 * 60 * 60 * 1000,
    },
  ];

  const windows: QuotaWindow[] = [];
  for (const spec of specs) {
    const raw = usage[spec.key] as RawClaudeUtilizationBucket | undefined;
    if (!raw || typeof raw !== 'object') continue;
    const util = nonNegativeNumber(raw.utilization);
    if (util === null) continue;
    const used = clampPercent(util);
    const remaining = clampPercent(100 - used);
    const resetRaw =
      typeof raw.resets_at === 'string'
        ? raw.resets_at
        : typeof raw.resetsAt === 'string'
          ? raw.resetsAt
          : undefined;
    const resetAt = parseResetHeaderValue(resetRaw, now).resetAt;

    windows.push({
      windowId: spec.windowId,
      label: spec.label,
      windowType: spec.windowType,
      windowDurationMs: spec.durationMs,
      unit: 'compute_units',
      limit: 100,
      used,
      remaining,
      resetAt,
      source: 'measured',
      updatedAt: now,
    });
  }

  return { windows };
}

/**
 * Parses `agy -p /usage --output-format json` stdout into Antigravity percentage
 * QuotaWindows (`agy-pct-*`).
 */
export function parseAgyUsagePayload(
  payload: unknown,
  now = Date.now()
): { windows: QuotaWindow[] } {
  if (!payload || typeof payload !== 'object') {
    return { windows: [] };
  }
  const data = payload as {
    status?: unknown;
    command?: {
      data?: {
        groups?: Array<{
          buckets?: Array<{
            id?: unknown;
            remaining_fraction?: unknown;
            reset_time?: unknown;
          }>;
        }>;
      };
    };
  };
  if (
    typeof data.status === 'string' &&
    data.status.toUpperCase() !== 'SUCCESS'
  ) {
    return { windows: [] };
  }

  const bucketMap: Record<
    string,
    { windowId: string; label: string; durationMs: number }
  > = {
    'gemini-5h': {
      windowId: 'agy-pct-gemini-5h',
      label: 'Gemini 5h',
      durationMs: 5 * 60 * 60 * 1000,
    },
    'gemini-weekly': {
      windowId: 'agy-pct-gemini-7d',
      label: 'Gemini weekly',
      durationMs: 7 * 24 * 60 * 60 * 1000,
    },
    'gemini-argon-wtu-weekly': {
      windowId: 'agy-pct-gemini-argon-7d',
      label: 'Gemini Argon weekly',
      durationMs: 7 * 24 * 60 * 60 * 1000,
    },
    '3p-5h': {
      windowId: 'agy-pct-3p-5h',
      label: 'Claude/GPT 5h',
      durationMs: 5 * 60 * 60 * 1000,
    },
    '3p-weekly': {
      windowId: 'agy-pct-3p-7d',
      label: 'Claude/GPT weekly',
      durationMs: 7 * 24 * 60 * 60 * 1000,
    },
  };

  const groups = data.command?.data?.groups;
  if (!Array.isArray(groups)) {
    return { windows: [] };
  }

  const windows: QuotaWindow[] = [];
  for (const group of groups) {
    if (!group || !Array.isArray(group.buckets)) continue;
    for (const bucket of group.buckets) {
      const id = typeof bucket?.id === 'string' ? bucket.id : '';
      const meta = bucketMap[id];
      if (!meta) continue;
      const frac = nonNegativeNumber(bucket.remaining_fraction);
      if (frac === null) continue;
      const clampedFrac = Math.min(1, Math.max(0, frac));
      const remaining = clampPercent(clampedFrac * 100);
      const used = clampPercent(100 - remaining);
      const resetRaw =
        typeof bucket.reset_time === 'string' ? bucket.reset_time : undefined;
      const resetAt = parseResetHeaderValue(resetRaw, now).resetAt;

      windows.push({
        windowId: meta.windowId,
        label: meta.label,
        windowType: 'rolling',
        windowDurationMs: meta.durationMs,
        unit: 'compute_units',
        limit: 100,
        used,
        remaining,
        resetAt,
        source: 'measured',
        updatedAt: now,
      });
    }
  }

  return { windows };
}

/**
 * Parses DeepSeek Platform `/api/v0/users/get_user_summary` wallet balances.
 */
export function parseDeepSeekWalletsPayload(
  payload: unknown,
  now = Date.now()
): { windows: QuotaWindow[] } {
  if (!payload || typeof payload !== 'object') {
    return { windows: [] };
  }
  const root = payload as Record<string, unknown>;
  const data =
    root.data &&
    typeof root.data === 'object' &&
    (root.data as Record<string, unknown>).biz_data &&
    typeof (root.data as Record<string, unknown>).biz_data === 'object'
      ? ((root.data as Record<string, unknown>).biz_data as Record<
          string,
          unknown
        >)
      : root;

  const parseWalletArray = (
    list: unknown,
    prefix: string,
    labelPrefix: string,
    positiveOnly: boolean
  ): QuotaWindow[] => {
    if (!Array.isArray(list)) return [];
    const results: QuotaWindow[] = [];
    for (const entry of list) {
      if (!entry || typeof entry !== 'object') continue;
      const rec = entry as { currency?: unknown; balance?: unknown };
      const currency =
        typeof rec.currency === 'string' && rec.currency.trim()
          ? rec.currency.trim().toUpperCase()
          : '';
      const amount = nonNegativeNumber(rec.balance);
      if (!currency || amount === null) continue;
      if (positiveOnly && amount <= 0) continue;
      results.push({
        windowId: `deepseek-wallet-${prefix}-${currency.toLowerCase()}`,
        label: `${labelPrefix} (${currency})`,
        windowType: 'fixed',
        windowDurationMs: null,
        unit: 'credits',
        limit: null,
        used: null,
        remaining: amount,
        resetAt: null,
        source: 'measured',
        updatedAt: now,
      });
    }
    return results;
  };

  return {
    windows: [
      ...parseWalletArray(data.normal_wallets, 'main', 'Wallet balance', false),
      ...parseWalletArray(data.bonus_wallets, 'bonus', 'Bonus balance', true),
    ],
  };
}

/**
 * Parses CodeBuddy personal summary or enterprise usage payloads into a credits
 * QuotaWindow.
 */
export function parseCodebuddyQuotaPayload(
  payload: unknown,
  now = Date.now()
): {
  planName: string | null;
  windows: QuotaWindow[];
} {
  if (!payload || typeof payload !== 'object') {
    return { planName: null, windows: [] };
  }
  const root = payload as Record<string, unknown>;
  const data =
    root.data && typeof root.data === 'object'
      ? (root.data as Record<string, unknown>)
      : root;

  const planName =
    typeof data.subscriptionPackageName === 'string' &&
    data.subscriptionPackageName.trim()
      ? data.subscriptionPackageName.trim()
      : typeof data.packageName === 'string' && data.packageName.trim()
        ? data.packageName.trim()
        : null;

  const rawLimit = nonNegativeNumber(
    data.limitNum ?? data.total ?? data.quotaTotal
  );
  const rawUsed = nonNegativeNumber(
    data.usedNum ?? data.used ?? data.quotaUsed
  );
  const rawRemaining = nonNegativeNumber(
    data.remainingNum ?? data.remaining ?? data.quotaRemaining
  );

  if (data.limitNum === -1) {
    return {
      planName: planName ?? 'Enterprise Unlimited',
      windows:
        rawUsed !== null
          ? [
              {
                windowId: 'codebuddy-credits',
                label: 'Used credits',
                windowType: 'fixed',
                windowDurationMs: null,
                unit: 'credits',
                limit: null,
                used: rawUsed,
                remaining: null,
                resetAt: parseResetHeaderValue(
                  typeof data.cycleEndTime === 'string'
                    ? data.cycleEndTime
                    : undefined,
                  now
                ).resetAt,
                source: 'measured',
                updatedAt: now,
              },
            ]
          : [],
    };
  }

  let total = rawLimit;
  let used = rawUsed;
  let remaining = rawRemaining;
  if (total === null && used !== null && remaining !== null) {
    total = used + remaining;
  }
  if (total !== null && remaining === null && used !== null) {
    remaining = Math.max(0, total - used);
  }
  if (total !== null && used === null && remaining !== null) {
    used = Math.max(0, total - remaining);
  }

  if (total === null && used === null && remaining === null) {
    return { planName, windows: [] };
  }

  const resetRaw =
    typeof data.cycleEndTime === 'string'
      ? data.cycleEndTime
      : typeof data.expiredTime === 'string'
        ? data.expiredTime
        : undefined;

  return {
    planName,
    windows: [
      {
        windowId: 'codebuddy-credits',
        label: 'Credits quota',
        windowType: 'fixed',
        windowDurationMs: null,
        unit: 'credits',
        limit: total,
        used,
        remaining,
        resetAt: parseResetHeaderValue(resetRaw, now).resetAt,
        source: 'measured',
        updatedAt: now,
      },
    ],
  };
}

/** Normalizes a quota window without fabricating missing limits or usage. */
export function normalizeQuotaWindow(
  input: QuotaWindowInput,
  now = Date.now()
): QuotaWindow {
  const limit = nonNegativeNumber(input.limit);
  let used = nonNegativeNumber(input.used);
  let remaining = nonNegativeNumber(input.remaining);

  if (limit !== null) {
    if (used !== null && remaining === null) {
      remaining = Math.max(0, limit - used);
    } else if (remaining !== null && used === null) {
      used = Math.max(0, limit - remaining);
    }
  }

  const hasAnyMetric = limit !== null || used !== null || remaining !== null;
  const source: QuotaSourceKind =
    input.source ?? (hasAnyMetric ? 'estimated' : 'unknown');

  return {
    windowId:
      input.windowId?.trim() ||
      `${input.windowType}-${input.unit}-${Math.random().toString(36).slice(2, 8)}`,
    label: input.label.trim() || 'Quota window',
    windowType: input.windowType,
    windowDurationMs: nonNegativeNumber(input.windowDurationMs),
    unit: input.unit,
    limit,
    used,
    remaining,
    resetAt: nonNegativeNumber(input.resetAt),
    source,
    updatedAt: now,
  };
}

export function effectiveWindowRemaining(
  window: QuotaWindow,
  now = Date.now()
): number | null {
  if (window.resetAt !== null && window.resetAt <= now) {
    return window.limit;
  }
  return window.remaining;
}

export function effectiveWindowUsed(
  window: QuotaWindow,
  now = Date.now()
): number | null {
  if (window.resetAt !== null && window.resetAt <= now) {
    return window.limit !== null ? 0 : null;
  }
  return window.used;
}

export function computeQuotaPoolStatus(options: {
  windows: readonly QuotaWindow[];
  concurrencyLimit: number | null;
  concurrencyActive: number;
  explicitStatus?: QuotaPoolStatus;
  restrictionNote?: string | null;
  now?: number;
}): QuotaPoolStatus {
  const now = options.now ?? Date.now();
  if (
    options.explicitStatus === 'restricted' ||
    (options.restrictionNote && options.restrictionNote.trim().length > 0)
  ) {
    return 'restricted';
  }

  let hasKnownWindow = false;
  let isNearLimit = false;

  for (const window of options.windows) {
    const remaining = effectiveWindowRemaining(window, now);
    const used = effectiveWindowUsed(window, now);
    if (remaining !== null && remaining <= 0) {
      return 'exhausted';
    }
    if (window.limit !== null && used !== null && used >= window.limit) {
      return 'exhausted';
    }
    if (window.limit !== null && remaining !== null) {
      hasKnownWindow = true;
      if (window.limit > 0 && remaining / window.limit <= 0.15) {
        isNearLimit = true;
      }
    } else if (remaining !== null || used !== null) {
      hasKnownWindow = true;
    }
  }

  if (
    options.concurrencyLimit !== null &&
    options.concurrencyActive >= options.concurrencyLimit
  ) {
    return 'near_limit';
  }

  if (isNearLimit) return 'near_limit';
  if (hasKnownWindow) return 'available';
  if (options.explicitStatus && options.explicitStatus !== 'unknown') {
    return options.explicitStatus;
  }
  return 'unknown';
}

function selectRepresentativeWindow(
  pool: ProviderQuotaPoolView,
  now: number
): QuotaWindow | null {
  const matching = pool.windows.filter(window => window.unit === pool.unit);
  const candidates = matching.length > 0 ? matching : pool.windows;
  if (candidates.length === 0) return null;

  // Prefer the tightest active window so a multi-window pool (e.g. 5h + 7d)
  // contributes one representative capacity reading instead of summing both.
  return [...candidates].sort((left, right) => {
    const leftRemaining = effectiveWindowRemaining(left, now);
    const rightRemaining = effectiveWindowRemaining(right, now);
    if (leftRemaining !== null && rightRemaining !== null) {
      return leftRemaining - rightRemaining;
    }
    if (leftRemaining !== null) return -1;
    if (rightRemaining !== null) return 1;
    return (left.limit ?? Infinity) - (right.limit ?? Infinity);
  })[0]!;
}

/**
 * Summarizes unique quota pools once (shared pools are never multiplied by
 * attached models or reasoning profiles) and never turns unknown limits into 0.
 */
export function summarizeQuotaDashboard(
  pools: readonly ProviderQuotaPoolView[],
  expiringAccounts: readonly ProviderAccountView[],
  now = Date.now()
): QuotaDashboardSummary {
  let availableCount = 0;
  let nearLimitCount = 0;
  let exhaustedCount = 0;
  let restrictedCount = 0;
  let unknownCount = 0;
  let measuredPoolCount = 0;
  let estimatedPoolCount = 0;
  let unknownSourcePoolCount = 0;

  const byUnitMap = new Map<QuotaUnit, QuotaDashboardUnitTotal>();

  for (const pool of pools) {
    if (pool.status === 'available') availableCount += 1;
    else if (pool.status === 'near_limit') nearLimitCount += 1;
    else if (pool.status === 'exhausted') exhaustedCount += 1;
    else if (pool.status === 'restricted') restrictedCount += 1;
    else unknownCount += 1;

    if (pool.sourceKind === 'measured') measuredPoolCount += 1;
    else if (pool.sourceKind === 'estimated') estimatedPoolCount += 1;
    else unknownSourcePoolCount += 1;

    let unitTotal = byUnitMap.get(pool.unit);
    if (!unitTotal) {
      unitTotal = {
        unit: pool.unit,
        poolCount: 0,
        knownLimitPools: 0,
        unknownLimitPools: 0,
        totalLimit: null,
        totalUsed: null,
        totalRemaining: null,
      };
      byUnitMap.set(pool.unit, unitTotal);
    }
    unitTotal.poolCount += 1;

    const representative = selectRepresentativeWindow(pool, now);
    const repLimit = representative?.limit ?? null;
    const repUsed = representative
      ? effectiveWindowUsed(representative, now)
      : null;
    const repRemaining = representative
      ? effectiveWindowRemaining(representative, now)
      : null;

    if (repLimit !== null) {
      unitTotal.knownLimitPools += 1;
      unitTotal.totalLimit = (unitTotal.totalLimit ?? 0) + repLimit;
    } else {
      unitTotal.unknownLimitPools += 1;
    }

    if (repUsed !== null) {
      unitTotal.totalUsed = (unitTotal.totalUsed ?? 0) + repUsed;
    }
    if (repRemaining !== null) {
      unitTotal.totalRemaining = (unitTotal.totalRemaining ?? 0) + repRemaining;
    }
  }

  const expiredAccountCount = expiringAccounts.filter(
    account =>
      account.status === 'expired' ||
      (account.tokenExpiresAt !== null && account.tokenExpiresAt <= now)
  ).length;

  return {
    uniquePoolCount: pools.length,
    availableCount,
    nearLimitCount,
    exhaustedCount,
    restrictedCount,
    unknownCount,
    measuredPoolCount,
    estimatedPoolCount,
    unknownSourcePoolCount,
    expiringAccountCount: expiringAccounts.length,
    expiredAccountCount,
    byUnit: Array.from(byUnitMap.values()),
  };
}

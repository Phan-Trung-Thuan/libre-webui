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

import type { ChatMessage, GenerationOptions } from '../types/index.js';
import type { PluginStreamChunk } from '../utils/pluginStreamAdapter.js';
import { redactSensitiveError } from '../utils/secretRedaction.js';
import {
  buildAgyIsolatedEnv,
  buildClaudeCleanEnv,
  buildGeminiCleanEnv,
  buildQoderCleanEnv,
  type CliBinaryKey,
  resolveCliBinary,
  resolveIsolatedProfileDir,
  spawnCliProcess,
} from './cliOAuthService.js';
import {
  ANTIGRAVITY_OAUTH_PLUGIN_ID,
  CLAUDE_OAUTH_PLUGIN_ID,
  CODEBUDDY_OAUTH_PLUGIN_ID,
  GEMINI_OAUTH_PLUGIN_ID,
  QODER_OAUTH_PLUGIN_ID,
} from './oauthProviderAdapters.js';
import {
  type ExecutionAccountResolution,
  ProviderAccountAuthError,
  ProviderAccountError,
  ProviderAccountQuotaError,
} from './providerAccountService.js';

const QUOTA_ERROR_RE =
  /\b(?:429|rate[-_ ]limit|quota[-_ ]?exceeded|resource_exhausted|usage_limit_reached|too many requests)\b/i;
const AUTH_ERROR_RE =
  /\b(?:401|403|unauthorized|not logged in|login required|authentication failed|invalid credential|token expired|re-?authenticate)\b/i;

export function formatMessagesForCliPrompt(
  messages: ChatMessage[],
  includeSystemInline: boolean
): { systemPrompt: string | null; prompt: string } {
  const systemParts: string[] = [];
  const turns: Array<{ role: string; content: string }> = [];

  for (const msg of messages) {
    const content = typeof msg.content === 'string' ? msg.content : '';
    if (!content.trim()) continue;
    if (msg.role === 'system') {
      systemParts.push(content.trim());
    } else {
      const label =
        msg.role === 'assistant'
          ? 'Assistant'
          : msg.role === 'tool'
            ? 'Tool'
            : 'User';
      turns.push({ role: label, content });
    }
  }

  const systemPrompt = systemParts.length > 0 ? systemParts.join('\n\n') : null;

  let body: string;
  if (turns.length === 1 && turns[0]!.role === 'User') {
    body = turns[0]!.content;
  } else {
    body = turns.map(t => `${t.role}: ${t.content}`).join('\n\n');
  }

  if (includeSystemInline && systemPrompt) {
    return {
      systemPrompt: null,
      prompt: `System: ${systemPrompt}\n\n${body}`.trim(),
    };
  }
  return { systemPrompt, prompt: body };
}

function buildUsageChunk(raw: unknown): PluginStreamChunk | null {
  if (!raw || typeof raw !== 'object') return null;
  const u = raw as Record<string, unknown>;
  const input =
    typeof u.input_tokens === 'number'
      ? u.input_tokens
      : typeof u.prompt_tokens === 'number'
        ? u.prompt_tokens
        : undefined;
  const output =
    typeof u.output_tokens === 'number'
      ? u.output_tokens
      : typeof u.completion_tokens === 'number'
        ? u.completion_tokens
        : undefined;
  const total =
    typeof u.total_tokens === 'number'
      ? u.total_tokens
      : input !== undefined || output !== undefined
        ? (input ?? 0) + (output ?? 0)
        : undefined;
  if (input === undefined && output === undefined && total === undefined) {
    return null;
  }
  return {
    type: 'usage',
    usage: {
      promptTokens: input,
      completionTokens: output,
      totalTokens: total,
    },
  };
}

function extractCliNdjsonChunks(
  event: Record<string, unknown>,
  state: { emittedContent: boolean; emittedReasoning: boolean }
): {
  chunks: PluginStreamChunk[];
  errorMessage?: string;
} {
  const chunks: PluginStreamChunk[] = [];
  const type = typeof event.type === 'string' ? event.type : '';

  if (
    type === 'stream_event' &&
    event.event &&
    typeof event.event === 'object'
  ) {
    const inner = event.event as Record<string, unknown>;
    const delta =
      inner.delta && typeof inner.delta === 'object'
        ? (inner.delta as Record<string, unknown>)
        : null;
    if (
      delta?.type === 'text_delta' &&
      typeof delta.text === 'string' &&
      delta.text
    ) {
      state.emittedContent = true;
      chunks.push({ type: 'content', content: delta.text });
    } else if (
      delta?.type === 'thinking_delta' &&
      typeof delta.thinking === 'string' &&
      delta.thinking
    ) {
      state.emittedReasoning = true;
      chunks.push({ type: 'reasoning', content: delta.thinking });
    }
    const innerUsage = buildUsageChunk(
      inner.usage ??
        (inner.message as Record<string, unknown> | undefined)?.usage
    );
    if (innerUsage) chunks.push(innerUsage);
    return { chunks };
  }

  if (
    type === 'assistant' &&
    event.message &&
    typeof event.message === 'object'
  ) {
    const msg = event.message as { content?: unknown; usage?: unknown };
    if (
      typeof msg.content === 'string' &&
      msg.content &&
      !state.emittedContent
    ) {
      state.emittedContent = true;
      chunks.push({ type: 'content', content: msg.content });
    } else if (Array.isArray(msg.content) && !state.emittedContent) {
      for (const block of msg.content) {
        if (!block || typeof block !== 'object') continue;
        const b = block as Record<string, unknown>;
        if (
          b.type === 'thinking' &&
          typeof b.thinking === 'string' &&
          b.thinking
        ) {
          state.emittedReasoning = true;
          chunks.push({ type: 'reasoning', content: b.thinking });
        } else if (b.type === 'text' && typeof b.text === 'string' && b.text) {
          state.emittedContent = true;
          chunks.push({ type: 'content', content: b.text });
        }
      }
    }
    const u = buildUsageChunk(msg.usage);
    if (u) chunks.push(u);
    return { chunks };
  }

  if (
    type === 'message' &&
    event.role === 'assistant' &&
    typeof event.content === 'string'
  ) {
    if (event.content && (event.delta === true || !state.emittedContent)) {
      state.emittedContent = true;
      chunks.push({ type: 'content', content: event.content });
    }
    return { chunks };
  }

  if (type === 'error') {
    const errText =
      typeof event.error === 'string'
        ? event.error
        : typeof event.message === 'string'
          ? event.message
          : JSON.stringify(event.error ?? event);
    return { chunks, errorMessage: errText };
  }

  if (type === 'result') {
    if (event.is_error === true) {
      const errText =
        typeof event.result === 'string' && event.result
          ? event.result
          : typeof event.error === 'string'
            ? event.error
            : 'CLI execution returned an error';
      return { chunks, errorMessage: errText };
    }
    if (
      typeof event.result === 'string' &&
      event.result &&
      !state.emittedContent
    ) {
      state.emittedContent = true;
      chunks.push({ type: 'content', content: event.result });
    }
    const u = buildUsageChunk(event.usage ?? event.stats);
    if (u) chunks.push(u);
    return { chunks };
  }

  if (typeof event.delta === 'string' && event.delta) {
    state.emittedContent = true;
    chunks.push({ type: 'content', content: event.delta });
    return { chunks };
  }
  if (
    !type &&
    typeof event.content === 'string' &&
    event.content &&
    !state.emittedContent
  ) {
    state.emittedContent = true;
    chunks.push({ type: 'content', content: event.content });
  }
  return { chunks };
}

export async function* streamCliChat(params: {
  pluginId: string;
  model: string;
  messages: ChatMessage[];
  options?: GenerationOptions;
  userId: string;
  accountResolution: ExecutionAccountResolution | null;
  signal?: AbortSignal;
}): AsyncGenerator<PluginStreamChunk, void, unknown> {
  const profileId = params.accountResolution?.account.metadata.cliProfile;
  if (!profileId && params.pluginId !== CODEBUDDY_OAUTH_PLUGIN_ID) {
    throw new ProviderAccountAuthError(
      `No connected profile found for ${params.pluginId}. Sign in from Settings → Accounts.`,
      401
    );
  }

  let cliKey: CliBinaryKey;
  let args: string[];
  let env: NodeJS.ProcessEnv;
  let stdinPrompt: string;

  if (params.pluginId === CLAUDE_OAUTH_PLUGIN_ID) {
    cliKey = 'claude';
    const profileDir = resolveIsolatedProfileDir(
      params.pluginId,
      params.userId,
      profileId!
    );
    const formatted = formatMessagesForCliPrompt(params.messages, false);
    stdinPrompt = formatted.prompt;
    args = [
      '-p',
      '--output-format',
      'stream-json',
      '--verbose',
      '--model',
      params.model,
      '--tools',
      '',
      '--strict-mcp-config',
      '--setting-sources',
      '',
      '--no-session-persistence',
      ...(formatted.systemPrompt
        ? ['--system-prompt', formatted.systemPrompt]
        : []),
    ];
    env = buildClaudeCleanEnv(profileDir);
  } else if (params.pluginId === ANTIGRAVITY_OAUTH_PLUGIN_ID) {
    cliKey = 'agy';
    const profileDir = resolveIsolatedProfileDir(
      params.pluginId,
      params.userId,
      profileId!
    );
    const formatted = formatMessagesForCliPrompt(params.messages, true);
    stdinPrompt = formatted.prompt;
    const isolated = buildAgyIsolatedEnv(profileDir);
    env = isolated.env;
    args = [
      '-p',
      '--output-format',
      'stream-json',
      '--disable-slash-commands',
      '--gemini-dir',
      isolated.geminiDir,
      '--app-data-dir',
      isolated.appDataDir,
      ...(params.model ? ['--model', params.model] : []),
    ];
  } else if (params.pluginId === GEMINI_OAUTH_PLUGIN_ID) {
    cliKey = 'gemini';
    const profileDir = resolveIsolatedProfileDir(
      params.pluginId,
      params.userId,
      profileId!
    );
    const formatted = formatMessagesForCliPrompt(params.messages, true);
    stdinPrompt = formatted.prompt;
    args = [
      '-p',
      '',
      '--output-format',
      'stream-json',
      ...(params.model ? ['-m', params.model] : []),
    ];
    env = buildGeminiCleanEnv(profileDir);
  } else if (params.pluginId === QODER_OAUTH_PLUGIN_ID) {
    const region =
      params.accountResolution?.account.metadata.oauthRegion === 'mainland-cn'
        ? 'mainland-cn'
        : 'global';
    cliKey = region === 'mainland-cn' ? 'qodercn' : 'qoder';
    const profileDir = resolveIsolatedProfileDir(
      params.pluginId,
      params.userId,
      profileId!
    );
    const formatted = formatMessagesForCliPrompt(params.messages, true);
    stdinPrompt = formatted.prompt;
    args = ['-p', '--output-format', 'stream-json'];
    env = buildQoderCleanEnv(profileDir, region, true);
  } else if (params.pluginId === CODEBUDDY_OAUTH_PLUGIN_ID) {
    cliKey = 'codebuddy';
    const formatted = formatMessagesForCliPrompt(params.messages, true);
    stdinPrompt = formatted.prompt;
    args = ['-p', '--output-format', 'stream-json'];
    env = { ...process.env };
  } else {
    throw new ProviderAccountError(
      `CLI chat execution is not configured for ${params.pluginId}`,
      400
    );
  }

  const binaryPath = resolveCliBinary(cliKey);
  if (!binaryPath) {
    throw new ProviderAccountError(
      `CLI binary "${cliKey}" is not installed on this server runtime. Run Libre WebUI natively where "${cliKey}" is available or configure ${cliKey.toUpperCase()}_CLI_PATH.`,
      503
    );
  }

  if (params.signal?.aborted) {
    throw new Error('Chat generation cancelled by client');
  }

  const child = spawnCliProcess(binaryPath, args, {
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const onAbort = () => {
    try {
      child.kill();
    } catch {
      // ignore
    }
  };
  params.signal?.addEventListener('abort', onAbort, { once: true });

  const queue: PluginStreamChunk[] = [];
  let waitResolver: (() => void) | null = null;
  let closed = false;
  let exitCode: number | null = null;
  let stderrText = '';
  let cliErrorMessage: string | undefined;
  let stdoutBuffer = '';
  const state = { emittedContent: false, emittedReasoning: false };

  const wake = () => {
    const resolve = waitResolver;
    waitResolver = null;
    resolve?.();
  };

  const pushChunk = (chunk: PluginStreamChunk) => {
    queue.push(chunk);
    wake();
  };

  child.stdout?.on('data', (buf: Buffer) => {
    stdoutBuffer += buf.toString('utf8');
    const lines = stdoutBuffer.split(/\r?\n/);
    stdoutBuffer = lines.pop() ?? '';
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;
      if (line.startsWith('{')) {
        try {
          const parsed = JSON.parse(line) as Record<string, unknown>;
          const { chunks, errorMessage } = extractCliNdjsonChunks(
            parsed,
            state
          );
          if (errorMessage) {
            cliErrorMessage = errorMessage;
          }
          for (const c of chunks) pushChunk(c);
          continue;
        } catch {
          // fall through to plain text if invalid JSON
        }
      }
      state.emittedContent = true;
      pushChunk({ type: 'content', content: `${line}\n` });
    }
  });

  child.stderr?.on('data', (buf: Buffer) => {
    if (stderrText.length < 16_384) {
      stderrText += buf.toString('utf8');
    }
  });

  child.on('error', err => {
    cliErrorMessage = err.message;
    closed = true;
    wake();
  });

  child.on('close', code => {
    exitCode = code;
    const leftover = stdoutBuffer.trim();
    if (leftover) {
      if (leftover.startsWith('{')) {
        try {
          const parsed = JSON.parse(leftover) as Record<string, unknown>;
          const { chunks, errorMessage } = extractCliNdjsonChunks(
            parsed,
            state
          );
          if (errorMessage) cliErrorMessage = errorMessage;
          for (const c of chunks) pushChunk(c);
        } catch {
          state.emittedContent = true;
          pushChunk({ type: 'content', content: leftover });
        }
      } else {
        state.emittedContent = true;
        pushChunk({ type: 'content', content: leftover });
      }
    }
    closed = true;
    wake();
  });

  try {
    child.stdin?.end(stdinPrompt);

    while (!closed || queue.length > 0) {
      if (queue.length > 0) {
        yield queue.shift()!;
        continue;
      }
      await new Promise<void>(resolve => {
        waitResolver = resolve;
      });
    }

    if (params.signal?.aborted) {
      throw new Error('Chat generation cancelled by client');
    }

    const accountId = params.accountResolution?.account.id;
    const poolId = params.accountResolution?.quotaPool?.id;
    const detail = cliErrorMessage || stderrText.trim();

    if (cliErrorMessage || (exitCode !== null && exitCode !== 0)) {
      const sanitized = redactSensitiveError(
        detail || `CLI exited with code ${String(exitCode ?? 'unknown')}`
      );
      if (QUOTA_ERROR_RE.test(sanitized)) {
        throw new ProviderAccountQuotaError(
          sanitized,
          429,
          accountId ? { accountId, poolId } : undefined
        );
      }
      if (AUTH_ERROR_RE.test(sanitized)) {
        throw new ProviderAccountAuthError(sanitized, 401);
      }
      if (!state.emittedContent || cliErrorMessage) {
        throw new ProviderAccountError(sanitized, 502);
      }
    }

    yield { type: 'done' };
  } finally {
    params.signal?.removeEventListener('abort', onAbort);
    if (!closed && !child.killed) {
      try {
        child.kill();
      } catch {
        // ignore
      }
    }
  }
}

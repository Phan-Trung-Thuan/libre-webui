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

const BEARER_PATTERN = /\bBearer\s+[A-Za-z0-9._\-+=/:]{6,}/gi;
const KV_SECRET_PATTERN =
  /(\b(?:x-api-key|authorization|api[-_]?key|access[-_]?token|refresh[-_]?token|client[-_]?secret)\s*[:=]\s*)(["']?)[^\s"',;}{]{4,}(\2)/gi;
const TOKEN_PREFIX_PATTERN =
  /\b(?:sk|gsk|xai|hf|ghp|gho|github_pat|AIza|AKIA|rk|pk)[-_A-Za-z0-9]{10,}\b/g;
const JWT_PATTERN =
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Scrubs raw credentials, bearer headers, JWTs, and common provider API-key
 * shapes before an error or diagnostic message is logged or returned.
 */
export function redactSensitiveError(
  message: string,
  knownSecrets: readonly (string | null | undefined)[] = []
): string {
  if (!message) return '';
  let scrubbed = message;

  for (const rawSecret of knownSecrets) {
    if (!rawSecret) continue;
    const trimmed = rawSecret.trim();
    if (trimmed.length < 4) continue;
    scrubbed = scrubbed.replace(
      new RegExp(escapeRegExp(trimmed), 'g'),
      '[REDACTED]'
    );
    const encoded = encodeURIComponent(trimmed);
    if (encoded !== trimmed && encoded.length >= 6) {
      scrubbed = scrubbed.replace(
        new RegExp(escapeRegExp(encoded), 'g'),
        '[REDACTED]'
      );
    }
  }

  scrubbed = scrubbed
    .replace(BEARER_PATTERN, 'Bearer [REDACTED]')
    .replace(KV_SECRET_PATTERN, '$1$2[REDACTED]$3')
    .replace(JWT_PATTERN, '[REDACTED_JWT]')
    .replace(TOKEN_PREFIX_PATTERN, '[REDACTED_KEY]');

  return scrubbed;
}

/** Produces a non-sensitive display hint for stored secrets. */
export function maskCredentialHint(
  secret: string | null | undefined
): string | null {
  if (!secret) return null;
  const trimmed = secret.trim();
  if (!trimmed) return null;
  if (trimmed.length <= 8) return '••••';
  const prefixMatch = /^[a-zA-Z]{2,5}[-_]/.exec(trimmed);
  const prefixLen = prefixMatch ? Math.min(prefixMatch[0].length + 2, 6) : 2;
  return `${trimmed.slice(0, prefixLen)}...${trimmed.slice(-4)}`;
}

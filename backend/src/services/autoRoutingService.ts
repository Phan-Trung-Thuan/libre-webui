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
  ChatProviderSelection,
  GenerationOptions,
} from '../types/index.js';
import type { ProviderQuotaPoolView } from '../types/providerAccounts.js';
import { throwIfChatGenerationCancelled } from '../utils/chatCancellation.js';
export { AUTO_CHAT_MODEL } from '../utils/chatProviderSelection.js';
import { getHiddenModels, getModelMetadata } from './modelVisibilityService.js';
import {
  bundledKnowledge,
  knowledgeScorer,
  readResearchedKnowledge,
  type ModelKnowledgeProfile,
} from './modelKnowledge.js';
import ollamaService, { isCloudModel } from './ollamaService.js';
import pluginService from './pluginService.js';
import {
  ProviderAccountQuotaError,
  providerAccountService,
} from './providerAccountService.js';

export interface AutoChatRequirements {
  vision?: boolean;
  tools?: boolean;
  localOnly?: boolean;
  contextCharacters?: number;
  technical?: boolean;
  /** Catalog research does not require fresh quota measurements to select an evaluator. */
  catalogResearch?: boolean;
  query?: string;
  affinity?: { model: string; providerId: string; accountId: string };
}

interface Candidate {
  model: string;
  provider: ChatProviderSelection;
  accountId?: string;
  sessionBound?: boolean;
  score: number;
}

const MAX_AGE = 15 * 60_000;
const refreshingQuota = new Map<string, Promise<unknown>>();

export class AutoRoutingUnavailableError extends ProviderAccountQuotaError {}

export function isAutoQuotaEligible(pool: ProviderQuotaPoolView, now: number) {
  return (
    (pool.status === 'available' || pool.status === 'near_limit') &&
    (pool.concurrencyLimit === null ||
      pool.concurrencyActive < pool.concurrencyLimit) &&
    pool.windows.length > 0 &&
    pool.windows.every(
      window =>
        window.source === 'measured' &&
        window.remaining !== null &&
        window.remaining > 0 &&
        now - window.updatedAt <= MAX_AGE &&
        (window.resetAt === null || window.resetAt > now)
    )
  );
}

export async function resolveAutoChatTarget(
  userId: string,
  options: GenerationOptions,
  requirements: AutoChatRequirements,
  signal?: AbortSignal,
  refreshStaleQuota = true
): Promise<Candidate> {
  const needsThinking = Boolean(options.think);
  const eligible = (capabilities: readonly string[], context: number | null) =>
    (!requirements.vision || capabilities.includes('vision')) &&
    (!requirements.tools || capabilities.includes('tools')) &&
    (!needsThinking ||
      capabilities.includes('thinking') ||
      capabilities.includes('reasoning')) &&
    // shortcut: estimate input size locally, use a model tokenizer when exposed by the catalog.
    (context === null
      ? (requirements.contextCharacters ?? 0) <= 8_000
      : (requirements.contextCharacters ?? 0) <= context * 2);
  const fitScore = (capabilities: readonly string[]) =>
    requirements.technical &&
    (capabilities.includes('reasoning') || capabilities.includes('thinking'))
      ? 20
      : 0;

  const [localModels, hiddenModels, catalog, plugins, metadata, researched] =
    await Promise.all([
      ollamaService.getModels().catch(() => []),
      getHiddenModels(),
      requirements.localOnly
        ? []
        : providerAccountService.getHierarchicalCatalog(userId),
      requirements.localOnly ? [] : pluginService.getAllPlugins(userId),
      getModelMetadata(),
      readResearchedKnowledge(userId).catch(
        (): Record<string, ModelKnowledgeProfile> => ({})
      ),
    ]);
  const scoreKnowledge = knowledgeScorer(requirements.query ?? '');
  const knowledgeBonus = (key: string, fingerprint: string) => {
    const curated = metadata[key];
    const record = researched[key];
    const profile =
      bundledKnowledge[key] ??
      (record?.fingerprint === fingerprint ? record : undefined);
    return scoreKnowledge({
      strengths: curated?.strengths?.length
        ? curated.strengths
        : (profile?.strengths ?? []),
      weaknesses: curated?.weaknesses?.length
        ? curated.weaknesses
        : (profile?.weaknesses ?? []),
    });
  };
  const visible = localModels.filter(
    item =>
      !hiddenModels.includes(item.name) &&
      (!requirements.localOnly || !isCloudModel(item.name))
  );
  const localCandidates =
    options.accountId || requirements.affinity
      ? []
      : await Promise.all(
          // shortcut: bound metadata probes per turn, add cached inventory for larger local catalogs.
          visible.slice(0, 24).map(async item => {
            const defaults = await ollamaService.getModelDefaults(
              item.name,
              signal
            );
            const capabilities = defaults.capabilities ?? [];
            if (
              capabilities.includes('decision') ||
              capabilities.includes('embedding') ||
              !eligible(
                capabilities,
                defaults.options.num_ctx ??
                  defaults.trainedContextLength ??
                  null
              )
            )
              return null;
            return {
              model: item.name,
              provider: { providerType: 'ollama' },
              score:
                100 +
                fitScore(capabilities) +
                knowledgeBonus(item.name, item.digest ?? item.name),
            } satisfies Candidate;
          })
        );

  const candidates: Candidate[] = localCandidates.filter(item => item !== null);
  const now = Date.now();
  let staleCodexAccount: string | undefined;
  for (const provider of catalog) {
    const plugin = plugins.find(
      item => item.id === provider.pluginId && item.active
    );
    if (!plugin || provider.pluginType !== 'completion') continue;
    if (
      requirements.affinity &&
      provider.pluginId !== requirements.affinity.providerId
    )
      continue;
    // Keep the configured account binding per provider, including when it cannot run.
    const node = options.accountId
      ? provider.accounts.find(item => item.account.id === options.accountId)
      : (provider.accounts.find(item => item.account.isDefault) ??
        provider.accounts.find(item => item.account.status === 'active'));
    if (
      !node ||
      node.account.status !== 'active' ||
      !node.account.hasSecret ||
      node.account.authType === 'local_cli' ||
      (requirements.affinity &&
        node.account.id !== requirements.affinity.accountId) ||
      (node.account.tokenExpiresAt !== null &&
        node.account.tokenExpiresAt <= now)
    )
      continue;

    for (const deployment of node.deployments) {
      if (
        !deployment.enabled ||
        hiddenModels.includes(`${provider.pluginId}/${deployment.modelId}`) ||
        (requirements.affinity &&
          deployment.modelId !== requirements.affinity.model) ||
        !plugin.model_map.includes(deployment.modelId) ||
        !eligible(deployment.capabilities, deployment.contextLength)
      )
        continue;
      const profilePoolId = deployment.reasoningProfiles.find(
        profile => profile.effort === options.think && profile.quotaPoolId
      )?.quotaPoolId;
      const poolId = profilePoolId ?? deployment.quotaPoolId;
      const pool =
        node.quotaPools.find(item => item.id === poolId) ??
        node.quotaPools.find(item => item.poolKey === 'default') ??
        node.quotaPools[0];
      const applicable = node.quotaPools.filter(
        item => item.id === pool?.id || item.scopeKind === 'account'
      );
      const usable = requirements.catalogResearch
        ? applicable.every(
            item =>
              item.status !== 'restricted' &&
              item.status !== 'exhausted' &&
              (item.concurrencyLimit === null ||
                item.concurrencyActive < item.concurrencyLimit)
          )
        : applicable.length > 0 &&
          applicable.every(item => isAutoQuotaEligible(item, now));
      if (!usable) {
        if (
          refreshStaleQuota &&
          !requirements.catalogResearch &&
          provider.pluginId === 'codex-oauth' &&
          now - (node.account.lastCheckedAt ?? 0) > 60_000 &&
          applicable.every(
            item => item.status === 'available' || item.status === 'near_limit'
          ) &&
          applicable.some(item =>
            item.windows.some(window => now - window.updatedAt > MAX_AGE)
          )
        ) {
          staleCodexAccount = node.account.id;
        }
        continue;
      }
      candidates.push({
        model: deployment.modelId,
        provider: { providerType: 'plugin', providerId: provider.pluginId },
        accountId: node.account.id,
        sessionBound: node.account.billingKind === 'cli_subscription',
        score:
          fitScore(deployment.capabilities) +
          knowledgeBonus(
            `${provider.pluginId}/${deployment.modelId}`,
            deployment.modelId
          ) +
          (!requirements.catalogResearch && pool?.status === 'available'
            ? 10
            : 0),
      });
    }
  }
  throwIfChatGenerationCancelled(signal);
  candidates.sort(
    (a, b) =>
      b.score - a.score ||
      (a.provider.providerId ?? '').localeCompare(
        b.provider.providerId ?? ''
      ) ||
      a.model.localeCompare(b.model)
  );
  if (!candidates[0]) {
    if (staleCodexAccount) {
      const accountId = staleCodexAccount;
      let refresh = refreshingQuota.get(accountId);
      if (!refresh) {
        refresh = providerAccountService
          .testAccountConnection(accountId, userId)
          .catch(() => undefined)
          .finally(() => refreshingQuota.delete(accountId));
        refreshingQuota.set(accountId, refresh);
      }
      await refresh;
      throwIfChatGenerationCancelled(signal);
      return resolveAutoChatTarget(
        userId,
        options,
        requirements,
        signal,
        false
      );
    }
    throw new AutoRoutingUnavailableError(
      'Auto could not find a model that meets the task and quota requirements. Select a model manually or try again after quota refresh.',
      429
    );
  }
  return candidates[0];
}

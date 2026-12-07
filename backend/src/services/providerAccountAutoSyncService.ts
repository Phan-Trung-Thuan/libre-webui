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

import { getPersistence } from '../persistence/index.js';
import { getCoordinator } from '../platform/coordination/service.js';
import { createLogger } from '../utils/logger.js';
import { encryptionService } from './encryptionService.js';
import pluginService from './pluginService.js';
import { researchNewModels } from './modelKnowledgeResearchService.js';
import providerAccountService, {
  OAUTH_ONLY_PLUGIN_IDS,
} from './providerAccountService.js';

const logger = createLogger('services:provider-account-auto-sync');

const DEFAULT_INTERVAL_MS = 10 * 60 * 1000;
const LEASE_KEY = 'provider-account-auto-sync';
const LEASE_TTL_MS = 9 * 60 * 1000;

function getSyncIntervalMs(): number {
  const configured = Number(process.env.PROVIDER_ACCOUNT_AUTO_SYNC_INTERVAL_MS);
  if (Number.isFinite(configured) && configured >= 1000) {
    return configured;
  }
  return DEFAULT_INTERVAL_MS;
}

class ProviderAccountAutoSyncService {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private stopped = true;
  private running = false;

  start(): void {
    this.stopped = false;
    this.scheduleNextTick();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  private scheduleNextTick(): void {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      void this.tick();
    }, getSyncIntervalMs());
    this.timer.unref();
  }

  private async tick(): Promise<void> {
    if (this.stopped) return;
    const lease = await getCoordinator()
      .acquireLease(LEASE_KEY, LEASE_TTL_MS)
      .catch(error => {
        logger.warn('Auto-sync lease acquisition failed:', error);
        return null;
      });
    if (!lease) {
      this.scheduleNextTick();
      return;
    }
    try {
      await this.runSyncCycle();
      await researchNewModels();
    } catch (error) {
      logger.warn('Auto-sync tick failed:', error);
    } finally {
      await lease.release().catch(() => {});
      this.scheduleNextTick();
    }
  }

  /**
   * Synchronizes model catalogs and refreshes live quotas for all active
   * multi-account connections across plugins without aborting on single errors.
   */
  async runSyncCycle(): Promise<{ synced: number; failed: number }> {
    if (this.running) return { synced: 0, failed: 0 };
    this.running = true;
    let synced = 0;
    let failed = 0;

    try {
      const plugins = await pluginService.getAllPlugins();
      const repo =
        getPersistence(encryptionService).repositories.extensions
          .providerAccounts;

      const pluginIds = Array.from(
        new Set([...OAUTH_ONLY_PLUGIN_IDS, ...plugins.map(plugin => plugin.id)])
      );
      for (const pluginId of pluginIds) {
        const accounts = await repo.listByPlugin(pluginId);
        for (const account of accounts) {
          if (account.status === 'revoked' || account.status === 'disabled') {
            continue;
          }
          try {
            await providerAccountService.refreshAccountCatalogAndQuota(
              account.id,
              account.user_id
            );
            synced += 1;
          } catch (error) {
            failed += 1;
            logger.debug(
              'Auto-sync failed for account %s (%s):',
              account.id,
              pluginId,
              error
            );
          }
        }
      }
      return { synced, failed };
    } finally {
      this.running = false;
    }
  }
}

export const providerAccountAutoSyncService =
  new ProviderAccountAutoSyncService();
export default providerAccountAutoSyncService;

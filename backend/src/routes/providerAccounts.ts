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

import express from 'express';
import rateLimit from '../middleware/sharedRateLimit.js';
import {
  authenticate,
  requireAdmin,
  type AuthenticatedRequest,
} from '../middleware/auth.js';
import codexInteractiveOAuthService from '../services/codexInteractiveOAuthService.js';
import deviceOAuthService from '../services/deviceOAuthService.js';
import {
  deepseekOAuthService,
  importLocalCodebuddyAccount,
  importLocalWorkbuddyAccount,
} from '../services/ccSwitchHttpAdapters.js';
import cliInstallerService from '../services/cliInstallerService.js';
import cliOAuthService from '../services/cliOAuthService.js';
import {
  ANTIGRAVITY_OAUTH_PLUGIN_ID,
  CLAUDE_OAUTH_PLUGIN_ID,
  CODEBUDDY_OAUTH_PLUGIN_ID,
  DEEPSEEK_OAUTH_PLUGIN_ID,
  GEMINI_OAUTH_PLUGIN_ID,
  GITHUB_COPILOT_PLUGIN_ID,
  KIMI_OAUTH_PLUGIN_ID,
  QODER_OAUTH_PLUGIN_ID,
  WORKBUDDY_ACCOUNT_PLUGIN_ID,
  XAI_OAUTH_PLUGIN_ID,
} from '../services/oauthProviderAdapters.js';
import providerAccountService, {
  OAUTH_ONLY_PLUGIN_IDS,
  ProviderAccountError,
  ProviderAccountQuotaError,
} from '../services/providerAccountService.js';
import type { ProviderAccountBillingKind } from '../types/index.js';
import { createLogger } from '../utils/logger.js';
import { redactSensitiveError } from '../utils/secretRedaction.js';

const logger = createLogger('routes:provider-accounts');
const router = express.Router();

const providerAccountsRateLimit = rateLimit({
  keyPrefix: 'provider-accounts',
  windowMs: 15 * 60 * 1000,
  max: 300,
  standardHeaders: true,
  legacyHeaders: false,
});

router.use(providerAccountsRateLimit, authenticate);

const param = (value: string | string[]): string =>
  Array.isArray(value) ? value[0] : value;

const VALID_BILLING_KINDS = new Set<ProviderAccountBillingKind>([
  'api_usage',
  'cli_subscription',
  'local',
  'gateway',
]);

const parseBillingKind = (
  value: unknown
): ProviderAccountBillingKind | undefined => {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  const trimmed = value.trim() as ProviderAccountBillingKind;
  if (!VALID_BILLING_KINDS.has(trimmed)) {
    throw new ProviderAccountError(`Invalid billingKind: ${trimmed}`, 400);
  }
  return trimmed;
};

const requireUserId = (req: AuthenticatedRequest): string => {
  const userId = req.user?.userId;
  if (!userId) {
    throw new ProviderAccountError(
      'Authenticated user context is required',
      401
    );
  }
  return userId;
};

const handleError = (
  res: express.Response,
  error: unknown,
  fallback: string
): void => {
  const rawMessage = error instanceof Error ? error.message : fallback;
  const scrubbed = redactSensitiveError(rawMessage) || fallback;
  if (error instanceof ProviderAccountQuotaError) {
    res.status(error.statusCode).json({
      success: false,
      error: scrubbed,
      message: scrubbed,
      ...(error.details ? { details: error.details } : {}),
    });
    return;
  }
  if (error instanceof ProviderAccountError) {
    res.status(error.statusCode).json({
      success: false,
      error: scrubbed,
      message: scrubbed,
    });
    return;
  }
  logger.error(`${fallback}: ${scrubbed}`);
  res.status(500).json({
    success: false,
    error: scrubbed,
    message: scrubbed,
  });
};

router.get('/', async (req: AuthenticatedRequest, res) => {
  try {
    const userId = requireUserId(req);
    const pluginId =
      typeof req.query.pluginId === 'string' && req.query.pluginId.trim()
        ? req.query.pluginId.trim()
        : undefined;
    const billingKind = parseBillingKind(req.query.billingKind);
    const data = await providerAccountService.listAccounts(userId, {
      ...(pluginId ? { pluginId } : {}),
      ...(billingKind ? { billingKind } : {}),
    });
    res.json({ success: true, data });
  } catch (error) {
    handleError(res, error, 'Failed to list provider accounts');
  }
});

router.post('/', async (req: AuthenticatedRequest, res) => {
  try {
    const userId = requireUserId(req);
    const data = await providerAccountService.createAccount(
      userId,
      req.body ?? {}
    );
    res.status(201).json({ success: true, data });
  } catch (error) {
    handleError(res, error, 'Failed to create provider account');
  }
});

router.get('/catalog', async (req: AuthenticatedRequest, res) => {
  try {
    const userId = requireUserId(req);
    const pluginId =
      typeof req.query.pluginId === 'string' && req.query.pluginId.trim()
        ? req.query.pluginId.trim()
        : undefined;
    const data = await providerAccountService.getHierarchicalCatalog(
      userId,
      pluginId
    );
    res.json({ success: true, data });
  } catch (error) {
    handleError(res, error, 'Failed to load hierarchical model catalog');
  }
});

router.get('/quotas', async (req: AuthenticatedRequest, res) => {
  try {
    const userId = requireUserId(req);
    const pluginId =
      typeof req.query.pluginId === 'string' && req.query.pluginId.trim()
        ? req.query.pluginId.trim()
        : undefined;
    const accountId =
      typeof req.query.accountId === 'string' && req.query.accountId.trim()
        ? req.query.accountId.trim()
        : undefined;
    const billingKind = parseBillingKind(req.query.billingKind);
    const data = await providerAccountService.getQuotaDashboard(userId, {
      ...(pluginId ? { pluginId } : {}),
      ...(accountId ? { accountId } : {}),
      ...(billingKind ? { billingKind } : {}),
    });
    res.json({ success: true, data });
  } catch (error) {
    handleError(res, error, 'Failed to load quota dashboard');
  }
});

router.get('/capabilities', async (req: AuthenticatedRequest, res) => {
  try {
    const userId = requireUserId(req);
    const pluginId =
      typeof req.query.pluginId === 'string' ? req.query.pluginId.trim() : '';
    const data = await providerAccountService.getProviderAuthCapabilities(
      userId,
      pluginId,
      { isAdmin: req.user?.role === 'admin' }
    );
    res.json({ success: true, data });
  } catch (error) {
    handleError(res, error, 'Failed to resolve provider auth capabilities');
  }
});

router.post('/oauth/codex/start', async (req: AuthenticatedRequest, res) => {
  try {
    const userId = requireUserId(req);
    const targetAccountId =
      typeof req.body?.targetAccountId === 'string'
        ? req.body.targetAccountId.trim()
        : undefined;
    const data = await codexInteractiveOAuthService.startLoginSession(userId, {
      pluginId: 'codex-oauth',
      ...(targetAccountId ? { targetAccountId } : {}),
    });
    res.status(201).json({ success: true, data });
  } catch (error) {
    handleError(res, error, 'Failed to start ChatGPT OAuth login');
  }
});

router.post(
  '/oauth/:pluginId/start',
  async (req: AuthenticatedRequest, res) => {
    try {
      const userId = requireUserId(req);
      const pluginId = param(req.params.pluginId).trim();
      if (!OAUTH_ONLY_PLUGIN_IDS.has(pluginId)) {
        throw new ProviderAccountError(
          `Interactive OAuth is not supported for plugin ${pluginId}`,
          400
        );
      }
      const targetAccountId =
        typeof req.body?.targetAccountId === 'string'
          ? req.body.targetAccountId.trim()
          : undefined;
      const regionParam =
        typeof req.body?.region === 'string'
          ? req.body.region.trim()
          : undefined;
      const region =
        regionParam === 'mainland-cn' || regionParam === 'global'
          ? regionParam
          : undefined;
      const githubDomain =
        typeof req.body?.githubDomain === 'string'
          ? req.body.githubDomain.trim()
          : undefined;

      let data;
      if (pluginId === 'codex-oauth') {
        data = await codexInteractiveOAuthService.startLoginSession(userId, {
          pluginId,
          ...(targetAccountId ? { targetAccountId } : {}),
        });
      } else if (
        pluginId === GITHUB_COPILOT_PLUGIN_ID ||
        pluginId === XAI_OAUTH_PLUGIN_ID ||
        pluginId === KIMI_OAUTH_PLUGIN_ID
      ) {
        data = await deviceOAuthService.startLoginSession(userId, {
          pluginId,
          ...(targetAccountId ? { targetAccountId } : {}),
          ...(region ? { region } : {}),
          ...(githubDomain ? { githubDomain } : {}),
        });
      } else if (pluginId === DEEPSEEK_OAUTH_PLUGIN_ID) {
        data = await deepseekOAuthService.startSession(userId, targetAccountId);
      } else if (
        pluginId === CLAUDE_OAUTH_PLUGIN_ID ||
        pluginId === ANTIGRAVITY_OAUTH_PLUGIN_ID ||
        pluginId === GEMINI_OAUTH_PLUGIN_ID ||
        pluginId === QODER_OAUTH_PLUGIN_ID
      ) {
        data = await cliOAuthService.startSession(userId, pluginId, {
          ...(targetAccountId ? { targetAccountId } : {}),
          ...(region ? { region } : {}),
        });
      } else {
        throw new ProviderAccountError(
          `Interactive OAuth start is not supported for ${pluginId}; use local session import instead.`,
          400
        );
      }
      res.status(201).json({ success: true, data });
    } catch (error) {
      handleError(res, error, 'Failed to start OAuth login');
    }
  }
);

router.post(
  '/oauth/:pluginId/import-local',
  async (req: AuthenticatedRequest, res) => {
    try {
      const userId = requireUserId(req);
      const pluginId = param(req.params.pluginId).trim();
      const regionParam =
        typeof req.body?.region === 'string'
          ? req.body.region.trim()
          : undefined;
      const region =
        regionParam === 'mainland-cn' || regionParam === 'global'
          ? regionParam
          : undefined;

      let data;
      if (pluginId === CODEBUDDY_OAUTH_PLUGIN_ID) {
        data = await importLocalCodebuddyAccount(userId);
      } else if (pluginId === WORKBUDDY_ACCOUNT_PLUGIN_ID) {
        data = await importLocalWorkbuddyAccount(userId);
      } else if (
        pluginId === CLAUDE_OAUTH_PLUGIN_ID ||
        pluginId === ANTIGRAVITY_OAUTH_PLUGIN_ID ||
        pluginId === GEMINI_OAUTH_PLUGIN_ID ||
        pluginId === QODER_OAUTH_PLUGIN_ID
      ) {
        data = await cliOAuthService.importLocalAccount(userId, pluginId, {
          ...(region ? { region } : {}),
        });
      } else {
        throw new ProviderAccountError(
          `Local session import is not supported for plugin ${pluginId}`,
          400
        );
      }
      res.status(201).json({ success: true, data });
    } catch (error) {
      handleError(res, error, 'Failed to import local account session');
    }
  }
);

router.post(
  '/oauth/:pluginId/install-cli',
  requireAdmin,
  async (req: AuthenticatedRequest, res) => {
    try {
      const userId = requireUserId(req);
      const pluginId = param(req.params.pluginId).trim();
      const regionParam =
        typeof req.body?.region === 'string'
          ? req.body.region.trim()
          : undefined;
      const region =
        regionParam === 'mainland-cn' || regionParam === 'global'
          ? regionParam
          : undefined;
      const job = await cliInstallerService.startInstall(userId, pluginId, {
        ...(region ? { region } : {}),
      });
      res
        .status(job.status === 'completed' ? 200 : 202)
        .json({ success: true, data: job });
    } catch (error) {
      handleError(res, error, 'Failed to install provider CLI');
    }
  }
);

router.get(
  '/oauth/:pluginId/install-status',
  async (req: AuthenticatedRequest, res) => {
    try {
      requireUserId(req);
      const pluginId = param(req.params.pluginId).trim();
      const regionParam =
        typeof req.query.region === 'string'
          ? req.query.region.trim()
          : undefined;
      const region: 'global' | 'mainland-cn' =
        regionParam === 'mainland-cn' ? 'mainland-cn' : 'global';
      const [rt, job] = await Promise.all([
        cliOAuthService.getCliRuntimeStatus(pluginId, region),
        Promise.resolve(cliInstallerService.getInstallStatus(pluginId, region)),
      ]);
      res.json({
        success: true,
        data: {
          job,
          cliDetected: rt.available,
          cliName: rt.cliName,
          binaryPath: rt.binaryPath,
        },
      });
    } catch (error) {
      handleError(res, error, 'Failed to fetch CLI installation status');
    }
  }
);

router.post(
  '/oauth/sessions/:sessionId/submit',
  async (req: AuthenticatedRequest, res) => {
    try {
      const userId = requireUserId(req);
      const sessionId = param(req.params.sessionId);
      const responseText =
        typeof req.body?.response === 'string' ? req.body.response : '';
      const data = await cliOAuthService.submitPaste(
        sessionId,
        userId,
        responseText
      );
      res.json({ success: true, data });
    } catch (error) {
      handleError(res, error, 'Failed to submit OAuth authorization code');
    }
  }
);

router.get(
  '/oauth/sessions/:sessionId',
  async (req: AuthenticatedRequest, res) => {
    try {
      const userId = requireUserId(req);
      const sessionId = param(req.params.sessionId);
      let data;
      if (deviceOAuthService.hasSession(sessionId)) {
        data = deviceOAuthService.getSessionStatus(sessionId, userId);
      } else {
        const cliView = cliOAuthService.getSession(sessionId, userId);
        if (cliView) {
          data = cliView;
        } else {
          const dshView = deepseekOAuthService.getSession(sessionId, userId);
          data =
            dshView ??
            codexInteractiveOAuthService.getSessionStatus(sessionId, userId);
        }
      }
      res.json({ success: true, data });
    } catch (error) {
      handleError(res, error, 'Failed to fetch OAuth login session');
    }
  }
);

router.post(
  '/oauth/sessions/:sessionId/cancel',
  async (req: AuthenticatedRequest, res) => {
    try {
      const userId = requireUserId(req);
      const sessionId = param(req.params.sessionId);
      let data;
      if (deviceOAuthService.hasSession(sessionId)) {
        data = deviceOAuthService.cancelSession(sessionId, userId);
      } else {
        const cliView = cliOAuthService.cancelSession(sessionId, userId);
        if (cliView) {
          data = cliView;
        } else {
          const dshView = await deepseekOAuthService.cancelSession(
            sessionId,
            userId
          );
          data =
            dshView ??
            codexInteractiveOAuthService.cancelSession(sessionId, userId);
        }
      }
      res.json({ success: true, data });
    } catch (error) {
      handleError(res, error, 'Failed to cancel OAuth login session');
    }
  }
);

router.post('/codex-cli-follow', async (req: AuthenticatedRequest, res) => {
  try {
    const userId = requireUserId(req);
    const displayName =
      typeof req.body?.displayName === 'string'
        ? req.body.displayName
        : undefined;
    const setAsDefault =
      typeof req.body?.setAsDefault === 'boolean'
        ? req.body.setAsDefault
        : undefined;
    const data = await providerAccountService.configureCodexCliFollowAccount(
      userId,
      {
        ...(displayName !== undefined ? { displayName } : {}),
        ...(setAsDefault !== undefined ? { setAsDefault } : {}),
      }
    );
    res.json({ success: true, data });
  } catch (error) {
    handleError(res, error, 'Failed to configure Codex CLI session account');
  }
});

router.get('/:accountId', async (req: AuthenticatedRequest, res) => {
  try {
    const userId = requireUserId(req);
    const account = await providerAccountService.getAccount(
      param(req.params.accountId),
      userId
    );
    if (!account) {
      res.status(404).json({
        success: false,
        error: 'Provider account not found',
        message: 'Provider account not found',
      });
      return;
    }
    res.json({ success: true, data: account });
  } catch (error) {
    handleError(res, error, 'Failed to get provider account');
  }
});

router.put('/:accountId', async (req: AuthenticatedRequest, res) => {
  try {
    const userId = requireUserId(req);
    const data = await providerAccountService.updateAccount(
      param(req.params.accountId),
      userId,
      req.body ?? {}
    );
    res.json({ success: true, data });
  } catch (error) {
    handleError(res, error, 'Failed to update provider account');
  }
});

router.post('/:accountId/default', async (req: AuthenticatedRequest, res) => {
  try {
    const userId = requireUserId(req);
    const data = await providerAccountService.setDefaultAccount(
      param(req.params.accountId),
      userId
    );
    res.json({ success: true, data });
  } catch (error) {
    handleError(res, error, 'Failed to switch default provider account');
  }
});

router.post('/:accountId/test', async (req: AuthenticatedRequest, res) => {
  try {
    const userId = requireUserId(req);
    const data = await providerAccountService.testAccountConnection(
      param(req.params.accountId),
      userId
    );
    res.json({ success: true, data });
  } catch (error) {
    handleError(res, error, 'Failed to test provider account connection');
  }
});

router.post('/:accountId/revoke', async (req: AuthenticatedRequest, res) => {
  try {
    const userId = requireUserId(req);
    const data = await providerAccountService.revokeAccount(
      param(req.params.accountId),
      userId
    );
    res.json({ success: true, data });
  } catch (error) {
    handleError(res, error, 'Failed to revoke provider account');
  }
});

router.delete('/:accountId', async (req: AuthenticatedRequest, res) => {
  try {
    const userId = requireUserId(req);
    const deleted = await providerAccountService.deleteAccount(
      param(req.params.accountId),
      userId
    );
    if (!deleted) {
      res.status(404).json({
        success: false,
        error: 'Provider account not found',
        message: 'Provider account not found',
      });
      return;
    }
    res.json({ success: true, data: { deleted: true } });
  } catch (error) {
    handleError(res, error, 'Failed to delete provider account');
  }
});

router.post(
  '/:accountId/sync-catalog',
  async (req: AuthenticatedRequest, res) => {
    try {
      const userId = requireUserId(req);
      const bodyModels = Array.isArray(req.body?.models)
        ? req.body.models.filter(
            (item: unknown): item is string => typeof item === 'string'
          )
        : undefined;
      const source =
        req.body?.source === 'discovered' ||
        req.body?.source === 'manifest' ||
        req.body?.source === 'manual'
          ? req.body.source
          : undefined;
      const data = await providerAccountService.syncAccountCatalog(
        param(req.params.accountId),
        userId,
        bodyModels,
        source ? { source } : undefined
      );
      res.json({ success: true, data });
    } catch (error) {
      handleError(res, error, 'Failed to sync account catalog');
    }
  }
);

router.put('/:accountId/quotas', async (req: AuthenticatedRequest, res) => {
  try {
    const userId = requireUserId(req);
    const data = await providerAccountService.upsertQuotaPool(
      param(req.params.accountId),
      userId,
      req.body ?? {}
    );
    res.json({ success: true, data });
  } catch (error) {
    handleError(res, error, 'Failed to update quota pool');
  }
});

router.delete(
  '/:accountId/quotas/:poolId',
  async (req: AuthenticatedRequest, res) => {
    try {
      const userId = requireUserId(req);
      const deleted = await providerAccountService.deleteQuotaPool(
        param(req.params.accountId),
        param(req.params.poolId),
        userId
      );
      if (!deleted) {
        res.status(404).json({
          success: false,
          error: 'Quota pool not found',
          message: 'Quota pool not found',
        });
        return;
      }
      res.json({ success: true, data: { deleted: true } });
    } catch (error) {
      handleError(res, error, 'Failed to delete quota pool');
    }
  }
);

router.put(
  '/:accountId/deployments/:deploymentId',
  async (req: AuthenticatedRequest, res) => {
    try {
      const userId = requireUserId(req);
      const data = await providerAccountService.updateDeploymentBinding(
        param(req.params.accountId),
        param(req.params.deploymentId),
        userId,
        req.body ?? {}
      );
      res.json({ success: true, data });
    } catch (error) {
      handleError(res, error, 'Failed to update deployment binding');
    }
  }
);

export default router;

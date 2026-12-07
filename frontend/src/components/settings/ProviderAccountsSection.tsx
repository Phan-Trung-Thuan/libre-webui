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

import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from 'react';
import {
  AlertTriangle,
  Ban,
  Check,
  CheckCircle2,
  ChevronDown,
  Clock,
  Copy,
  Download,
  ExternalLink,
  Eye,
  EyeOff,
  Info,
  KeyRound,
  Loader2,
  LogIn,
  Plus,
  RefreshCw,
  RotateCcw,
  Send,
  ShieldAlert,
  Star,
  Terminal,
  Trash2,
  Wifi,
  X,
  XCircle,
} from 'lucide-react';
import { toast } from 'react-hot-toast';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui';
import type {
  CodexOAuthLoginSessionView,
  HierarchicalCatalogAccountNode,
  ProviderAccountAuthType,
  ProviderAccountBillingKind,
  ProviderAccountStatus,
  ProviderAccountView,
  ProviderAuthCapabilities,
} from '@/types';
import { providerAccountsApi } from '@/utils/api';
import {
  BILLING_KIND_ORDER,
  formatResetCountdown,
  formatWindowRemaining,
  getWindowUtilizationPercent,
  groupAccountsByBillingKind,
  isAccountExpiringSoon,
  OAUTH_ONLY_PLUGIN_IDS,
} from '@/utils/providerQuotas';

const CODEX_CLI_FOLLOW_PROFILE = 'codex_cli_follow';

interface ProviderAccountsSectionProps {
  initialOAuthSession?: CodexOAuthLoginSessionView;
  onAssistantOAuthCompleted?: () => void;
  pluginId: string;
  pluginName: string;
  pluginModels?: string[];
  onAccountsChanged?: () => void;
  onCapabilitiesLoaded?: (
    capabilities: ProviderAuthCapabilities | null
  ) => void;
  onRegionChange?: (region: 'global' | 'mainland-cn') => void;
  refreshTrigger?: number;
}

const AUTH_TYPES: readonly ProviderAccountAuthType[] = [
  'api_key',
  'oauth',
  'device_login',
  'local_cli',
  'gateway',
];

const extractErrorMessage = (error: unknown, fallback: string): string => {
  if (
    error &&
    typeof error === 'object' &&
    'response' in error &&
    error.response &&
    typeof error.response === 'object' &&
    'data' in error.response &&
    error.response.data &&
    typeof error.response.data === 'object'
  ) {
    const data = error.response.data as { error?: unknown; message?: unknown };
    if (typeof data.error === 'string' && data.error.trim()) {
      return data.error;
    }
    if (typeof data.message === 'string' && data.message.trim()) {
      return data.message;
    }
  }
  if (error instanceof Error && error.message.trim()) {
    return error.message;
  }
  return fallback;
};

const defaultBillingKindForAuth = (
  authType: ProviderAccountAuthType
): ProviderAccountBillingKind => {
  switch (authType) {
    case 'oauth':
    case 'device_login':
      return 'cli_subscription';
    case 'local_cli':
      return 'local';
    case 'gateway':
      return 'gateway';
    default:
      return 'api_usage';
  }
};

function AccountStatusBadge({ status }: { status: ProviderAccountStatus }) {
  const { t } = useTranslation();

  switch (status) {
    case 'active':
      return (
        <span className='inline-flex items-center gap-1 rounded-full bg-green-100 px-2 py-0.5 text-[11px] font-medium text-green-800 dark:bg-green-900/30 dark:text-green-300'>
          <CheckCircle2 className='h-3 w-3 shrink-0' aria-hidden='true' />
          {t(`providerAccounts.statuses.${status}`)}
        </span>
      );
    case 'rate_limited':
      return (
        <span className='inline-flex items-center gap-1 rounded-full bg-amber-100 px-2 py-0.5 text-[11px] font-medium text-amber-800 dark:bg-amber-900/30 dark:text-amber-300'>
          <AlertTriangle className='h-3 w-3 shrink-0' aria-hidden='true' />
          {t(`providerAccounts.statuses.${status}`)}
        </span>
      );
    case 'expired':
      return (
        <span className='inline-flex items-center gap-1 rounded-full bg-orange-100 px-2 py-0.5 text-[11px] font-medium text-orange-800 dark:bg-orange-900/30 dark:text-orange-300'>
          <Clock className='h-3 w-3 shrink-0' aria-hidden='true' />
          {t(`providerAccounts.statuses.${status}`)}
        </span>
      );
    case 'revoked':
      return (
        <span className='inline-flex items-center gap-1 rounded-full bg-red-100 px-2 py-0.5 text-[11px] font-medium text-red-800 dark:bg-red-900/30 dark:text-red-300'>
          <Ban className='h-3 w-3 shrink-0' aria-hidden='true' />
          {t(`providerAccounts.statuses.${status}`)}
        </span>
      );
    case 'error':
      return (
        <span className='inline-flex items-center gap-1 rounded-full bg-red-100 px-2 py-0.5 text-[11px] font-medium text-red-800 dark:bg-red-900/30 dark:text-red-300'>
          <XCircle className='h-3 w-3 shrink-0' aria-hidden='true' />
          {t(`providerAccounts.statuses.${status}`)}
        </span>
      );
    default:
      return (
        <span className='inline-flex items-center gap-1 rounded-full bg-gray-100 px-2 py-0.5 text-[11px] font-medium text-gray-700 dark:bg-dark-200 dark:text-gray-300'>
          <XCircle className='h-3 w-3 shrink-0' aria-hidden='true' />
          {t(`providerAccounts.statuses.${status}`)}
        </span>
      );
  }
}

export function ProviderAccountsSection({
  pluginId,
  pluginName,
  pluginModels = [],
  onAccountsChanged,
  onCapabilitiesLoaded,
  onRegionChange,
  refreshTrigger,
  initialOAuthSession,
  onAssistantOAuthCompleted,
}: ProviderAccountsSectionProps) {
  const { t } = useTranslation();
  const baseId = useId();
  const [accounts, setAccounts] = useState<ProviderAccountView[]>([]);
  const [capabilities, setCapabilities] =
    useState<ProviderAuthCapabilities | null>(null);
  const [catalogNodes, setCatalogNodes] = useState<
    Record<string, HierarchicalCatalogAccountNode>
  >({});
  const [loading, setLoading] = useState(true);
  const [busyAccountId, setBusyAccountId] = useState<string | null>(null);
  const [testingAccountId, setTestingAccountId] = useState<string | null>(null);

  // Interactive OAuth session state
  const [oauthSession, setOauthSession] =
    useState<CodexOAuthLoginSessionView | null>(initialOAuthSession ?? null);
  const [startingOAuth, setStartingOAuth] = useState(false);
  const [lastOAuthTargetId, setLastOAuthTargetId] = useState<
    string | undefined
  >(undefined);
  const [kimiRegion, setKimiRegion] = useState<'mainland-cn' | 'global'>(
    'mainland-cn'
  );
  const [copiedCode, setCopiedCode] = useState(false);
  const [pasteInput, setPasteInput] = useState('');
  const [submittingPaste, setSubmittingPaste] = useState(false);
  const [importingLocal, setImportingLocal] = useState(false);

  // Account create / edit drawer state
  const [showForm, setShowForm] = useState(false);
  const [editingAccount, setEditingAccount] =
    useState<ProviderAccountView | null>(null);
  const [oauthSelectorOpen, setOauthSelectorOpen] = useState(false);
  const [selectedOAuthTarget, setSelectedOAuthTarget] = useState<string>('');
  const [savingForm, setSavingForm] = useState(false);
  const [showSecret, setShowSecret] = useState(false);
  const [displayName, setDisplayName] = useState('');
  const [authType, setAuthType] = useState<ProviderAccountAuthType>('api_key');
  const [billingKind, setBillingKind] =
    useState<ProviderAccountBillingKind>('api_usage');
  const [planName, setPlanName] = useState('');
  const [secretInput, setSecretInput] = useState('');
  const [expiresAtInput, setExpiresAtInput] = useState('');
  const [setAsDefault, setSetAsDefault] = useState(true);
  const onCapabilitiesLoadedRef = useRef(onCapabilitiesLoaded);
  useEffect(() => {
    onCapabilitiesLoadedRef.current = onCapabilitiesLoaded;
  }, [onCapabilitiesLoaded]);
  const lastRefreshTriggerRef = useRef(refreshTrigger ?? 0);

  const fetchAccountSnapshot = useCallback(async () => {
    const [accountsRes, catalogRes, capsRes] = await Promise.all([
      providerAccountsApi.listAccounts({ pluginId }),
      providerAccountsApi.getHierarchicalCatalog(pluginId),
      providerAccountsApi.getCapabilities(pluginId).catch(() => null),
    ]);
    const nextAccounts =
      accountsRes.success && accountsRes.data ? accountsRes.data : [];
    const nextCapabilities =
      capsRes && capsRes.success && capsRes.data ? capsRes.data : null;
    const nextNodes: Record<string, HierarchicalCatalogAccountNode> = {};
    if (catalogRes.success && catalogRes.data) {
      for (const provider of catalogRes.data) {
        for (const node of provider.accounts) {
          nextNodes[node.account.id] = node;
        }
      }
    }
    return { nextAccounts, nextNodes, nextCapabilities };
  }, [pluginId]);

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const { nextAccounts, nextNodes, nextCapabilities } =
        await fetchAccountSnapshot();
      setAccounts(nextAccounts);
      setCatalogNodes(nextNodes);
      setCapabilities(nextCapabilities);
      onCapabilitiesLoadedRef.current?.(nextCapabilities);
    } catch (error) {
      toast.error(
        extractErrorMessage(error, t('providerAccounts.toast.loadFailed'))
      );
    } finally {
      setLoading(false);
    }
  }, [fetchAccountSnapshot, t]);

  useEffect(() => {
    let active = true;
    fetchAccountSnapshot()
      .then(({ nextAccounts, nextNodes, nextCapabilities }) => {
        if (!active) return;
        setAccounts(nextAccounts);
        setCatalogNodes(nextNodes);
        setCapabilities(nextCapabilities);
        onCapabilitiesLoadedRef.current?.(nextCapabilities);
      })
      .catch(error => {
        if (!active) return;
        toast.error(
          extractErrorMessage(error, t('providerAccounts.toast.loadFailed'))
        );
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [fetchAccountSnapshot, t]);

  useEffect(() => {
    const nextTrigger = refreshTrigger ?? 0;
    if (nextTrigger > lastRefreshTriggerRef.current) {
      lastRefreshTriggerRef.current = nextTrigger;
      void loadData();
    } else {
      lastRefreshTriggerRef.current = nextTrigger;
    }
  }, [refreshTrigger, loadData]);

  useEffect(() => {
    if (!oauthSession || oauthSession.status !== 'pending') return;
    let cancelled = false;
    const pollInterval =
      oauthSession.flowType === 'device_code'
        ? Math.max(
            1500,
            Math.min(3000, (oauthSession.pollIntervalSeconds ?? 2) * 1000)
          )
        : 1500;
    const timer = window.setInterval(() => {
      providerAccountsApi
        .getCodexOAuthSession(oauthSession.sessionId)
        .then(res => {
          if (cancelled || !res.success || !res.data) return;
          const next = res.data;
          setOauthSession(next);
          if (next.status === 'completed') {
            if (next.sessionId === initialOAuthSession?.sessionId)
              onAssistantOAuthCompleted?.();
            void loadData();
            onAccountsChanged?.();
            if (next.account) {
              setSelectedOAuthTarget(next.account.id);
              setDisplayName(next.account.displayName);
              setPlanName(next.account.planName ?? '');
              setSetAsDefault(next.account.isDefault);
              setEditingAccount(prev => (prev ? next.account! : prev));
            }
            toast.success(
              t('providerAccounts.oauth.toastCompleted', {
                name: pluginName,
                defaultValue: t('providerAccounts.chatgpt.toastCompleted'),
              })
            );
          }
        })
        .catch(() => undefined);
    }, pollInterval);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [
    oauthSession,
    loadData,
    onAccountsChanged,
    pluginName,
    t,
    initialOAuthSession,
    onAssistantOAuthCompleted,
  ]);

  const isOAuthOnlyPlugin = OAUTH_ONLY_PLUGIN_IDS.has(pluginId);
  const isLocalImportOnly = capabilities?.oauthFlowType === 'local_import';
  const canInteractiveLogin =
    Boolean(capabilities?.interactiveOAuth.supported) && !isLocalImportOnly;
  const canImportLocal = Boolean(capabilities?.interactiveOAuth.canImportLocal);
  const isInteractiveOAuth = isOAuthOnlyPlugin;
  const isCodexPlugin = pluginId === 'codex-oauth';
  const activeRegion: 'mainland-cn' | 'global' =
    capabilities?.oauthRegions && capabilities.oauthRegions.includes(kimiRegion)
      ? kimiRegion
      : (capabilities?.oauthRegions?.[0] ?? 'global');
  const allowedAuthTypes = useMemo(
    () =>
      capabilities?.supportedAuthTypes.length
        ? capabilities.supportedAuthTypes
        : AUTH_TYPES,
    [capabilities]
  );

  const groupedAccounts = useMemo(
    () => groupAccountsByBillingKind(accounts),
    [accounts]
  );

  const interactiveOAuthAccounts = useMemo(
    () =>
      accounts.filter(
        account =>
          account.authType !== 'local_cli' && account.status !== 'revoked'
      ),
    [accounts]
  );

  const resetForm = () => {
    setEditingAccount(null);
    setOauthSelectorOpen(false);
    setSelectedOAuthTarget('');
    setDisplayName('');
    const fallbackAuth = allowedAuthTypes[0] ?? 'api_key';
    setAuthType(fallbackAuth);
    setBillingKind(
      capabilities?.defaultBillingKind ??
        defaultBillingKindForAuth(fallbackAuth)
    );
    setPlanName('');
    setSecretInput('');
    setExpiresAtInput('');
    setSetAsDefault(accounts.length === 0);
    setShowSecret(false);
    setShowForm(false);
  };

  const openCreateForm = () => {
    setEditingAccount(null);
    setOauthSelectorOpen(false);
    if (isInteractiveOAuth) {
      const existingFollow = isCodexPlugin
        ? accounts.find(
            acc =>
              acc.authType === 'local_cli' &&
              acc.metadata.cliProfile === CODEX_CLI_FOLLOW_PROFILE
          )
        : undefined;
      const preferred =
        accounts.find(acc => acc.isDefault && acc.status !== 'revoked') ??
        interactiveOAuthAccounts[0];
      if (preferred) {
        setSelectedOAuthTarget(
          preferred.authType === 'local_cli' ? 'follow_cli' : preferred.id
        );
        setDisplayName(preferred.displayName);
        setPlanName(preferred.planName ?? '');
        setSetAsDefault(false);
      } else if (
        isCodexPlugin &&
        (existingFollow ||
          (capabilities?.codexCliSession.permitted &&
            capabilities.codexCliSession.available))
      ) {
        setSelectedOAuthTarget('follow_cli');
        setDisplayName(
          existingFollow?.displayName ??
            t('providerAccounts.chatgpt.followCliLabel')
        );
        setPlanName(
          capabilities?.codexCliSession.activeAccount?.planName ?? ''
        );
        setSetAsDefault(accounts.length === 0);
      } else {
        setSelectedOAuthTarget('');
        setDisplayName('');
        setPlanName('');
        setSetAsDefault(accounts.length === 0);
      }
      setAuthType(
        capabilities?.oauthFlowType === 'device_code' ? 'device_login' : 'oauth'
      );
      setBillingKind('cli_subscription');
    } else {
      const initialAuth = allowedAuthTypes[0] ?? 'api_key';
      setSelectedOAuthTarget('');
      setDisplayName('');
      setAuthType(initialAuth);
      setBillingKind(
        capabilities?.defaultBillingKind ??
          defaultBillingKindForAuth(initialAuth)
      );
      setPlanName('');
      setSetAsDefault(accounts.length === 0);
    }
    setSecretInput('');
    setExpiresAtInput('');
    setShowSecret(false);
    setShowForm(true);
  };

  const openEditForm = (account: ProviderAccountView) => {
    setEditingAccount(account);
    setOauthSelectorOpen(false);
    setSelectedOAuthTarget(
      account.authType === 'local_cli' &&
        account.metadata.cliProfile === CODEX_CLI_FOLLOW_PROFILE
        ? 'follow_cli'
        : account.id
    );
    setDisplayName(account.displayName);
    setAuthType(account.authType);
    setBillingKind(account.billingKind);
    setPlanName(account.planName ?? '');
    setSecretInput('');
    setExpiresAtInput(
      account.tokenExpiresAt
        ? new Date(account.tokenExpiresAt).toISOString().slice(0, 16)
        : ''
    );
    setSetAsDefault(account.isDefault);
    setShowSecret(false);
    setShowForm(true);
  };

  const handleStartOAuthLogin = async (targetAccountId?: string) => {
    setStartingOAuth(true);
    setCopiedCode(false);
    setPasteInput('');
    setLastOAuthTargetId(targetAccountId);
    setOauthSelectorOpen(false);
    try {
      const res = isCodexPlugin
        ? await providerAccountsApi.startCodexOAuthLogin(
            targetAccountId ? { targetAccountId } : undefined
          )
        : await providerAccountsApi.startOAuthLogin(pluginId, {
            ...(targetAccountId ? { targetAccountId } : {}),
            ...(capabilities?.oauthRegions?.length
              ? { region: activeRegion }
              : {}),
          });
      if (!res.success || !res.data) {
        throw new Error(res.error || t('providerAccounts.toast.saveFailed'));
      }
      setOauthSession(res.data);
      if (res.data.authorizeUrl) {
        window.open(res.data.authorizeUrl, '_blank', 'noopener,noreferrer');
      }
    } catch (error) {
      toast.error(
        extractErrorMessage(error, t('providerAccounts.chatgpt.startFailed'))
      );
    } finally {
      setStartingOAuth(false);
    }
  };

  const handleSubmitOAuthPaste = async () => {
    if (
      !oauthSession ||
      oauthSession.status !== 'pending' ||
      !pasteInput.trim()
    ) {
      return;
    }
    setSubmittingPaste(true);
    try {
      const res = await providerAccountsApi.submitOAuthResponse(
        oauthSession.sessionId,
        pasteInput.trim()
      );
      if (!res.success || !res.data) {
        throw new Error(res.error || t('providerAccounts.toast.saveFailed'));
      }
      setOauthSession(res.data);
      setPasteInput('');
      if (res.data.status === 'completed') {
        if (res.data.sessionId === initialOAuthSession?.sessionId)
          onAssistantOAuthCompleted?.();
        await loadData();
        onAccountsChanged?.();
      }
    } catch (error) {
      toast.error(
        extractErrorMessage(error, t('providerAccounts.toast.saveFailed'))
      );
    } finally {
      setSubmittingPaste(false);
    }
  };

  const handleImportLocalSession = async () => {
    setImportingLocal(true);
    try {
      const res = await providerAccountsApi.importLocalOAuthAccount(
        pluginId,
        capabilities?.oauthRegions?.length
          ? { region: activeRegion }
          : undefined
      );
      if (!res.success || !res.data) {
        throw new Error(res.error || t('providerAccounts.toast.saveFailed'));
      }
      toast.success(
        t('providerAccounts.oauth.importLocalSuccess', {
          name: pluginName,
          defaultValue: `Imported ${pluginName} account`,
        })
      );
      await loadData();
      onAccountsChanged?.();
    } catch (error) {
      toast.error(
        extractErrorMessage(error, t('providerAccounts.toast.saveFailed'))
      );
    } finally {
      setImportingLocal(false);
    }
  };

  const handleCancelOAuthLogin = async () => {
    if (!oauthSession || oauthSession.status !== 'pending') return;
    try {
      const res = await providerAccountsApi.cancelCodexOAuthSession(
        oauthSession.sessionId
      );
      if (res.success && res.data) {
        setOauthSession(res.data);
      }
    } catch (error) {
      toast.error(
        extractErrorMessage(error, t('providerAccounts.toast.saveFailed'))
      );
    }
  };

  const handleCopyUserCode = async (code: string) => {
    try {
      await navigator.clipboard.writeText(code);
      setCopiedCode(true);
      toast.success(
        t('providerAccounts.oauth.codeCopied', {
          defaultValue: 'Verification code copied',
        })
      );
    } catch {
      toast.error(t('errors.generic'));
    }
  };

  const handleSubmitAccount = async (event: FormEvent) => {
    event.preventDefault();
    setSavingForm(true);
    try {
      if (isInteractiveOAuth) {
        if (!selectedOAuthTarget) {
          throw new Error(t('providerAccounts.chatgpt.selectAccountRequired'));
        }
        if (selectedOAuthTarget === 'follow_cli') {
          const res = await providerAccountsApi.configureCodexCliFollow({
            displayName:
              displayName.trim() ||
              t('providerAccounts.chatgpt.followCliLabel'),
            setAsDefault,
          });
          if (!res.success) {
            throw new Error(
              res.error || t('providerAccounts.toast.saveFailed')
            );
          }
          toast.success(t('providerAccounts.toast.updated'));
        } else {
          const target = accounts.find(acc => acc.id === selectedOAuthTarget);
          const nextName = displayName.trim() || target?.displayName || '';
          if (!nextName) {
            throw new Error(t('providerAccounts.toast.saveFailed'));
          }
          const res = await providerAccountsApi.updateAccount(
            selectedOAuthTarget,
            {
              displayName: nextName,
              planName: planName.trim() || null,
              isDefault: setAsDefault,
            }
          );
          if (!res.success) {
            throw new Error(
              res.error || t('providerAccounts.toast.saveFailed')
            );
          }
          toast.success(t('providerAccounts.toast.updated'));
        }
      } else {
        if (!displayName.trim()) return;
        const parsedExpiry = expiresAtInput.trim()
          ? Date.parse(expiresAtInput)
          : null;
        if (editingAccount) {
          const res = await providerAccountsApi.updateAccount(
            editingAccount.id,
            {
              displayName: displayName.trim(),
              authType,
              billingKind,
              planName: planName.trim() || null,
              ...(secretInput.trim() ? { secret: secretInput.trim() } : {}),
              tokenExpiresAt:
                parsedExpiry !== null && !Number.isNaN(parsedExpiry)
                  ? parsedExpiry
                  : null,
              isDefault: setAsDefault,
            }
          );
          if (!res.success) {
            throw new Error(
              res.error || t('providerAccounts.toast.saveFailed')
            );
          }
          toast.success(t('providerAccounts.toast.updated'));
        } else {
          const res = await providerAccountsApi.createAccount({
            pluginId,
            displayName: displayName.trim(),
            authType,
            billingKind,
            planName: planName.trim() || null,
            secret: secretInput.trim() || null,
            tokenExpiresAt:
              parsedExpiry !== null && !Number.isNaN(parsedExpiry)
                ? parsedExpiry
                : null,
            isDefault: setAsDefault,
            initialModels: pluginModels,
          });
          if (!res.success) {
            throw new Error(
              res.error || t('providerAccounts.toast.saveFailed')
            );
          }
          toast.success(t('providerAccounts.toast.created'));
        }
      }
      resetForm();
      await loadData();
      onAccountsChanged?.();
    } catch (error) {
      toast.error(
        extractErrorMessage(error, t('providerAccounts.toast.saveFailed'))
      );
    } finally {
      setSavingForm(false);
    }
  };

  const handleSetDefault = async (accountId: string) => {
    setBusyAccountId(accountId);
    try {
      const res = await providerAccountsApi.setDefaultAccount(accountId);
      if (!res.success) {
        throw new Error(res.error || t('providerAccounts.toast.saveFailed'));
      }
      toast.success(t('providerAccounts.toast.defaultSwitched'));
      await loadData();
      onAccountsChanged?.();
    } catch (error) {
      toast.error(
        extractErrorMessage(error, t('providerAccounts.toast.saveFailed'))
      );
    } finally {
      setBusyAccountId(null);
    }
  };

  const handleTest = async (accountId: string) => {
    setTestingAccountId(accountId);
    try {
      const res = await providerAccountsApi.testConnection(accountId);
      if (res.success && res.data?.ok) {
        toast.success(t('providerAccounts.toast.testPassed'));
      } else {
        toast.error(
          res.data?.message ||
            res.error ||
            t('providerAccounts.toast.testFailed')
        );
      }
      await loadData();
    } catch (error) {
      toast.error(
        extractErrorMessage(error, t('providerAccounts.toast.testFailed'))
      );
    } finally {
      setTestingAccountId(null);
    }
  };

  const handleDelete = async (accountId: string) => {
    setBusyAccountId(accountId);
    try {
      const res = await providerAccountsApi.deleteAccount(accountId);
      if (!res.success) {
        throw new Error(res.error || t('providerAccounts.toast.saveFailed'));
      }
      toast.success(t('providerAccounts.toast.deleted'));
      await loadData();
      onAccountsChanged?.();
    } catch (error) {
      toast.error(
        extractErrorMessage(error, t('providerAccounts.toast.saveFailed'))
      );
    } finally {
      setBusyAccountId(null);
    }
  };

  const primaryOAuthActionLabel = isCodexPlugin
    ? t('providerAccounts.chatgpt.addOrManageButton')
    : t('providerAccounts.oauth.addAccountButton', {
        name: pluginName,
        defaultValue: `Add ${pluginName} account`,
      });

  return (
    <section
      data-testid='provider-accounts-section'
      className='mt-5 rounded-xl border border-gray-200 bg-gray-50/70 p-4 dark:border-dark-300 dark:bg-dark-50/60'
    >
      <div className='flex flex-wrap items-start justify-between gap-3'>
        <div>
          <div className='flex items-center gap-2'>
            <KeyRound
              className='h-4 w-4 text-primary-500 dark:text-primary-400'
              aria-hidden='true'
            />
            <h5 className='text-sm font-semibold text-gray-900 dark:text-gray-100'>
              {t('providerAccounts.title')}
            </h5>
            <span className='rounded-full bg-white px-2 py-0.5 text-xs text-gray-600 dark:bg-dark-200 dark:text-gray-300'>
              {accounts.length}
            </span>
          </div>
          <p className='mt-1 text-xs text-gray-500 dark:text-gray-400'>
            {t('providerAccounts.subtitle', { name: pluginName })} ·{' '}
            {t('providerAccounts.autoSyncNote', {
              defaultValue: 'Auto-syncs models & quotas every 10 min.',
            })}
          </p>
        </div>

        <div className='flex flex-wrap items-center gap-2'>
          {capabilities?.oauthRegions &&
            capabilities.oauthRegions.length > 0 && (
              <select
                aria-label={t('providerAccounts.oauth.regionLabel', {
                  defaultValue: 'Region',
                })}
                value={activeRegion}
                onChange={e => {
                  const nextRegion = e.target.value as 'mainland-cn' | 'global';
                  setKimiRegion(nextRegion);
                  onRegionChange?.(nextRegion);
                }}
                className='rounded-md border border-gray-300 bg-white px-2.5 py-1.5 text-xs text-gray-800 focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-primary-500 dark:border-dark-300 dark:bg-dark-100 dark:text-gray-200'
              >
                {capabilities.oauthRegions.map(reg => (
                  <option key={reg} value={reg}>
                    {reg === 'global' ? 'Global' : 'Mainland CN'}
                  </option>
                ))}
              </select>
            )}
          <Button
            variant='outline'
            size='sm'
            onClick={() => void loadData()}
            disabled={loading}
          >
            <RefreshCw
              className={`h-3.5 w-3.5 me-1.5 ${loading ? 'animate-spin' : ''}`}
              aria-hidden='true'
            />
            {t('providerAccounts.refresh')}
          </Button>
          {canInteractiveLogin && (
            <Button
              size='sm'
              data-testid='chatgpt-manage-accounts-btn'
              onClick={() => void handleStartOAuthLogin()}
              disabled={startingOAuth}
            >
              {startingOAuth ? (
                <Loader2
                  className='h-3.5 w-3.5 me-1.5 animate-spin'
                  aria-hidden='true'
                />
              ) : (
                <LogIn className='h-3.5 w-3.5 me-1.5' aria-hidden='true' />
              )}
              {primaryOAuthActionLabel}
            </Button>
          )}
          {canImportLocal && (
            <Button
              variant={canInteractiveLogin ? 'outline' : 'primary'}
              size='sm'
              data-testid='oauth-import-local-btn'
              onClick={() => void handleImportLocalSession()}
              disabled={importingLocal}
            >
              {importingLocal ? (
                <Loader2
                  className='h-3.5 w-3.5 me-1.5 animate-spin'
                  aria-hidden='true'
                />
              ) : (
                <Download className='h-3.5 w-3.5 me-1.5' aria-hidden='true' />
              )}
              {importingLocal
                ? t('providerAccounts.oauth.importingLocal', {
                    defaultValue: 'Importing...',
                  })
                : t('providerAccounts.oauth.importLocalAction', {
                    defaultValue: 'Import local session',
                  })}
            </Button>
          )}
          {isOAuthOnlyPlugin ? (
            (accounts.length > 0 ||
              (isCodexPlugin &&
                capabilities?.codexCliSession.available &&
                capabilities?.codexCliSession.permitted)) && (
              <Button
                variant='outline'
                size='sm'
                data-testid='codex-configure-connection-btn'
                onClick={openCreateForm}
              >
                {t('providerAccounts.chatgpt.selectAccountButton')}
              </Button>
            )
          ) : (
            <Button size='sm' onClick={openCreateForm}>
              <Plus className='h-3.5 w-3.5 me-1.5' aria-hidden='true' />
              {t('providerAccounts.addAccount')}
            </Button>
          )}
        </div>
      </div>

      {isOAuthOnlyPlugin &&
        !canInteractiveLogin &&
        capabilities?.interactiveOAuth.reason && (
          <div
            data-testid='oauth-runtime-notice'
            className='mt-3 flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50/80 p-3 text-xs text-amber-900 dark:border-amber-800/50 dark:bg-amber-950/25 dark:text-amber-200'
          >
            <Info className='mt-0.5 h-4 w-4 shrink-0' aria-hidden='true' />
            <p dir='auto'>{capabilities.interactiveOAuth.reason}</p>
          </div>
        )}

      {pluginId === 'openai' && (
        <p className='mt-2.5 text-xs text-gray-600 dark:text-gray-300'>
          {t('providerAccounts.openaiApiSeparationNote')}
        </p>
      )}

      {oauthSession && (
        <div
          role={
            oauthSession.status === 'failed' ||
            oauthSession.status === 'expired'
              ? 'alert'
              : 'status'
          }
          data-testid={`oauth-session-status-${oauthSession.status}`}
          className={`mt-3 rounded-lg border p-3 text-xs ${
            oauthSession.status === 'completed'
              ? 'border-green-200 bg-green-50 text-green-900 dark:border-green-800/60 dark:bg-green-950/30 dark:text-green-200'
              : oauthSession.status === 'pending'
                ? 'border-blue-200 bg-blue-50 text-blue-900 dark:border-blue-800/60 dark:bg-blue-950/30 dark:text-blue-200'
                : 'border-amber-200 bg-amber-50 text-amber-900 dark:border-amber-800/60 dark:bg-amber-950/30 dark:text-amber-200'
          }`}
        >
          <div className='flex flex-wrap items-start justify-between gap-2'>
            <div className='flex items-start gap-2 min-w-0 flex-1'>
              {oauthSession.status === 'pending' && (
                <Loader2
                  className='mt-0.5 h-4 w-4 shrink-0 animate-spin'
                  aria-hidden='true'
                />
              )}
              {oauthSession.status === 'completed' && (
                <CheckCircle2
                  className='mt-0.5 h-4 w-4 shrink-0'
                  aria-hidden='true'
                />
              )}
              {(oauthSession.status === 'cancelled' ||
                oauthSession.status === 'expired') && (
                <AlertTriangle
                  className='mt-0.5 h-4 w-4 shrink-0'
                  aria-hidden='true'
                />
              )}
              {oauthSession.status === 'failed' && (
                <XCircle
                  className='mt-0.5 h-4 w-4 shrink-0'
                  aria-hidden='true'
                />
              )}
              <div className='min-w-0 flex-1'>
                <p className='font-medium'>
                  {t(
                    `providerAccounts.oauth.sessionStatus.${oauthSession.status}`,
                    { name: pluginName }
                  )}
                </p>
                {oauthSession.status === 'pending' &&
                  oauthSession.flowType === 'device_code' &&
                  oauthSession.userCode && (
                    <div className='mt-2 flex flex-wrap items-center gap-2'>
                      <span>
                        {t('providerAccounts.oauth.deviceCodeInstruction', {
                          defaultValue:
                            'Enter this code on the provider verification page:',
                        })}
                      </span>
                      <button
                        type='button'
                        data-testid='oauth-device-user-code'
                        onClick={() =>
                          void handleCopyUserCode(oauthSession.userCode!)
                        }
                        className='inline-flex items-center gap-1.5 rounded-md border border-blue-300 bg-white px-2.5 py-1 font-mono text-sm font-bold tracking-wider text-blue-950 hover:bg-blue-50 dark:border-blue-700 dark:bg-dark-100 dark:text-blue-100'
                      >
                        <span dir='ltr'>{oauthSession.userCode}</span>
                        {copiedCode ? (
                          <Check className='h-3.5 w-3.5' aria-hidden='true' />
                        ) : (
                          <Copy className='h-3.5 w-3.5' aria-hidden='true' />
                        )}
                      </button>
                    </div>
                  )}
                {oauthSession.status === 'pending' &&
                  oauthSession.flowType === 'cli_paste' && (
                    <div className='mt-2 space-y-2'>
                      <p className='opacity-90'>
                        {t('providerAccounts.oauth.cliPasteInstructions', {
                          defaultValue:
                            'Complete login in your browser, then paste the authorization code or callback URL below.',
                        })}
                      </p>
                      {oauthSession.acceptsPaste && (
                        <div className='flex flex-wrap items-center gap-2'>
                          <input
                            type='text'
                            data-testid='oauth-cli-paste-input'
                            value={pasteInput}
                            onChange={e => setPasteInput(e.target.value)}
                            onKeyDown={e => {
                              if (e.key === 'Enter') {
                                e.preventDefault();
                                void handleSubmitOAuthPaste();
                              }
                            }}
                            placeholder={
                              oauthSession.pastePlaceholder ||
                              t('providerAccounts.oauth.pasteCodePlaceholder', {
                                defaultValue:
                                  'Paste authorization code or callback URL',
                              })
                            }
                            aria-label={t(
                              'providerAccounts.oauth.pasteCodePlaceholder',
                              {
                                defaultValue:
                                  'Paste authorization code or callback URL',
                              }
                            )}
                            className='min-w-[16rem] flex-1 rounded-md border border-blue-300 bg-white px-2.5 py-1.5 text-xs text-gray-900 placeholder:text-gray-400 focus:border-primary-500 focus:outline-hidden dark:border-blue-700 dark:bg-dark-100 dark:text-gray-100'
                          />
                          <Button
                            type='button'
                            size='sm'
                            data-testid='oauth-cli-paste-submit'
                            disabled={submittingPaste || !pasteInput.trim()}
                            onClick={() => void handleSubmitOAuthPaste()}
                          >
                            {submittingPaste ? (
                              <Loader2
                                className='h-3 w-3 me-1 animate-spin'
                                aria-hidden='true'
                              />
                            ) : (
                              <Send
                                className='h-3 w-3 me-1'
                                aria-hidden='true'
                              />
                            )}
                            {submittingPaste
                              ? t('providerAccounts.oauth.submittingCode', {
                                  defaultValue: 'Submitting...',
                                })
                              : t('providerAccounts.oauth.submitCode', {
                                  defaultValue: 'Submit',
                                })}
                          </Button>
                        </div>
                      )}
                    </div>
                  )}
                {oauthSession.status === 'pending' &&
                  oauthSession.flowType !== 'device_code' &&
                  oauthSession.flowType !== 'cli_paste' && (
                    <p className='mt-0.5 opacity-90'>
                      {t('providerAccounts.chatgpt.pendingHint')}
                    </p>
                  )}
                {oauthSession.status === 'completed' &&
                  oauthSession.account && (
                    <p className='mt-0.5 opacity-90'>
                      {t('providerAccounts.chatgpt.completedHint', {
                        account:
                          oauthSession.account.metadata.providerEmail ||
                          oauthSession.account.displayName,
                      })}
                    </p>
                  )}
                {oauthSession.error && oauthSession.status !== 'completed' && (
                  <p className='mt-0.5 opacity-90' dir='auto'>
                    {oauthSession.error}
                  </p>
                )}
              </div>
            </div>

            <div className='flex flex-wrap items-center gap-1.5'>
              {oauthSession.status === 'pending' &&
                (oauthSession.authorizeUrl ||
                  oauthSession.verificationUriComplete ||
                  oauthSession.verificationUri) && (
                  <a
                    href={
                      oauthSession.authorizeUrl ||
                      oauthSession.verificationUriComplete ||
                      oauthSession.verificationUri ||
                      '#'
                    }
                    target='_blank'
                    rel='noopener noreferrer'
                    className='inline-flex items-center gap-1 rounded-md border border-current/25 bg-white/70 px-2.5 py-1 text-xs font-medium hover:bg-white dark:bg-dark-100/70 dark:hover:bg-dark-100'
                  >
                    <ExternalLink className='h-3 w-3' aria-hidden='true' />
                    {t('providerAccounts.chatgpt.openLoginPage')}
                  </a>
                )}
              {oauthSession.status === 'pending' && (
                <Button
                  type='button'
                  variant='outline'
                  size='sm'
                  onClick={() => void handleCancelOAuthLogin()}
                >
                  {t('providerAccounts.chatgpt.cancelLogin')}
                </Button>
              )}
              {(oauthSession.status === 'cancelled' ||
                oauthSession.status === 'failed' ||
                oauthSession.status === 'expired') && (
                <Button
                  type='button'
                  variant='outline'
                  size='sm'
                  onClick={() => void handleStartOAuthLogin(lastOAuthTargetId)}
                >
                  <RotateCcw className='h-3 w-3 me-1' aria-hidden='true' />
                  {t('providerAccounts.chatgpt.retryLogin')}
                </Button>
              )}
              {oauthSession.status !== 'pending' && (
                <Button
                  type='button'
                  variant='ghost'
                  size='sm'
                  aria-label={t('common.close')}
                  onClick={() => setOauthSession(null)}
                >
                  <X className='h-3.5 w-3.5' aria-hidden='true' />
                </Button>
              )}
            </div>
          </div>
        </div>
      )}

      {showForm && (
        <form
          onSubmit={handleSubmitAccount}
          className='mt-4 space-y-3 rounded-lg border border-gray-200 bg-white p-4 dark:border-dark-300 dark:bg-dark-100'
        >
          <h6 className='text-xs font-semibold uppercase tracking-wide text-gray-700 dark:text-gray-200'>
            {editingAccount
              ? t('providerAccounts.editAccount')
              : isInteractiveOAuth
                ? t('providerAccounts.chatgpt.configureConnection')
                : t('providerAccounts.addAccount')}
          </h6>

          {isInteractiveOAuth ? (
            (() => {
              const selectedOAuthAccount =
                selectedOAuthTarget && selectedOAuthTarget !== 'follow_cli'
                  ? (accounts.find(acc => acc.id === selectedOAuthTarget) ??
                    null)
                  : null;
              const isFollowCliSelected =
                isCodexPlugin && selectedOAuthTarget === 'follow_cli';
              const cliSession = capabilities?.codexCliSession;
              const existingFollow = isCodexPlugin
                ? accounts.find(
                    acc =>
                      acc.authType === 'local_cli' &&
                      acc.metadata.cliProfile === CODEX_CLI_FOLLOW_PROFILE
                  )
                : undefined;

              return (
                <div className='space-y-3'>
                  <p className='text-xs text-gray-500 dark:text-gray-400'>
                    {t('providerAccounts.chatgpt.noTokenCopyHint')}
                  </p>

                  <div
                    data-testid='codex-account-selector'
                    className='relative'
                  >
                    <label className='mb-1 block text-xs font-medium text-gray-700 dark:text-gray-300'>
                      {t('providerAccounts.chatgpt.accountSelectorLabel')}
                    </label>
                    <button
                      type='button'
                      aria-expanded={oauthSelectorOpen}
                      aria-haspopup='listbox'
                      onClick={() => setOauthSelectorOpen(open => !open)}
                      className='flex w-full items-center justify-between gap-2 rounded-md border border-gray-300 bg-white px-3 py-2 text-start text-sm text-gray-900 focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-primary-500 dark:border-dark-300 dark:bg-dark-50 dark:text-gray-100'
                    >
                      <span className='min-w-0 truncate'>
                        {isFollowCliSelected ? (
                          <span>
                            {t('providerAccounts.chatgpt.followCliLabel')}
                            {cliSession?.activeAccount?.email
                              ? ` · ${cliSession.activeAccount.email}`
                              : cliSession?.activeAccount?.externalAccountId
                                ? ` · ${cliSession.activeAccount.externalAccountId}`
                                : ''}
                          </span>
                        ) : selectedOAuthAccount ? (
                          <span>
                            {selectedOAuthAccount.metadata.providerEmail ||
                              selectedOAuthAccount.displayName}
                            {selectedOAuthAccount.planName
                              ? ` · ${selectedOAuthAccount.planName}`
                              : ''}
                          </span>
                        ) : (
                          <span className='text-gray-500 dark:text-gray-400'>
                            {t('providerAccounts.chatgpt.selectorPlaceholder')}
                          </span>
                        )}
                      </span>
                      <ChevronDown
                        className='h-4 w-4 shrink-0 text-gray-400'
                        aria-hidden='true'
                      />
                    </button>

                    {oauthSelectorOpen && (
                      <div
                        role='listbox'
                        data-testid='codex-account-selector-menu'
                        className='mt-1.5 divide-y divide-gray-200 rounded-lg border border-gray-200 bg-white shadow-lg dark:divide-dark-300 dark:border-dark-300 dark:bg-dark-100'
                      >
                        <div className='max-h-56 overflow-y-auto p-1'>
                          {interactiveOAuthAccounts.length === 0 ? (
                            <p className='px-2.5 py-2 text-xs text-gray-500 dark:text-gray-400'>
                              {t(
                                'providerAccounts.chatgpt.noConnectedAccounts'
                              )}
                            </p>
                          ) : (
                            interactiveOAuthAccounts.map(acc => {
                              const chosen = selectedOAuthTarget === acc.id;
                              return (
                                <button
                                  key={acc.id}
                                  type='button'
                                  role='option'
                                  aria-selected={chosen}
                                  onClick={() => {
                                    setSelectedOAuthTarget(acc.id);
                                    setDisplayName(acc.displayName);
                                    setPlanName(acc.planName ?? '');
                                    setSetAsDefault(acc.isDefault);
                                    setOauthSelectorOpen(false);
                                  }}
                                  className={`flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-2 text-start text-xs hover:bg-gray-100 dark:hover:bg-dark-200 ${
                                    chosen
                                      ? 'bg-primary-50/70 font-medium text-primary-900 dark:bg-primary-950/30 dark:text-primary-200'
                                      : 'text-gray-800 dark:text-gray-200'
                                  }`}
                                >
                                  <span className='min-w-0 flex-1'>
                                    <span className='block truncate'>
                                      {acc.metadata.providerEmail ||
                                        acc.displayName}
                                    </span>
                                    <span className='block text-[11px] text-gray-500 dark:text-gray-400'>
                                      {acc.displayName}
                                      {acc.planName ? ` · ${acc.planName}` : ''}
                                      {acc.isDefault
                                        ? ` · ${t('providerAccounts.defaultBadge')}`
                                        : ''}
                                    </span>
                                  </span>
                                  {chosen && (
                                    <Check
                                      className='h-3.5 w-3.5 shrink-0'
                                      aria-hidden='true'
                                    />
                                  )}
                                </button>
                              );
                            })
                          )}
                        </div>

                        <div className='p-1'>
                          <button
                            type='button'
                            data-testid='selector-chatgpt-login-btn'
                            onClick={() => void handleStartOAuthLogin()}
                            className='flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-start text-xs font-medium text-primary-700 hover:bg-primary-50 dark:text-primary-300 dark:hover:bg-primary-950/40'
                          >
                            <Plus className='h-3.5 w-3.5' aria-hidden='true' />
                            {primaryOAuthActionLabel}
                          </button>
                        </div>

                        {isCodexPlugin &&
                          cliSession?.supported &&
                          cliSession.permitted && (
                            <div className='p-1'>
                              <button
                                type='button'
                                role='option'
                                aria-selected={isFollowCliSelected}
                                disabled={!cliSession.available}
                                onClick={() => {
                                  setSelectedOAuthTarget('follow_cli');
                                  setDisplayName(
                                    existingFollow?.displayName ??
                                      t(
                                        'providerAccounts.chatgpt.followCliLabel'
                                      )
                                  );
                                  setPlanName(
                                    cliSession.activeAccount?.planName ?? ''
                                  );
                                  setSetAsDefault(
                                    existingFollow?.isDefault ??
                                      accounts.length === 0
                                  );
                                  setOauthSelectorOpen(false);
                                }}
                                className={`flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-2 text-start text-xs disabled:cursor-not-allowed disabled:opacity-50 hover:bg-gray-100 dark:hover:bg-dark-200 ${
                                  isFollowCliSelected
                                    ? 'bg-primary-50/70 font-medium text-primary-900 dark:bg-primary-950/30 dark:text-primary-200'
                                    : 'text-gray-800 dark:text-gray-200'
                                }`}
                              >
                                <span className='min-w-0 flex-1'>
                                  <span className='flex items-center gap-1.5 font-medium'>
                                    <Terminal
                                      className='h-3.5 w-3.5 shrink-0'
                                      aria-hidden='true'
                                    />
                                    {t(
                                      'providerAccounts.chatgpt.followCliLabel'
                                    )}
                                  </span>
                                  <span className='mt-0.5 block text-[11px] text-gray-500 dark:text-gray-400'>
                                    {cliSession.available
                                      ? t(
                                          'providerAccounts.chatgpt.followCliActiveHint',
                                          {
                                            account:
                                              cliSession.activeAccount?.email ||
                                              cliSession.activeAccount
                                                ?.externalAccountId ||
                                              cliSession.activeAccount
                                                ?.displayName ||
                                              t(
                                                'quotaDashboard.source.unknown'
                                              ),
                                          }
                                        )
                                      : t(
                                          'providerAccounts.chatgpt.followCliUnavailable'
                                        )}
                                  </span>
                                </span>
                                {isFollowCliSelected && (
                                  <Check
                                    className='h-3.5 w-3.5 shrink-0'
                                    aria-hidden='true'
                                  />
                                )}
                              </button>
                            </div>
                          )}
                      </div>
                    )}
                  </div>

                  {selectedOAuthTarget && (
                    <div className='grid grid-cols-1 gap-3 sm:grid-cols-2'>
                      <div>
                        <label
                          htmlFor={`${baseId}-display-name`}
                          className='mb-1 block text-xs font-medium text-gray-700 dark:text-gray-300'
                        >
                          {t('providerAccounts.form.displayName')}
                        </label>
                        <input
                          id={`${baseId}-display-name`}
                          type='text'
                          required
                          value={displayName}
                          onChange={e => setDisplayName(e.target.value)}
                          placeholder={t(
                            'providerAccounts.form.displayNamePlaceholder'
                          )}
                          className='w-full rounded-md border border-gray-300 bg-white px-2.5 py-1.5 text-sm text-gray-900 focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-primary-500 dark:border-dark-300 dark:bg-dark-50 dark:text-gray-100'
                        />
                      </div>

                      {!isFollowCliSelected && (
                        <div>
                          <label
                            htmlFor={`${baseId}-plan`}
                            className='mb-1 block text-xs font-medium text-gray-700 dark:text-gray-300'
                          >
                            {t('providerAccounts.form.planName')}
                          </label>
                          <input
                            id={`${baseId}-plan`}
                            type='text'
                            value={planName}
                            onChange={e => setPlanName(e.target.value)}
                            placeholder={t(
                              'providerAccounts.form.planNamePlaceholder'
                            )}
                            className='w-full rounded-md border border-gray-300 bg-white px-2.5 py-1.5 text-sm text-gray-900 focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-primary-500 dark:border-dark-300 dark:bg-dark-50 dark:text-gray-100'
                          />
                        </div>
                      )}
                    </div>
                  )}

                  <label className='flex items-center gap-2 text-xs text-gray-700 dark:text-gray-300'>
                    <input
                      type='checkbox'
                      checked={setAsDefault}
                      onChange={e => setSetAsDefault(e.target.checked)}
                      className='rounded border-gray-300 text-primary-600 focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-primary-500'
                    />
                    {t('providerAccounts.form.setAsDefault')}
                  </label>

                  <div className='flex justify-end gap-2'>
                    <Button
                      type='button'
                      variant='outline'
                      size='sm'
                      onClick={resetForm}
                      disabled={savingForm}
                    >
                      {t('providerAccounts.form.cancel')}
                    </Button>
                    <Button
                      type='submit'
                      size='sm'
                      disabled={savingForm || !selectedOAuthTarget}
                    >
                      {savingForm && (
                        <Loader2
                          className='h-3.5 w-3.5 me-1.5 animate-spin'
                          aria-hidden='true'
                        />
                      )}
                      {t('providerAccounts.form.save')}
                    </Button>
                  </div>
                </div>
              );
            })()
          ) : (
            <>
              <div className='grid grid-cols-1 gap-3 sm:grid-cols-2'>
                <div>
                  <label
                    htmlFor={`${baseId}-display-name`}
                    className='mb-1 block text-xs font-medium text-gray-700 dark:text-gray-300'
                  >
                    {t('providerAccounts.form.displayName')}
                  </label>
                  <input
                    id={`${baseId}-display-name`}
                    type='text'
                    required
                    value={displayName}
                    onChange={e => setDisplayName(e.target.value)}
                    placeholder={t(
                      'providerAccounts.form.displayNamePlaceholder'
                    )}
                    className='w-full rounded-md border border-gray-300 bg-white px-2.5 py-1.5 text-sm text-gray-900 focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-primary-500 dark:border-dark-300 dark:bg-dark-50 dark:text-gray-100'
                  />
                </div>

                <div>
                  <label
                    htmlFor={`${baseId}-auth-type`}
                    className='mb-1 block text-xs font-medium text-gray-700 dark:text-gray-300'
                  >
                    {t('providerAccounts.form.authType')}
                  </label>
                  <select
                    id={`${baseId}-auth-type`}
                    value={authType}
                    onChange={e => {
                      const nextAuth = e.target
                        .value as ProviderAccountAuthType;
                      setAuthType(nextAuth);
                      if (!editingAccount) {
                        setBillingKind(defaultBillingKindForAuth(nextAuth));
                      }
                    }}
                    className='w-full rounded-md border border-gray-300 bg-white px-2.5 py-1.5 text-sm text-gray-900 focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-primary-500 dark:border-dark-300 dark:bg-dark-50 dark:text-gray-100'
                  >
                    {allowedAuthTypes.map(type => (
                      <option key={type} value={type}>
                        {t(`providerAccounts.authTypes.${type}`)}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label
                    htmlFor={`${baseId}-billing-kind`}
                    className='mb-1 block text-xs font-medium text-gray-700 dark:text-gray-300'
                  >
                    {t('providerAccounts.form.billingKind')}
                  </label>
                  <select
                    id={`${baseId}-billing-kind`}
                    value={billingKind}
                    onChange={e =>
                      setBillingKind(
                        e.target.value as ProviderAccountBillingKind
                      )
                    }
                    className='w-full rounded-md border border-gray-300 bg-white px-2.5 py-1.5 text-sm text-gray-900 focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-primary-500 dark:border-dark-300 dark:bg-dark-50 dark:text-gray-100'
                  >
                    {BILLING_KIND_ORDER.map(kind => (
                      <option key={kind} value={kind}>
                        {t(`providerAccounts.billingGroups.${kind}`)}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label
                    htmlFor={`${baseId}-plan`}
                    className='mb-1 block text-xs font-medium text-gray-700 dark:text-gray-300'
                  >
                    {t('providerAccounts.form.planName')}
                  </label>
                  <input
                    id={`${baseId}-plan`}
                    type='text'
                    value={planName}
                    onChange={e => setPlanName(e.target.value)}
                    placeholder={t('providerAccounts.form.planNamePlaceholder')}
                    className='w-full rounded-md border border-gray-300 bg-white px-2.5 py-1.5 text-sm text-gray-900 focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-primary-500 dark:border-dark-300 dark:bg-dark-50 dark:text-gray-100'
                  />
                </div>

                <div>
                  <label
                    htmlFor={`${baseId}-secret`}
                    className='mb-1 block text-xs font-medium text-gray-700 dark:text-gray-300'
                  >
                    {t('providerAccounts.form.secret')}
                  </label>
                  <div className='relative'>
                    <input
                      id={`${baseId}-secret`}
                      type={showSecret ? 'text' : 'password'}
                      value={secretInput}
                      onChange={e => setSecretInput(e.target.value)}
                      placeholder={t('providerAccounts.form.secretPlaceholder')}
                      className='w-full rounded-md border border-gray-300 bg-white px-2.5 py-1.5 pe-9 text-sm text-gray-900 focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-primary-500 dark:border-dark-300 dark:bg-dark-50 dark:text-gray-100'
                    />
                    <button
                      type='button'
                      onClick={() => setShowSecret(!showSecret)}
                      aria-label={
                        showSecret
                          ? t('providerAccounts.form.hideSecret')
                          : t('providerAccounts.form.showSecret')
                      }
                      className='absolute inset-e-2 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600 focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-primary-500'
                    >
                      {showSecret ? (
                        <EyeOff className='h-4 w-4' aria-hidden='true' />
                      ) : (
                        <Eye className='h-4 w-4' aria-hidden='true' />
                      )}
                    </button>
                  </div>
                </div>

                <div>
                  <label
                    htmlFor={`${baseId}-expires`}
                    className='mb-1 block text-xs font-medium text-gray-700 dark:text-gray-300'
                  >
                    {t('providerAccounts.form.expiresAt')}
                  </label>
                  <input
                    id={`${baseId}-expires`}
                    type='datetime-local'
                    value={expiresAtInput}
                    onChange={e => setExpiresAtInput(e.target.value)}
                    className='w-full rounded-md border border-gray-300 bg-white px-2.5 py-1.5 text-sm text-gray-900 focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-primary-500 dark:border-dark-300 dark:bg-dark-50 dark:text-gray-100'
                  />
                </div>
              </div>

              <label className='flex items-center gap-2 text-xs text-gray-700 dark:text-gray-300'>
                <input
                  type='checkbox'
                  checked={setAsDefault}
                  onChange={e => setSetAsDefault(e.target.checked)}
                  className='rounded border-gray-300 text-primary-600 focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-primary-500'
                />
                {t('providerAccounts.form.setAsDefault')}
              </label>

              <div className='flex justify-end gap-2'>
                <Button
                  type='button'
                  variant='outline'
                  size='sm'
                  onClick={resetForm}
                  disabled={savingForm}
                >
                  {t('providerAccounts.form.cancel')}
                </Button>
                <Button
                  type='submit'
                  size='sm'
                  disabled={savingForm || !displayName.trim()}
                >
                  {savingForm && (
                    <Loader2
                      className='h-3.5 w-3.5 me-1.5 animate-spin'
                      aria-hidden='true'
                    />
                  )}
                  {editingAccount
                    ? t('providerAccounts.form.save')
                    : t('providerAccounts.form.create')}
                </Button>
              </div>
            </>
          )}
        </form>
      )}

      {loading && accounts.length === 0 ? (
        <div className='mt-4 flex items-center gap-2 text-xs text-gray-500 dark:text-gray-400'>
          <Loader2 className='h-4 w-4 animate-spin' aria-hidden='true' />
          {t('quotaDashboard.loading')}
        </div>
      ) : accounts.length === 0 ? (
        <div className='mt-4 rounded-lg border border-dashed border-gray-200 bg-white/80 p-4 text-center dark:border-dark-300 dark:bg-dark-100/50'>
          <p className='text-sm font-medium text-gray-700 dark:text-gray-200'>
            {t('providerAccounts.emptyTitle')}
          </p>
          <p className='mt-1 text-xs text-gray-500 dark:text-gray-400'>
            {t('providerAccounts.emptyDescription')}
          </p>
        </div>
      ) : (
        <div className='mt-4 space-y-4'>
          {BILLING_KIND_ORDER.map(kind => {
            const list = groupedAccounts[kind];
            if (list.length === 0) return null;

            return (
              <div key={kind} className='space-y-2.5'>
                <div className='flex flex-wrap items-center justify-between gap-2'>
                  <h6 className='text-xs font-semibold uppercase tracking-wide text-gray-600 dark:text-gray-300'>
                    {t(`providerAccounts.billingGroups.${kind}`)} ({list.length}
                    )
                  </h6>
                  <span className='text-[11px] text-gray-500 dark:text-gray-400'>
                    {t(`providerAccounts.billingGroups.${kind}_hint`)}
                  </span>
                </div>

                {list.map(account => {
                  const node = catalogNodes[account.id];
                  const pools = node?.quotaPools ?? [];
                  const uniquePools = Array.from(
                    new Map(pools.map(pool => [pool.id, pool])).values()
                  );
                  const expiringSoon = isAccountExpiringSoon(account);
                  const isBusy = busyAccountId === account.id;
                  const isTesting = testingAccountId === account.id;
                  const isRevoked = account.status === 'revoked';
                  const needsRelogin =
                    canInteractiveLogin &&
                    account.authType !== 'local_cli' &&
                    (account.status === 'error' ||
                      account.status === 'expired');
                  const isFollowCliCard =
                    isCodexPlugin &&
                    account.authType === 'local_cli' &&
                    account.metadata.cliProfile === CODEX_CLI_FOLLOW_PROFILE;
                  const cliActiveAccount = isFollowCliCard
                    ? capabilities?.codexCliSession.activeAccount
                    : null;
                  const providerIdentifier =
                    cliActiveAccount?.email ||
                    cliActiveAccount?.externalAccountId ||
                    account.metadata.providerEmail ||
                    account.metadata.externalAccountId;
                  const unknownText = t('quotaDashboard.source.unknown');

                  return (
                    <article
                      key={account.id}
                      data-testid={`provider-account-${account.id}`}
                      className='rounded-lg border border-gray-200 bg-white p-3.5 dark:border-dark-300 dark:bg-dark-100'
                    >
                      <div className='flex flex-wrap items-start justify-between gap-2'>
                        <div className='min-w-0 flex-1'>
                          <div className='flex flex-wrap items-center gap-2'>
                            <span
                              className='text-sm font-medium text-gray-900 dark:text-gray-100'
                              dir='auto'
                            >
                              {account.displayName}
                            </span>
                            <AccountStatusBadge status={account.status} />
                            {account.isDefault && (
                              <span className='inline-flex items-center gap-1 rounded-full bg-primary-100 px-2 py-0.5 text-[11px] font-medium text-primary-800 dark:bg-primary-900/30 dark:text-primary-300'>
                                <Star
                                  className='h-3 w-3 shrink-0'
                                  aria-hidden='true'
                                />
                                {t('providerAccounts.defaultBadge')}
                              </span>
                            )}
                            <span className='rounded bg-gray-100 px-1.5 py-0.5 text-[11px] text-gray-700 dark:bg-dark-200 dark:text-gray-300'>
                              {t(
                                `providerAccounts.authTypes.${account.authType}`
                              )}
                            </span>
                            {account.metadata.oauthRegion && (
                              <span className='rounded bg-gray-100 px-1.5 py-0.5 text-[11px] text-gray-600 dark:bg-dark-200 dark:text-gray-300'>
                                {account.metadata.oauthRegion === 'global'
                                  ? 'Global'
                                  : 'Mainland CN'}
                              </span>
                            )}
                          </div>

                          <div className='mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-gray-500 dark:text-gray-400'>
                            {isFollowCliCard && (
                              <span className='inline-flex items-center gap-1 text-gray-700 dark:text-gray-200'>
                                <Terminal
                                  className='h-3 w-3 shrink-0'
                                  aria-hidden='true'
                                />
                                {cliActiveAccount
                                  ? t(
                                      'providerAccounts.chatgpt.followCliActiveHint',
                                      {
                                        account:
                                          cliActiveAccount.email ||
                                          cliActiveAccount.externalAccountId ||
                                          cliActiveAccount.displayName ||
                                          unknownText,
                                      }
                                    )
                                  : t(
                                      'providerAccounts.chatgpt.followCliUnavailable'
                                    )}
                              </span>
                            )}
                            {!isFollowCliCard &&
                              providerIdentifier &&
                              providerIdentifier !== account.displayName && (
                                <span dir='ltr'>{providerIdentifier}</span>
                              )}
                            {account.metadata.externalAccountId &&
                              account.metadata.externalAccountId !==
                                providerIdentifier && (
                                <code
                                  dir='ltr'
                                  className='rounded bg-gray-100 px-1.5 py-0.5 text-[11px] dark:bg-dark-200'
                                >
                                  {account.metadata.externalAccountId}
                                </code>
                              )}
                            {account.planName && (
                              <span>
                                {t('providerAccounts.planLabel')}:{' '}
                                <strong className='font-medium text-gray-700 dark:text-gray-200'>
                                  {account.planName}
                                </strong>
                              </span>
                            )}
                            {account.maskedHint && !isInteractiveOAuth && (
                              <code
                                dir='ltr'
                                className='rounded bg-gray-100 px-1.5 py-0.5 text-[11px] dark:bg-dark-200'
                              >
                                {account.maskedHint}
                              </code>
                            )}
                            {account.lastCheckMessage && (
                              <span dir='auto'>{account.lastCheckMessage}</span>
                            )}
                          </div>
                        </div>

                        <div className='flex flex-wrap items-center gap-1.5'>
                          <Button
                            variant='outline'
                            size='sm'
                            onClick={() => void handleTest(account.id)}
                            disabled={isBusy || isTesting || isRevoked}
                          >
                            {isTesting ? (
                              <Loader2
                                className='h-3.5 w-3.5 me-1 animate-spin'
                                aria-hidden='true'
                              />
                            ) : (
                              <Wifi
                                className='h-3.5 w-3.5 me-1'
                                aria-hidden='true'
                              />
                            )}
                            {isTesting
                              ? t('providerAccounts.actions.testing')
                              : t('providerAccounts.actions.test')}
                          </Button>

                          {!account.isDefault && !isRevoked && (
                            <Button
                              variant='outline'
                              size='sm'
                              onClick={() => void handleSetDefault(account.id)}
                              disabled={isBusy}
                            >
                              <Star
                                className='h-3.5 w-3.5 me-1'
                                aria-hidden='true'
                              />
                              {t('providerAccounts.actions.setDefault')}
                            </Button>
                          )}

                          {needsRelogin && (
                            <Button
                              variant='outline'
                              size='sm'
                              data-testid={`account-relogin-${account.id}`}
                              onClick={() =>
                                void handleStartOAuthLogin(account.id)
                              }
                              disabled={isBusy || startingOAuth}
                            >
                              <RotateCcw
                                className='h-3.5 w-3.5 me-1'
                                aria-hidden='true'
                              />
                              {t('providerAccounts.chatgpt.reloginAction')}
                            </Button>
                          )}

                          {!isRevoked && (
                            <Button
                              variant='outline'
                              size='sm'
                              onClick={() => openEditForm(account)}
                              disabled={isBusy}
                            >
                              {t('providerAccounts.actions.edit')}
                            </Button>
                          )}

                          <Button
                            variant='danger'
                            size='sm'
                            onClick={() => void handleDelete(account.id)}
                            disabled={isBusy}
                            aria-label={t('providerAccounts.actions.delete')}
                          >
                            <Trash2
                              className='h-3.5 w-3.5'
                              aria-hidden='true'
                            />
                          </Button>
                        </div>
                      </div>

                      {uniquePools.length > 0 && (
                        <div className='mt-2.5 flex flex-wrap gap-2 border-t border-gray-100 pt-2.5 dark:border-dark-200'>
                          {uniquePools.map(pool => (
                            <div
                              key={pool.id}
                              className='flex flex-wrap items-center gap-2 text-[11px] text-gray-600 dark:text-gray-300'
                            >
                              {pool.windows.length === 0 ? (
                                <span className='rounded bg-gray-100 px-2 py-0.5 dark:bg-dark-200'>
                                  {pool.displayName}:{' '}
                                  {t(
                                    `quotaDashboard.poolStatus.${pool.status}`
                                  )}
                                </span>
                              ) : (
                                pool.windows.map(window => {
                                  const pct =
                                    getWindowUtilizationPercent(window);
                                  const remainingStr = formatWindowRemaining(
                                    window,
                                    unknownText
                                  );
                                  const resetStr = formatResetCountdown(
                                    window.resetAt,
                                    unknownText
                                  );
                                  return (
                                    <div
                                      key={`${pool.id}-${window.windowId}`}
                                      className='inline-flex items-center gap-1.5 rounded-md border border-gray-200 bg-gray-50 px-2 py-1 dark:border-dark-300 dark:bg-dark-50'
                                    >
                                      <span className='font-medium text-gray-700 dark:text-gray-200'>
                                        {window.label}:
                                      </span>
                                      <span
                                        className={`tabular-nums font-semibold ${
                                          pct !== null && pct >= 90
                                            ? 'text-red-700 dark:text-red-400'
                                            : pct !== null && pct >= 75
                                              ? 'text-amber-700 dark:text-amber-400'
                                              : 'text-green-700 dark:text-green-400'
                                        }`}
                                      >
                                        {remainingStr}
                                      </span>
                                      <span className='text-gray-500 dark:text-gray-400'>
                                        ·{' '}
                                        {t('quotaDashboard.pool.resetsAt', {
                                          time: resetStr,
                                        })}
                                      </span>
                                    </div>
                                  );
                                })
                              )}
                            </div>
                          ))}
                        </div>
                      )}

                      {expiringSoon && (
                        <div className='mt-2.5 flex items-center gap-2 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:border-amber-800/60 dark:bg-amber-950/30 dark:text-amber-200'>
                          <AlertTriangle
                            className='h-4 w-4 shrink-0'
                            aria-hidden='true'
                          />
                          <span>{t('providerAccounts.expiryWarning')}</span>
                        </div>
                      )}

                      {isRevoked && (
                        <div className='mt-2.5 flex items-center gap-2 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-900 dark:border-red-800/60 dark:bg-red-950/30 dark:text-red-200'>
                          <ShieldAlert
                            className='h-4 w-4 shrink-0'
                            aria-hidden='true'
                          />
                          <span>{t('providerAccounts.revokedNote')}</span>
                        </div>
                      )}
                    </article>
                  );
                })}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

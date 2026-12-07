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

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  Download,
  KeyRound,
  Loader2,
  Puzzle,
  Search,
  SearchX,
  UserCheck,
  X,
  XCircle,
} from 'lucide-react';
import { toast } from 'react-hot-toast';
import { useTranslation } from 'react-i18next';
import { Button, EmptyState, LoadingState } from '@/components/ui';
import type {
  CliInstallJobView,
  Plugin,
  ProviderAuthCapabilities,
} from '@/types';
import { providerAccountsApi } from '@/utils/api';
import {
  buildPluginProviderCatalog,
  pluginMatchesProviderSearch,
} from '@/utils/pluginProviderCatalog';
import { ProviderAccountsSection } from './ProviderAccountsSection';
import { SettingsTabHeader } from './SettingsTabHeader';
import { ProviderQuotaDashboard } from '@/components/usage/ProviderQuotaDashboard';
import {
  OAUTH_ONLY_PLUGIN_IDS,
  OAUTH_PROVIDER_DISPLAY_ORDER,
  resolveAccountsHeaderActionState,
} from '@/utils/providerQuotas';

const extractCliInstallError = (error: unknown, fallback: string): string => {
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

interface SettingsAccountsTabProps {
  initialProviderId?: string;
  initialOAuthSession?: import('@/types').CodexOAuthLoginSessionView;
  plugins: Plugin[];
  loading: boolean;
  onActivatePlugin: (pluginId: string) => void;
  onAccountsChanged?: () => void;
  onOpenPluginsTab?: () => void;
}

export function SettingsAccountsTab({
  initialProviderId,
  initialOAuthSession,
  plugins,
  loading,
  onActivatePlugin,
  onAccountsChanged,
  onOpenPluginsTab,
}: SettingsAccountsTabProps) {
  const { t } = useTranslation();
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedPluginId, setSelectedPluginId] = useState<string | null>(
    initialProviderId ?? null
  );
  const [showQuotaOverview, setShowQuotaOverview] = useState(false);
  const [selectedCapabilities, setSelectedCapabilities] =
    useState<ProviderAuthCapabilities | null>(null);
  const [selectedRegion, setSelectedRegion] = useState<
    'global' | 'mainland-cn'
  >('global');
  const [cliInstallJob, setCliInstallJob] = useState<CliInstallJobView | null>(
    null
  );
  const [startingCliInstall, setStartingCliInstall] = useState(false);
  const [sectionRefreshTrigger, setSectionRefreshTrigger] = useState(0);
  const pluginsRef = useRef(plugins);
  const onActivatePluginRef = useRef(onActivatePlugin);
  const onAccountsChangedRef = useRef(onAccountsChanged);
  useEffect(() => {
    pluginsRef.current = plugins;
    onActivatePluginRef.current = onActivatePlugin;
    onAccountsChangedRef.current = onAccountsChanged;
  }, [plugins, onActivatePlugin, onAccountsChanged]);

  const oauthPlugins = useMemo(() => {
    const rank = new Map(OAUTH_PROVIDER_DISPLAY_ORDER.map((id, i) => [id, i]));
    return plugins
      .filter(plugin => OAUTH_ONLY_PLUGIN_IDS.has(plugin.id))
      .sort(
        (a, b) =>
          (rank.get(a.id) ?? Number.MAX_SAFE_INTEGER) -
          (rank.get(b.id) ?? Number.MAX_SAFE_INTEGER)
      );
  }, [plugins]);

  const filteredPlugins = useMemo(
    () =>
      oauthPlugins.filter(plugin =>
        pluginMatchesProviderSearch(plugin, searchQuery)
      ),
    [oauthPlugins, searchQuery]
  );

  const effectiveSelectedId =
    selectedPluginId &&
    oauthPlugins.some(plugin => plugin.id === selectedPluginId)
      ? selectedPluginId
      : (oauthPlugins[0]?.id ?? null);

  const selectedPlugin =
    oauthPlugins.find(plugin => plugin.id === effectiveSelectedId) ?? null;

  const catalog = selectedPlugin
    ? buildPluginProviderCatalog(selectedPlugin)
    : [];

  const handleCapabilitiesLoaded = useCallback(
    (caps: ProviderAuthCapabilities | null) => {
      setSelectedCapabilities(caps);
      const job = caps?.interactiveOAuth.installJob ?? null;
      if (job) {
        setCliInstallJob(job);
      }
    },
    []
  );

  const finalizeCompletedInstall = useCallback(
    (job: CliInstallJobView) => {
      toast.success(
        t('settings.accounts.cliInstall.installSuccess', {
          cli: job.cliName,
          defaultValue: `Installed ${job.cliName} successfully`,
        })
      );
      setSectionRefreshTrigger(prev => prev + 1);
      const plugin = pluginsRef.current.find(p => p.id === job.pluginId);
      if (plugin && !plugin.active) {
        onActivatePluginRef.current(job.pluginId);
      }
      onAccountsChangedRef.current?.();
    },
    [t]
  );

  useEffect(() => {
    if (!cliInstallJob || cliInstallJob.status !== 'running') return;
    let cancelled = false;
    const regionParam =
      cliInstallJob.pluginId === 'qoder-oauth' &&
      cliInstallJob.cliName === 'qodercn'
        ? 'mainland-cn'
        : undefined;
    const timer = window.setInterval(() => {
      providerAccountsApi
        .getCliInstallStatus(
          cliInstallJob.pluginId,
          regionParam ? { region: regionParam } : undefined
        )
        .then(res => {
          if (cancelled || !res.success || !res.data) return;
          const nextJob = res.data.job;
          if (!nextJob) {
            if (res.data.cliDetected) {
              setCliInstallJob(null);
              setSectionRefreshTrigger(prev => prev + 1);
            }
            return;
          }
          setCliInstallJob(nextJob);
          if (nextJob.status === 'completed') {
            finalizeCompletedInstall(nextJob);
          } else if (nextJob.status === 'failed') {
            toast.error(
              nextJob.error ||
                t('settings.accounts.cliInstall.installFailed', {
                  cli: nextJob.cliName,
                  defaultValue: `Failed to install ${nextJob.cliName}`,
                })
            );
          }
        })
        .catch(() => undefined);
    }, 1200);

    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [cliInstallJob, finalizeCompletedInstall, t]);

  const handleInstallCli = async (pluginId: string) => {
    setStartingCliInstall(true);
    try {
      const regionOpt =
        pluginId === 'qoder-oauth' ? { region: selectedRegion } : undefined;
      const res = await providerAccountsApi.installCli(pluginId, regionOpt);
      if (!res.success || !res.data) {
        throw new Error(
          res.error ||
            t('settings.accounts.cliInstall.installFailed', {
              cli: selectedCapabilities?.interactiveOAuth.cliName || pluginId,
              defaultValue: 'CLI installation failed',
            })
        );
      }
      setCliInstallJob(res.data);
      if (res.data.status === 'completed') {
        finalizeCompletedInstall(res.data);
      }
    } catch (error) {
      const cliLabel =
        selectedCapabilities?.interactiveOAuth.cliName || pluginId;
      toast.error(
        extractCliInstallError(
          error,
          t('settings.accounts.cliInstall.installFailed', {
            cli: cliLabel,
            defaultValue: `Failed to install ${cliLabel}`,
          })
        )
      );
    } finally {
      setStartingCliInstall(false);
    }
  };

  const activeInstallJobForSelected =
    selectedPlugin &&
    cliInstallJob &&
    cliInstallJob.pluginId === selectedPlugin.id
      ? cliInstallJob
      : null;

  const headerActionState = selectedPlugin
    ? resolveAccountsHeaderActionState({
        pluginActive: Boolean(selectedPlugin.active),
        capabilities:
          selectedCapabilities?.pluginId === selectedPlugin.id
            ? selectedCapabilities
            : null,
        installJob: activeInstallJobForSelected,
        startingCliInstall,
      })
    : {
        showInstallCliButton: false,
        showActivateButton: true,
        cliName: null,
        isInstalling: false,
      };

  const displayCliName =
    selectedPlugin?.id === 'qoder-oauth' && selectedRegion === 'mainland-cn'
      ? 'qodercn'
      : headerActionState.cliName;

  return (
    <div className='space-y-6'>
      <div>
        <SettingsTabHeader
          title={t('settings.accounts.title', {
            defaultValue: 'OAuth accounts',
          })}
          description={t('settings.accounts.description', {
            defaultValue:
              'Sign in with official OAuth subscription accounts and switch defaults or track quotas for Chat.',
          })}
        />

        {onOpenPluginsTab && (
          <div className='mb-4 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-gray-200 bg-gray-50 px-3.5 py-2.5 text-xs text-gray-600 dark:border-dark-300 dark:bg-dark-50 dark:text-gray-300'>
            <span className='flex items-center gap-2'>
              <KeyRound className='h-3.5 w-3.5 shrink-0' aria-hidden='true' />
              {t('settings.accounts.apiKeySeparationHint', {
                defaultValue:
                  'API key and custom endpoint providers (OpenAI API, Anthropic API, Gemini API, DeepSeek API) are managed in Plugins.',
              })}
            </span>
            <Button
              type='button'
              variant='outline'
              size='sm'
              onClick={onOpenPluginsTab}
            >
              <Puzzle className='h-3.5 w-3.5 me-1.5' aria-hidden='true' />
              {t('settings.accounts.openPluginsTab', {
                defaultValue: 'Open Plugins',
              })}
            </Button>
          </div>
        )}

        <div
          data-testid='accounts-workspace'
          className='overflow-hidden rounded-xl border border-gray-200 bg-white dark:border-dark-300 dark:bg-dark-100'
        >
          <div className='grid min-h-120 grid-cols-1 lg:grid-cols-[minmax(15rem,0.8fr)_minmax(0,1.6fr)]'>
            <section
              data-testid='accounts-provider-list'
              aria-label={t('settings.accounts.providersLabel', {
                defaultValue: 'OAuth providers',
              })}
              className='border-b border-gray-200 dark:border-dark-300 lg:flex lg:min-h-0 lg:flex-col lg:border-b-0 lg:border-e'
            >
              <div className='border-b border-gray-200 p-4 dark:border-dark-300'>
                <div className='mb-3 flex items-center justify-between gap-2'>
                  <h4 className='text-sm font-semibold text-gray-900 dark:text-gray-100'>
                    {t('settings.accounts.providersLabel', {
                      defaultValue: 'OAuth providers',
                    })}
                  </h4>
                  <span className='rounded-full bg-gray-100 px-2 py-0.5 text-xs text-gray-600 dark:bg-dark-200 dark:text-gray-300'>
                    {oauthPlugins.length}
                  </span>
                </div>
                <div className='relative'>
                  <Search
                    aria-hidden='true'
                    className='absolute inset-s-3 top-1/2 h-4 w-4 -translate-y-1/2 text-gray-400'
                  />
                  <input
                    type='search'
                    value={searchQuery}
                    onChange={event => setSearchQuery(event.target.value)}
                    placeholder={t('settings.plugins.searchProviders', {
                      defaultValue: 'Search providers',
                    })}
                    aria-label={t('settings.plugins.searchProviders', {
                      defaultValue: 'Search providers',
                    })}
                    className='w-full rounded-lg border border-gray-300 bg-white py-2 pe-3 ps-9 text-sm text-gray-900 placeholder:text-ink-muted focus:border-primary-500 focus:outline-hidden focus:ring-2 focus:ring-primary-500/30 dark:border-dark-300 dark:bg-dark-50 dark:text-gray-100'
                  />
                </div>
              </div>

              <div className='max-h-128 space-y-2 overflow-y-auto p-3 lg:min-h-0 lg:max-h-none lg:flex-1'>
                {loading && oauthPlugins.length === 0 ? (
                  <LoadingState
                    size='sm'
                    label={t('settings.plugins.loading')}
                  />
                ) : oauthPlugins.length === 0 ? (
                  <EmptyState
                    icon={UserCheck}
                    size='sm'
                    title={t('settings.accounts.noProviders', {
                      defaultValue: 'No OAuth providers available.',
                    })}
                  />
                ) : filteredPlugins.length === 0 ? (
                  <EmptyState
                    icon={SearchX}
                    size='sm'
                    title={t('settings.plugins.noProvidersFound', {
                      defaultValue: 'No providers match your search.',
                    })}
                  />
                ) : (
                  filteredPlugins.map(plugin => {
                    const selected = effectiveSelectedId === plugin.id;
                    const modelCount =
                      buildPluginProviderCatalog(plugin).length;

                    return (
                      <button
                        key={plugin.id}
                        type='button'
                        data-testid={`accounts-provider-item-${plugin.id}`}
                        aria-current={selected ? 'true' : undefined}
                        onClick={() => {
                          setSelectedPluginId(plugin.id);
                          setSelectedCapabilities(null);
                          setSelectedRegion('global');
                          setCliInstallJob(null);
                        }}
                        className={`w-full rounded-xl border p-3 text-start transition-colors ${
                          selected
                            ? 'border-blue-500 bg-blue-50/70 dark:border-blue-500 dark:bg-blue-950/20'
                            : 'border-gray-200 hover:border-gray-300 hover:bg-gray-50 dark:border-dark-300 dark:hover:border-dark-400 dark:hover:bg-dark-50'
                        }`}
                      >
                        <div className='flex items-start gap-3'>
                          <span
                            aria-hidden='true'
                            className={`mt-1.5 h-2.5 w-2.5 shrink-0 rounded-full ${
                              plugin.active
                                ? 'bg-green-500'
                                : 'bg-gray-400 dark:bg-gray-500'
                            }`}
                          />
                          <span className='min-w-0 flex-1'>
                            <span className='sr-only'>
                              {plugin.active
                                ? t('settings.plugins.activeLabel')
                                : t('settings.plugins.inactive')}
                              .{' '}
                            </span>
                            <span className='block truncate text-sm font-medium text-gray-900 dark:text-gray-100'>
                              {plugin.name}
                            </span>
                            <span className='mt-0.5 block text-xs text-gray-500 dark:text-gray-400'>
                              {modelCount} {t('settings.plugins.models')}
                            </span>
                          </span>
                        </div>
                      </button>
                    );
                  })
                )}
              </div>
            </section>

            <section
              data-testid='accounts-provider-detail'
              className='min-w-0 p-4 sm:p-5'
            >
              {selectedPlugin ? (
                <div>
                  <div className='flex flex-wrap items-start justify-between gap-3 border-b border-gray-200 pb-4 dark:border-dark-300'>
                    <div className='min-w-0'>
                      <div className='flex items-center gap-2'>
                        <span
                          className={`h-2.5 w-2.5 shrink-0 rounded-full ${
                            selectedPlugin.active
                              ? 'bg-green-500'
                              : 'bg-gray-400 dark:bg-gray-500'
                          }`}
                        />
                        <h4 className='truncate text-lg font-semibold text-gray-900 dark:text-gray-100'>
                          {selectedPlugin.name}
                        </h4>
                      </div>
                      <p className='mt-1 text-xs text-gray-500 dark:text-gray-400'>
                        {selectedPlugin.id} ·{' '}
                        {selectedPlugin.active
                          ? t('settings.plugins.activeLabel')
                          : t('settings.plugins.inactive')}
                      </p>
                    </div>

                    <div className='flex flex-wrap items-center gap-2'>
                      {headerActionState.showInstallCliButton &&
                        displayCliName && (
                          <Button
                            variant='primary'
                            size='sm'
                            data-testid='install-cli-btn'
                            onClick={() =>
                              void handleInstallCli(selectedPlugin.id)
                            }
                            disabled={headerActionState.isInstalling}
                          >
                            {headerActionState.isInstalling ? (
                              <>
                                <Loader2
                                  className='h-4 w-4 me-1.5 animate-spin'
                                  aria-hidden='true'
                                />
                                {typeof activeInstallJobForSelected?.progressPercent ===
                                  'number' &&
                                activeInstallJobForSelected.stage ===
                                  'downloading'
                                  ? t(
                                      'settings.accounts.cliInstall.installingWithProgress',
                                      {
                                        cli: displayCliName,
                                        percent:
                                          activeInstallJobForSelected.progressPercent,
                                        defaultValue: `Installing ${displayCliName} (${activeInstallJobForSelected.progressPercent}%)`,
                                      }
                                    )
                                  : t(
                                      'settings.accounts.cliInstall.installingButton',
                                      {
                                        cli: displayCliName,
                                        defaultValue: `Installing ${displayCliName}...`,
                                      }
                                    )}
                              </>
                            ) : (
                              <>
                                <Download
                                  className='h-4 w-4 me-1.5'
                                  aria-hidden='true'
                                />
                                {t(
                                  'settings.accounts.cliInstall.installButton',
                                  {
                                    cli: displayCliName,
                                    defaultValue: `Install ${displayCliName}`,
                                  }
                                )}
                              </>
                            )}
                          </Button>
                        )}

                      {headerActionState.showActivateButton && (
                        <Button
                          variant='outline'
                          size='sm'
                          onClick={() => onActivatePlugin(selectedPlugin.id)}
                          disabled={loading}
                          className={
                            selectedPlugin.active
                              ? 'border-green-300 text-green-600'
                              : ''
                          }
                        >
                          {selectedPlugin.active ? (
                            <>
                              <Check className='h-4 w-4' />
                              {t('settings.plugins.deactivate')}
                            </>
                          ) : (
                            t('settings.plugins.activate')
                          )}
                        </Button>
                      )}
                    </div>
                  </div>

                  {activeInstallJobForSelected &&
                    (activeInstallJobForSelected.status === 'running' ||
                      activeInstallJobForSelected.status === 'failed') && (
                      <div
                        role={
                          activeInstallJobForSelected.status === 'failed'
                            ? 'alert'
                            : 'status'
                        }
                        data-testid={`cli-install-status-${activeInstallJobForSelected.status}`}
                        className={`mt-4 rounded-lg border px-3.5 py-2.5 text-xs ${
                          activeInstallJobForSelected.status === 'failed'
                            ? 'border-red-200 bg-red-50 text-red-900 dark:border-red-900/60 dark:bg-red-950/30 dark:text-red-200'
                            : 'border-blue-200 bg-blue-50 text-blue-900 dark:border-blue-900/60 dark:bg-blue-950/30 dark:text-blue-200'
                        }`}
                      >
                        <div className='flex items-start justify-between gap-2'>
                          <div className='flex items-start gap-2 min-w-0 flex-1'>
                            {activeInstallJobForSelected.status ===
                            'running' ? (
                              <Loader2
                                className='mt-0.5 h-4 w-4 shrink-0 animate-spin'
                                aria-hidden='true'
                              />
                            ) : (
                              <XCircle
                                className='mt-0.5 h-4 w-4 shrink-0'
                                aria-hidden='true'
                              />
                            )}
                            <div className='min-w-0 flex-1'>
                              <p className='font-medium'>
                                {activeInstallJobForSelected.status === 'failed'
                                  ? t(
                                      'settings.accounts.cliInstall.installFailed',
                                      {
                                        cli: activeInstallJobForSelected.cliName,
                                        defaultValue: `Failed to install ${activeInstallJobForSelected.cliName}`,
                                      }
                                    )
                                  : t(
                                      `settings.accounts.cliInstall.stages.${activeInstallJobForSelected.stage}`,
                                      {
                                        cli: activeInstallJobForSelected.cliName,
                                        defaultValue: `Installing ${activeInstallJobForSelected.cliName} (${activeInstallJobForSelected.stage})...`,
                                      }
                                    )}
                              </p>
                              {activeInstallJobForSelected.error && (
                                <p className='mt-0.5 opacity-90' dir='auto'>
                                  {activeInstallJobForSelected.error}
                                </p>
                              )}
                              {activeInstallJobForSelected.status ===
                                'running' &&
                                typeof activeInstallJobForSelected.progressPercent ===
                                  'number' && (
                                  <div className='mt-2 h-1.5 w-full overflow-hidden rounded-full bg-blue-200/80 dark:bg-blue-900/60'>
                                    <div
                                      className='h-full rounded-full bg-blue-600 transition-[width] duration-200 motion-reduce:transition-none dark:bg-blue-400'
                                      style={{
                                        width: `${Math.min(100, Math.max(0, activeInstallJobForSelected.progressPercent))}%`,
                                      }}
                                    />
                                  </div>
                                )}
                            </div>
                          </div>
                          {activeInstallJobForSelected.status === 'failed' && (
                            <Button
                              type='button'
                              variant='ghost'
                              size='sm'
                              aria-label={t('common.close')}
                              onClick={() => setCliInstallJob(null)}
                            >
                              <X className='h-3.5 w-3.5' aria-hidden='true' />
                            </Button>
                          )}
                        </div>
                      </div>
                    )}

                  <ProviderAccountsSection
                    key={selectedPlugin.id}
                    pluginId={selectedPlugin.id}
                    pluginName={selectedPlugin.name}
                    pluginModels={catalog.map(entry => entry.id)}
                    initialOAuthSession={
                      selectedPlugin.id === initialProviderId
                        ? initialOAuthSession
                        : undefined
                    }
                    onAssistantOAuthCompleted={() => {
                      if (!selectedPlugin.active)
                        onActivatePlugin(selectedPlugin.id);
                    }}
                    onAccountsChanged={onAccountsChanged}
                    onCapabilitiesLoaded={handleCapabilitiesLoaded}
                    onRegionChange={setSelectedRegion}
                    refreshTrigger={sectionRefreshTrigger}
                  />
                </div>
              ) : (
                <div className='flex min-h-96 items-center justify-center text-center'>
                  <div>
                    <UserCheck className='mx-auto mb-3 h-10 w-10 text-gray-400' />
                    <p className='text-sm font-medium text-gray-700 dark:text-gray-300'>
                      {t('settings.plugins.selectProvider', {
                        defaultValue: 'Select a provider',
                      })}
                    </p>
                  </div>
                </div>
              )}
            </section>
          </div>
        </div>

        <div className='mt-6'>
          <div className='mb-3 flex justify-end'>
            <Button
              variant='outline'
              size='sm'
              onClick={() => setShowQuotaOverview(!showQuotaOverview)}
            >
              {showQuotaOverview
                ? t('providerAccounts.hideQuotaOverview')
                : t('providerAccounts.showQuotaOverview')}
            </Button>
          </div>
          {showQuotaOverview && <ProviderQuotaDashboard compact />}
        </div>
      </div>
    </div>
  );
}

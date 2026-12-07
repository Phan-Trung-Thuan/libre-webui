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

/**
 * Administrator control over the shared model list: which models people can
 * pick, the order they appear in, and how each one is presented.
 *
 * Edits are staged locally and written in one request, so an administrator
 * can switch a dozen models off and reorder them without the picker changing
 * under everyone mid-edit.
 */

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'react-hot-toast';
import {
  Eye,
  EyeOff,
  GripVertical,
  Image as ImageIcon,
  Pencil,
  Search,
  Star,
  X,
} from 'lucide-react';
import { Button, Input } from '@/components/ui';
import { useChatStore } from '@/store/chatStore';
import { ollamaApi } from '@/utils/api';
import type {
  ModelCatalogConfig,
  ModelPresentation,
} from '@/utils/api/modelApi';
import {
  modelVisibilityKey,
  orderModelsByCatalogPriority,
} from '@/utils/modelVisibility';
import { getErrorMessage } from '@/store/chatStoreHelpers';
import { cn } from '@/utils';
import type { OllamaModel } from '@/types';

type CatalogFilter = 'all' | 'local' | 'provider' | 'hidden';

/** Which side of the hovered row a dragged model would land on. */
type DropEdge = 'before' | 'after';

/** Pictures are stored inline, so keep them small enough to serve cheaply. */
const MAX_AVATAR_BYTES = 192_000;

const providerLabelFor = (model: OllamaModel, fallback: string): string =>
  model.isPlugin ? model.pluginName || model.pluginId || fallback : fallback;

const providerKeyFor = (model: OllamaModel): string =>
  model.isPlugin ? `plugin:${model.pluginId}` : 'ollama';

export const SettingsModelCatalog: React.FC = () => {
  const { t } = useTranslation();
  const models = useChatStore(state => state.models);
  const loadModels = useChatStore(state => state.loadModels);

  const [hidden, setHidden] = useState<string[]>([]);
  const [order, setOrder] = useState<string[]>([]);
  const [starred, setStarred] = useState<string[]>([]);
  const [metadata, setMetadata] = useState<Record<string, ModelPresentation>>(
    {}
  );
  const [search, setSearch] = useState('');
  const [knowledge, setKnowledge] = useState<
    NonNullable<ModelCatalogConfig['knowledgeProfiles']>
  >({});
  const [researchStatus, setResearchStatus] = useState<string | null>(null);
  const [autoHide, setAutoHide] = useState(false);
  const [automaticHidden, setAutomaticHidden] = useState<
    NonNullable<ModelCatalogConfig['automaticHidden']>
  >({});
  const [filter, setFilter] = useState<CatalogFilter>('all');
  const [editing, setEditing] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [dragKey, setDragKey] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<{
    key: string;
    edge: DropEdge;
  } | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const pendingAvatarKey = useRef<string | null>(null);

  const catalogModels = useMemo(
    () => models.filter(model => !model.isPersona && !model.isAgent),
    [models]
  );

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const response = await ollamaApi.getModelVisibility();
        if (cancelled || !response.success || !response.data) return;
        const { hidden: h, order: o, starred: s, metadata: m } = response.data;
        setHidden(h ?? []);
        setOrder(o ?? []);
        setStarred(s ?? []);
        setMetadata(m ?? {});
        setKnowledge(response.data.knowledgeProfiles ?? {});
        setResearchStatus(response.data.knowledgeResearchStatus ?? null);
        setAutoHide(response.data.knowledgeAutoHide ?? false);
        setAutomaticHidden(response.data.automaticHidden ?? {});
      } catch {
        // An unreadable catalog is an empty one; edits still write through.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const hiddenSet = useMemo(() => new Set(hidden), [hidden]);
  const starredSet = useMemo(() => new Set(starred), [starred]);

  const orderedModels = useMemo(() => {
    const models = orderModelsByCatalogPriority(catalogModels, order, starred);
    return [
      ...models.filter(model => !hiddenSet.has(modelVisibilityKey(model))),
      ...models.filter(model => hiddenSet.has(modelVisibilityKey(model))),
    ];
  }, [catalogModels, order, starred, hiddenSet]);

  const visibleModels = useMemo(() => {
    const query = search.trim().toLowerCase();
    return orderedModels.filter(model => {
      const key = modelVisibilityKey(model);
      if (filter === 'local' && model.isPlugin) return false;
      if (filter === 'provider' && !model.isPlugin) return false;
      if (filter === 'hidden' && !hiddenSet.has(key)) return false;
      if (!query) return true;
      const label = metadata[key]?.label ?? '';
      return (
        model.name.toLowerCase().includes(query) ||
        label.toLowerCase().includes(query) ||
        providerLabelFor(model, 'ollama').toLowerCase().includes(query) ||
        !!model.pluginId?.toLowerCase().includes(query)
      );
    });
  }, [orderedModels, search, filter, hiddenSet, metadata]);

  const providerGroups = new Map<string, OllamaModel[]>();
  for (const model of visibleModels) {
    const key = providerKeyFor(model);
    const group = providerGroups.get(key);
    if (group) group.push(model);
    else providerGroups.set(key, [model]);
  }

  /**
   * Hiding a single model applies at once, the way it did before this screen
   * gained ordering: one switch, one effect, no trip through Save.
   */
  const setEnabled = async (key: string, enabled: boolean) => {
    const previous = hidden;
    const next = enabled
      ? previous.filter(entry => entry !== key)
      : [...previous, key];
    setHidden(next);
    await persist(
      {
        hidden: next,
        ...(enabled && automaticHidden[key] ? { restoreAutomatic: [key] } : {}),
      },
      () => setHidden(previous)
    );
  };

  const bulkSet = (enabled: boolean) => {
    const keys = new Set(visibleModels.map(modelVisibilityKey));
    const previous = hidden;
    const next = enabled
      ? previous.filter(entry => !keys.has(entry))
      : [...new Set([...previous, ...keys])];
    setHidden(next);
    void persist(
      {
        hidden: next,
        ...(enabled
          ? { restoreAutomatic: [...keys].filter(key => automaticHidden[key]) }
          : {}),
      },
      () => setHidden(previous)
    );
  };

  const setStarredModel = (key: string, isStarred: boolean) => {
    const previous = starred;
    const next = isStarred
      ? [key, ...previous.filter(entry => entry !== key)]
      : previous.filter(entry => entry !== key);
    setStarred(next);
    void persist({ starred: next }, () => setStarred(previous));
  };

  const canReorder = (fromKey: string, toKey: string) =>
    fromKey !== toKey &&
    [...providerGroups.values()].some(group =>
      [fromKey, toKey].every(key =>
        group.some(model => modelVisibilityKey(model) === key)
      )
    ) &&
    hiddenSet.has(fromKey) === hiddenSet.has(toKey) &&
    starredSet.has(fromKey) === starredSet.has(toKey);

  const moveTo = (fromKey: string, toKey: string, edge: DropEdge) => {
    if (!canReorder(fromKey, toKey)) return;
    const keys = orderedModels.map(modelVisibilityKey);
    const from = keys.indexOf(fromKey);
    if (from === -1) return;
    keys.splice(from, 1);
    const target = keys.indexOf(toKey);
    if (target === -1) return;
    keys.splice(edge === 'after' ? target + 1 : target, 0, fromKey);
    const previous = order;
    const previousStarred = starred;
    const nextStarred = [
      ...keys.filter(key => starredSet.has(key)),
      ...starred.filter(key => !keys.includes(key)),
    ];
    setOrder(keys);
    if (starredSet.has(fromKey)) setStarred(nextStarred);
    void persist(
      starredSet.has(fromKey)
        ? { order: keys, starred: nextStarred }
        : { order: keys },
      () => {
        setOrder(previous);
        setStarred(previousStarred);
      }
    );
  };

  const nextMetadata = (
    current: Record<string, ModelPresentation>,
    key: string,
    patch: ModelPresentation
  ) => {
    const next = { ...current, [key]: { ...current[key], ...patch } };
    if (
      !next[key].label &&
      !next[key].avatar &&
      !next[key].strengths?.length &&
      !next[key].weaknesses?.length
    )
      delete next[key];
    return next;
  };

  /** Typing stays local; `commit` writes it through. */
  const updateMetadata = (
    key: string,
    patch: ModelPresentation,
    commit = false
  ) => {
    const previous = metadata;
    const next = nextMetadata(previous, key, patch);
    setMetadata(next);
    if (commit) void persist({ metadata: next }, () => setMetadata(previous));
  };

  const handleAvatarPick = (key: string) => {
    pendingAvatarKey.current = key;
    fileInputRef.current?.click();
  };

  const handleAvatarFile = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    const key = pendingAvatarKey.current;
    event.target.value = '';
    if (!file || !key) return;
    if (!file.type.startsWith('image/')) {
      toast.error(t('modelManager.catalog.pictureInvalid'));
      return;
    }
    if (file.size > MAX_AVATAR_BYTES) {
      toast.error(t('modelManager.catalog.pictureTooLarge'));
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        updateMetadata(key, { avatar: reader.result }, true);
      }
    };
    reader.readAsDataURL(file);
  };

  /**
   * Every edit on this screen writes straight through, so nothing sits in a
   * pending state waiting to be confirmed. On failure the previous value is
   * restored so the list never shows something the server did not accept.
   */
  const persist = async (
    update: Partial<{
      hidden: string[];
      order: string[];
      starred: string[];
      metadata: Record<string, ModelPresentation>;
      knowledgeAutoHide: boolean;
      restoreAutomatic: string[];
    }>,
    revert: () => void
  ) => {
    setSaving(true);
    try {
      const response = await ollamaApi.setModelVisibility(update);
      if (!response.success) {
        revert();
        toast.error(
          response.error ?? t('modelManager.catalog.visibilityFailed')
        );
        return;
      }
      if (response.data?.automaticHidden) {
        setAutomaticHidden(response.data.automaticHidden);
        if (update.knowledgeAutoHide !== undefined || update.hidden)
          setHidden(response.data.hidden);
      }
      if (update.knowledgeAutoHide !== undefined)
        setResearchStatus(response.data?.knowledgeResearchStatus ?? null);
      await loadModels();
    } catch (error) {
      revert();
      toast.error(
        getErrorMessage(error, t('modelManager.catalog.visibilityFailed'))
      );
    } finally {
      setSaving(false);
    }
  };

  const filters: { id: CatalogFilter; label: string }[] = [
    { id: 'all', label: t('modelManager.catalog.filterAll') },
    { id: 'local', label: t('modelManager.catalog.filterLocal') },
    { id: 'provider', label: t('modelManager.catalog.filterProviders') },
    { id: 'hidden', label: t('modelManager.catalog.filterHidden') },
  ];

  return (
    <div className='space-y-3' data-testid='model-catalog'>
      <div className='flex items-baseline justify-between gap-3'>
        <h4 className='text-sm font-medium text-gray-900 dark:text-gray-100'>
          {t('modelManager.sections.catalog')}
          <span className='ms-2 text-xs font-normal text-gray-500 dark:text-gray-400'>
            {catalogModels.length}
          </span>
        </h4>
        {saving && (
          <span className='text-xs text-gray-500 dark:text-gray-400'>
            {t('modelManager.catalog.saving')}
          </span>
        )}
      </div>

      <div>
        <label
          htmlFor='catalog-auto-hide'
          className='inline-flex items-center gap-2 text-sm text-ink'
        >
          <input
            id='catalog-auto-hide'
            aria-describedby='catalog-auto-hide-help'
            type='checkbox'
            className='mt-1'
            checked={autoHide}
            disabled={saving}
            onChange={event => {
              const next = event.target.checked;
              setAutoHide(next);
              void persist({ knowledgeAutoHide: next }, () =>
                setAutoHide(!next)
              );
            }}
          />
          {t('modelKnowledge.autoHide')}
        </label>
        <p id='catalog-auto-hide-help' className='text-xs text-ink-muted'>
          {t('modelKnowledge.autoHideHelp')}
        </p>
        {autoHide && (
          <p role='status' className='mt-1 text-xs text-ink-muted'>
            {t(`modelKnowledge.${researchStatus ?? 'pendingReview'}`)}
          </p>
        )}
      </div>

      <div className='flex flex-wrap items-center gap-2'>
        <div className='relative min-w-[180px] flex-1'>
          <Search className='pointer-events-none absolute inset-s-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-gray-400' />
          <Input
            value={search}
            onChange={event => setSearch(event.target.value)}
            placeholder={t('modelManager.catalog.searchPlaceholder')}
            aria-label={t('modelManager.catalog.searchPlaceholder')}
            className='ps-9'
          />
        </div>
        <select
          value={filter}
          onChange={event => setFilter(event.target.value as CatalogFilter)}
          className='h-9 rounded-lg border border-gray-200 bg-white px-2 text-xs text-gray-700 dark:border-dark-300 dark:bg-dark-100 dark:text-gray-200'
          aria-label={t('modelManager.catalog.filterLabel')}
        >
          {filters.map(entry => (
            <option key={entry.id} value={entry.id}>
              {entry.label}
            </option>
          ))}
        </select>
        <Button size='sm' variant='outline' onClick={() => bulkSet(true)}>
          {t('modelManager.catalog.enableAll')}
        </Button>
        <Button size='sm' variant='outline' onClick={() => bulkSet(false)}>
          {t('modelManager.catalog.disableAll')}
        </Button>
      </div>

      <input
        ref={fileInputRef}
        type='file'
        accept='image/*'
        onChange={handleAvatarFile}
        className='hidden'
      />

      <div className='overflow-x-auto rounded-lg border border-line'>
        {visibleModels.length === 0 && (
          <p className='px-3 py-6 text-center text-xs text-gray-500 dark:text-gray-400'>
            {catalogModels.length === 0
              ? t('modelManager.catalog.noModels')
              : t('modelManager.catalog.empty')}
          </p>
        )}
        {visibleModels.length > 0 && (
          <table
            className='w-full text-start text-sm'
            aria-label={t('modelManager.sections.catalog')}
          >
            <thead className='border-b border-line bg-surface-raised text-ink-muted'>
              <tr>
                <th scope='col' className='px-3 py-2 text-start'>
                  {t('models.title')}
                </th>
                <th scope='col' className='px-3 py-2 text-end'>
                  {t('modelSelector.actions')}
                </th>
              </tr>
            </thead>
            {Array.from(providerGroups, ([id, models]) => (
              <React.Fragment key={id}>
                <tbody data-testid='catalog-provider-heading'>
                  <tr>
                    <th
                      colSpan={2}
                      className='border-b border-line bg-surface-raised px-3 py-2 text-start'
                    >
                      {providerLabelFor(
                        models[0]!,
                        t('modelManager.catalog.providerOllama')
                      )}
                    </th>
                  </tr>
                </tbody>
                {models.map(model => {
                  const key = modelVisibilityKey(model);
                  const entry = metadata[key] ?? {};
                  const record = knowledge[key];
                  const profile =
                    !record?.fingerprint ||
                    record.fingerprint ===
                      (model.isPlugin
                        ? model.name
                        : (model.digest ?? model.name))
                      ? record
                      : undefined;
                  const enabled = !hiddenSet.has(key);
                  const automatic = automaticHidden[key];
                  const isStarred = starredSet.has(key);
                  const isEditing = editing === key;
                  const starLabel = t(
                    isStarred
                      ? 'modelManager.catalog.unstar'
                      : 'modelManager.catalog.star',
                    { name: entry.label || model.name }
                  );
                  return (
                    <tbody
                      key={key}
                      data-testid='model-catalog-row'
                      className='border-b border-line last:border-b-0'
                    >
                      <tr
                        draggable
                        onDragStart={() => setDragKey(key)}
                        onDragEnd={() => {
                          setDragKey(null);
                          setDropTarget(null);
                        }}
                        onDragOver={event => {
                          if (!dragKey || !canReorder(dragKey, key)) {
                            setDropTarget(null);
                            return;
                          }
                          event.preventDefault();
                          // Which half of the row the pointer is over decides whether
                          // the model lands above or below it.
                          const rect =
                            event.currentTarget.getBoundingClientRect();
                          const edge =
                            event.clientY - rect.top < rect.height / 2
                              ? 'before'
                              : 'after';
                          setDropTarget(current =>
                            current?.key === key && current.edge === edge
                              ? current
                              : { key, edge }
                          );
                        }}
                        onDrop={event => {
                          event.preventDefault();
                          if (dragKey) {
                            moveTo(
                              dragKey,
                              key,
                              dropTarget?.key === key
                                ? dropTarget.edge
                                : 'before'
                            );
                          }
                          setDragKey(null);
                          setDropTarget(null);
                        }}
                        className={cn(
                          dragKey === key && 'opacity-50',
                          dropTarget?.key === key &&
                            (dropTarget.edge === 'before'
                              ? 'shadow-[inset_0_2px_var(--color-primary-500)]'
                              : 'shadow-[inset_0_-2px_var(--color-primary-500)]')
                        )}
                      >
                        <th
                          scope='row'
                          className='px-3 py-2 text-start font-normal'
                        >
                          <div className='flex items-center gap-2'>
                            <GripVertical
                              className='h-4 w-4 shrink-0 cursor-grab text-gray-300 dark:text-dark-500'
                              aria-hidden='true'
                            />
                            <button
                              type='button'
                              onClick={() => handleAvatarPick(key)}
                              title={t('modelManager.catalog.setPicture')}
                              aria-label={t('modelManager.catalog.setPicture')}
                              className='flex h-7 w-7 shrink-0 items-center justify-center overflow-hidden rounded-full border border-gray-200 bg-gray-50 text-gray-400 dark:border-dark-300 dark:bg-dark-200'
                            >
                              {entry.avatar ? (
                                <img
                                  src={entry.avatar}
                                  alt=''
                                  className='h-full w-full object-cover'
                                />
                              ) : (
                                <ImageIcon className='h-3.5 w-3.5' />
                              )}
                            </button>
                            <div className='min-w-0 flex-1'>
                              <span className='block truncate text-sm text-gray-900 dark:text-gray-100'>
                                {entry.label || model.name}
                              </span>
                              {entry.label && (
                                <span className='block text-xs text-ink-muted'>
                                  {model.name}
                                </span>
                              )}
                            </div>
                          </div>
                        </th>
                        <td className='px-3 py-2'>
                          <div className='flex items-center justify-end gap-2'>
                            {!enabled && (
                              <span className='shrink-0 rounded-md bg-gray-100 px-1.5 py-0.5 text-[10px] text-gray-500 dark:bg-dark-200 dark:text-gray-400'>
                                {automatic
                                  ? t('modelKnowledge.autoHidden')
                                  : t('modelManager.catalog.hidden')}
                              </span>
                            )}
                            <button
                              type='button'
                              onClick={() => setStarredModel(key, !isStarred)}
                              aria-pressed={isStarred}
                              title={starLabel}
                              aria-label={starLabel}
                              className={cn(
                                'flex h-7 w-7 shrink-0 items-center justify-center rounded-md transition-colors hover:bg-gray-100 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-primary-500 focus-visible:ring-offset-1 dark:hover:bg-dark-200 dark:focus-visible:ring-offset-dark-100',
                                isStarred
                                  ? 'text-primary-600 dark:text-primary-400'
                                  : 'text-gray-400 hover:text-gray-700 dark:hover:text-gray-200'
                              )}
                            >
                              <Star
                                className={cn(
                                  'h-4 w-4',
                                  isStarred && 'fill-current'
                                )}
                                aria-hidden='true'
                              />
                            </button>
                            <button
                              type='button'
                              onClick={() => setEditing(isEditing ? null : key)}
                              title={t('modelKnowledge.edit')}
                              aria-label={t('modelKnowledge.edit')}
                              aria-expanded={isEditing}
                              className='flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-gray-400 hover:bg-gray-100 hover:text-gray-700 dark:hover:bg-dark-200'
                            >
                              {isEditing ? (
                                <X className='h-3.5 w-3.5' />
                              ) : (
                                <Pencil className='h-3.5 w-3.5' />
                              )}
                            </button>
                            <button
                              type='button'
                              onClick={() => void setEnabled(key, !enabled)}
                              aria-pressed={!enabled}
                              title={
                                enabled
                                  ? t('modelManager.catalog.hide')
                                  : t('modelManager.catalog.show')
                              }
                              aria-label={
                                enabled
                                  ? t('modelManager.catalog.hide')
                                  : t('modelManager.catalog.show')
                              }
                              className={cn(
                                'flex h-7 w-7 shrink-0 items-center justify-center rounded-md transition-colors',
                                enabled
                                  ? 'text-gray-400 hover:bg-gray-100 hover:text-gray-700 dark:hover:bg-dark-200'
                                  : 'text-warning-600 hover:bg-gray-100 dark:text-warning-500 dark:hover:bg-dark-200'
                              )}
                            >
                              {enabled ? (
                                <Eye className='h-4 w-4' />
                              ) : (
                                <EyeOff className='h-4 w-4' />
                              )}
                            </button>
                          </div>
                        </td>
                      </tr>

                      {isEditing && (
                        <tr>
                          <td colSpan={2} className='px-3 pb-3'>
                            <div className='flex flex-wrap items-center gap-2 ps-8'>
                              {automatic && (
                                <div className='w-full space-y-1 text-xs text-ink-muted'>
                                  <p>
                                    {automatic.replacement
                                      ? t('modelKnowledge.replacement', {
                                          model: automatic.replacement,
                                        })
                                      : t('modelKnowledge.retired')}
                                  </p>
                                  {automatic.sources.map(url => (
                                    <a
                                      key={url}
                                      href={url}
                                      target='_blank'
                                      rel='noreferrer'
                                      className='block break-all underline'
                                    >
                                      {url}
                                    </a>
                                  ))}
                                </div>
                              )}
                              <Input
                                value={entry.label ?? ''}
                                onChange={event =>
                                  updateMetadata(key, {
                                    label: event.target.value,
                                  })
                                }
                                onBlur={event =>
                                  updateMetadata(
                                    key,
                                    { label: event.target.value },
                                    true
                                  )
                                }
                                placeholder={model.name}
                                aria-label={t(
                                  'modelManager.catalog.displayName',
                                  {
                                    name: model.name,
                                  }
                                )}
                                className='h-8 max-w-xs text-xs'
                              />
                              {entry.avatar && (
                                <Button
                                  size='sm'
                                  variant='ghost'
                                  onClick={() =>
                                    updateMetadata(key, { avatar: '' }, true)
                                  }
                                >
                                  {t('modelManager.catalog.clearPicture')}
                                </Button>
                              )}
                              {(['strengths', 'weaknesses'] as const).map(
                                field => (
                                  <label
                                    key={field}
                                    className='block w-full space-y-1 text-xs text-ink-muted'
                                  >
                                    <span>{t(`modelKnowledge.${field}`)}</span>
                                    <Input
                                      defaultValue={
                                        entry[field]?.join(', ') ?? ''
                                      }
                                      placeholder={
                                        profile?.[field].join(', ') ||
                                        t('modelKnowledge.phrases')
                                      }
                                      maxLength={2400}
                                      onBlur={event => {
                                        const phrases = event.target.value
                                          .split(/[,\n]/)
                                          .map(value => value.trim())
                                          .filter(Boolean);
                                        if (
                                          phrases.join(', ') !==
                                          (entry[field] ?? []).join(', ')
                                        )
                                          updateMetadata(
                                            key,
                                            { [field]: phrases },
                                            true
                                          );
                                      }}
                                      className='h-8 text-xs'
                                    />
                                  </label>
                                )
                              )}
                              {profile?.sources.length ? (
                                <ul className='w-full space-y-1 text-xs'>
                                  {profile.sources.map(url => (
                                    <li key={url}>
                                      <a
                                        href={url}
                                        target='_blank'
                                        rel='noreferrer'
                                        className='break-all text-primary-600 underline dark:text-primary-400'
                                      >
                                        {url}
                                      </a>
                                    </li>
                                  ))}
                                </ul>
                              ) : (
                                <p className='w-full text-xs text-ink-muted'>
                                  {t('modelKnowledge.noEvidence')}
                                </p>
                              )}
                            </div>
                          </td>
                        </tr>
                      )}
                    </tbody>
                  );
                })}
              </React.Fragment>
            ))}
          </table>
        )}
      </div>
    </div>
  );
};

export default SettingsModelCatalog;

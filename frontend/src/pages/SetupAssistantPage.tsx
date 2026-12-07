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

import { useEffect, useRef, useState } from 'react';
import { ArrowUp, Bot, Square } from 'lucide-react';
import { ChatMessage } from '@/components/ChatMessage';
import { CodeAwareTextarea } from '@/components/CodeAwareTextarea';
import { ModelSelector } from '@/components/ModelSelector';
import {
  composerSendButtonClass,
  composerStopButtonClass,
  composerSurfaceClass,
  composerTextareaClass,
} from '@/components/composer/composerStyles';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui';
import { changeAppLanguage, supportedLanguages } from '@/i18n';
import { useAppStore } from '@/store/appStore';
import { useChatStore } from '@/store/chatStore';
import type { Theme } from '@/types';
import { chatApi, preferencesApi } from '@/utils/api';
import { isHttpError } from '@/utils/api/httpClient';
import {
  chatModelOptionKey,
  chatModelSelectionFromModel,
  withAutoChatModel,
} from '@/utils/chatModelSelection';
import { normalizeTheme } from '@/utils/theme';
import { modelVisibilityKey } from '@/utils/modelVisibility';

const themeModes = ['light', 'dark', 'amoled', 'celestial'] as const;
const providerNames = {
  'antigravity-oauth': 'Antigravity',
  'claude-oauth': 'Claude',
  'codex-oauth': 'Codex (ChatGPT)',
  'gemini-oauth': 'Gemini',
};
const sectionLabels = {
  appearance: 'settings.tabs.appearance',
  models: 'settings.tabs.model',
  'model-manager': 'models.title',
  generation: 'settings.tabs.generation',
  documents: 'settings.tabs.documents',
  accounts: 'settings.tabs.accounts',
  plugins: 'settings.tabs.plugins',
  tools: 'sidebar.navigation.tools',
  tts: 'settings.tabs.tts',
  'image-gen': 'settings.tabs.imageGen',
  shortcuts: 'settings.tabs.shortcuts',
  notifications: 'settings.tabs.notifications',
};
const preferenceLabels = {
  wideMode: 'settings.appearance.wideMode',
  showUsername: 'settings.appearance.chatInterface.showUsername',
  showFollowUpSuggestions:
    'settings.appearance.chatInterface.followUpSuggestions',
  autoOpenArtifactPanel: 'settings.appearance.chatInterface.autoOpenArtifacts',
};

type Action =
  | { kind: 'language'; value: (typeof supportedLanguages)[number]['code'] }
  | { kind: 'theme'; value: Theme['mode'] }
  | { kind: 'provider'; value: keyof typeof providerNames }
  | { kind: 'section'; value: keyof typeof sectionLabels }
  | {
      kind: 'preference';
      value: keyof typeof preferenceLabels;
      enabled: boolean;
    };

interface Props {
  onOpenProvider: (id: string) => Promise<void>;
  onOpenSection: (id: string) => void;
}

function parseSetupReply(content: string): {
  reply: string;
  action: Action | null;
} {
  const { reply, action } = JSON.parse(
    content.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, '$1')
  ) as {
    reply?: unknown;
    action?: { kind?: string; value?: string; enabled?: boolean } | null;
  };
  if (typeof reply !== 'string' || !reply.trim() || reply.length > 1000)
    throw new Error();
  if (action === null) return { reply, action };
  const value = action?.value;
  if (typeof value !== 'string') throw new Error();
  switch (action?.kind) {
    case 'language': {
      const language = supportedLanguages.find(
        language => language.code === value
      );
      if (language)
        return { reply, action: { kind: 'language', value: language.code } };
      break;
    }
    case 'theme':
      if (themeModes.some(mode => value === mode))
        return {
          reply,
          action: { kind: 'theme', value: value as Theme['mode'] },
        };
      break;
    case 'provider':
      if (Object.keys(providerNames).includes(value))
        return {
          reply,
          action: {
            kind: 'provider',
            value: value as keyof typeof providerNames,
          },
        };
      break;
    case 'section':
      if (Object.keys(sectionLabels).includes(value))
        return {
          reply,
          action: {
            kind: 'section',
            value: value as keyof typeof sectionLabels,
          },
        };
      break;
    case 'preference':
      if (
        Object.keys(preferenceLabels).includes(value) &&
        typeof action.enabled === 'boolean'
      )
        return {
          reply,
          action: {
            kind: 'preference',
            value: value as keyof typeof preferenceLabels,
            enabled: action.enabled,
          },
        };
  }
  throw new Error();
}

type Result =
  | 'done'
  | 'failed'
  | 'modelFailed'
  | 'autoUnavailable'
  | 'rateLimited'
  | 'undone'
  | 'signInStarted';
type Turn = {
  request: string;
  timestamp: number;
  proposal: Action | null;
  reply: string;
  result: Result | null;
};

export default function SetupAssistantPage({
  onOpenProvider,
  onOpenSection,
}: Props) {
  const { t, i18n } = useTranslation();
  const [text, setText] = useState('');
  const [request, setRequest] = useState('');
  const [timestamp, setTimestamp] = useState(0);
  const [history, setHistory] = useState<Turn[]>([]);
  const endOfHistory = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const [proposal, setProposal] = useState<Action | null>(null);
  const [reply, setReply] = useState('');
  const [result, setResult] = useState<Result | null>(null);
  const [busy, setBusy] = useState(false);
  const [undo, setUndo] = useState<(() => Promise<void>) | null>(null);
  const generation = useRef<AbortController | null>(null);
  const [modelKey, setModelKey] = useState('');
  const models = useChatStore(state => state.models);
  const hiddenModels = useChatStore(state => state.hiddenModels);
  const loadModels = useChatStore(state => state.loadModels);
  const available = models.filter(
    model =>
      !model.isPersona &&
      !model.isAgent &&
      !model.isDecision &&
      !model.isLegacySelection &&
      (!model.isPlugin || Boolean(model.pluginId)) &&
      !hiddenModels.includes(modelVisibilityKey(model))
  );
  const choices = withAutoChatModel(available);
  const selected = modelKey
    ? choices.find(model => chatModelOptionKey(model) === modelKey)
    : choices[0];

  useEffect(() => {
    void loadModels({ quiet: true });
    return () => generation.current?.abort();
  }, [loadModels]);

  useEffect(() => {
    if (request) endOfHistory.current?.scrollIntoView({ block: 'nearest' });
  }, [request, reply, result]);

  useEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    textarea.style.height = 'auto';
    if (text)
      textarea.style.height = `${Math.min(textarea.scrollHeight, 160)}px`;
  }, [text]);

  const onChangeTheme = (mode: Theme['mode']) => {
    const { theme, updateTheme } = useAppStore.getState();
    updateTheme(normalizeTheme({ ...theme, mode }));
  };

  const describe = (action: Action) => {
    switch (action.kind) {
      case 'provider':
        return t('setupAssistant.actions.providerSignIn', {
          value: providerNames[action.value],
        });
      case 'section':
        return t('setupAssistant.actions.section', {
          value: t(sectionLabels[action.value]),
        });
      case 'preference':
        return t(
          action.enabled
            ? 'setupAssistant.actions.enable'
            : 'setupAssistant.actions.disable',
          {
            value: t(preferenceLabels[action.value]),
          }
        );
      case 'theme':
      case 'language':
        return t(`setupAssistant.actions.${action.kind}`, {
          value: action.value,
        });
    }
  };

  const setPreference = async (
    key: keyof typeof preferenceLabels,
    enabled: boolean
  ) => {
    const updates = { [key]: enabled };
    const saved = await preferencesApi.updatePreferences(updates);
    if (!saved.success) throw new Error();
    useAppStore.getState().setPreferences(updates);
  };

  const apply = async (action: Action) => {
    setBusy(true);
    try {
      if (action.kind === 'provider') {
        await onOpenProvider(action.value);
        setResult('signInStarted');
        return;
      } else if (action.kind === 'section') onOpenSection(action.value);
      else if (action.kind === 'preference') {
        const previous =
          useAppStore.getState().preferences[action.value] ??
          (action.value === 'showFollowUpSuggestions' ||
            action.value === 'autoOpenArtifactPanel');
        await setPreference(action.value, action.enabled);
        setUndo(() => () => setPreference(action.value, previous));
      } else if (action.kind === 'theme') {
        const previous = useAppStore.getState().theme.mode;
        onChangeTheme(action.value);
        if (useAppStore.getState().theme.mode !== action.value)
          throw new Error();
        setUndo(() => async () => onChangeTheme(previous));
      } else {
        const previous = i18n.resolvedLanguage ?? i18n.language;
        await changeAppLanguage(action.value);
        if (i18n.resolvedLanguage !== action.value) throw new Error();
        setUndo(() => async () => {
          await changeAppLanguage(previous);
        });
      }
      setResult('done');
    } catch {
      setResult('failed');
    } finally {
      setBusy(false);
    }
  };

  const submit = async (submittedAt: number) => {
    const message = text.trim();
    if (!message || busy || generation.current || !selected) return;
    const turns = request
      ? [...history, { request, timestamp, proposal, reply, result }]
      : history;
    const controller = new AbortController();
    generation.current = controller;
    setHistory(turns);
    setRequest(message);
    setTimestamp(submittedAt);
    setText('');
    setProposal(null);
    setReply('');
    setResult(null);
    setUndo(null);
    setBusy(true);
    try {
      const preferences = useAppStore.getState().preferences;
      const response = await chatApi.planSetup(
        chatModelSelectionFromModel(selected),
        [
          {
            role: 'system',
            content: `You are the Libre WebUI Setup Assistant. Understand what the user wants using the conversation and current settings. Reply briefly in the user's language. Return only JSON with "reply" (a short natural-language answer) and "action" (null or one object from the tools below).
Return an action only when the user clearly asks you to carry it out. Ask a question if the requested setting or value is ambiguous. Libre applies a validated preference change immediately and reports the result. Do not claim success in your reply. If several changes are requested, return the first and mention the remaining changes. For a provider action, Libre opens the provider sign-in page when the user clicks the sign-in button. Never ask for passwords, API keys, or tokens. Do not propose any action outside these tools.
Actions and allowed values:
- {"kind":"language","value":language code}: ${supportedLanguages.map(language => `${language.code}=${language.name}`).join(', ')}
- {"kind":"theme","value":mode}: ${themeModes.join(', ')}
- {"kind":"provider","value":provider id}: ${Object.entries(providerNames)
              .map(([id, name]) => `${id}=${name}`)
              .join(', ')}
- {"kind":"section","value":section id}: ${Object.keys(sectionLabels).join(', ')}
- {"kind":"preference","value":preference id,"enabled":boolean}: ${Object.keys(preferenceLabels).join(', ')}
Current settings: ${JSON.stringify({
              language: i18n.resolvedLanguage,
              theme: useAppStore.getState().theme.mode,
              ...Object.fromEntries(
                Object.keys(preferenceLabels).map(key => [
                  key,
                  preferences[key as keyof typeof preferenceLabels],
                ])
              ),
            })}`,
          },
          ...turns.slice(-8).flatMap(turn => [
            { role: 'user' as const, content: turn.request },
            {
              role: 'assistant' as const,
              content: JSON.stringify({
                reply: turn.reply,
                action: turn.proposal,
                outcome: turn.result ?? 'not applied',
              }),
            },
          ]),
          { role: 'user', content: message },
        ],
        controller.signal
      );
      if (controller.signal.aborted) return;
      if (!response.success || !response.data) throw new Error();
      const answer = parseSetupReply(response.data.content);
      setReply(answer.reply);
      setProposal(answer.action);
      if (answer.action && answer.action.kind !== 'provider') {
        await apply(answer.action);
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      if (isHttpError(error) && error.response?.status === 429) {
        const body = error.response.data as { code?: string } | undefined;
        setResult(
          body?.code === 'AUTO_ROUTING_UNAVAILABLE'
            ? 'autoUnavailable'
            : 'rateLimited'
        );
      } else {
        setResult('modelFailed');
      }
    } finally {
      if (!controller.signal.aborted) {
        generation.current = null;
        setBusy(false);
      }
    }
  };

  const assistantName = t('setupAssistant.title');
  return (
    <section
      data-testid='setup-assistant-chat'
      className='flex h-full min-h-0 flex-col'
    >
      <div
        className='min-h-0 flex-1 overflow-y-auto scrollbar-thin'
        aria-live='polite'
      >
        {request ? (
          <div className='mx-auto w-full min-w-0 max-w-3xl space-y-5 px-4 py-8 sm:px-6 md:px-8 wide:max-w-none wide:md:px-12'>
            {[...history, { request, timestamp, proposal, reply, result }].map(
              (turn, index) => {
                const current = index === history.length;
                const answer = [
                  turn.reply,
                  turn.result
                    ? t(`setupAssistant.${turn.result}`)
                    : turn.proposal
                      ? describe(turn.proposal)
                      : '',
                  current && busy && !turn.reply ? t('common.loading') : '',
                ]
                  .filter(Boolean)
                  .join('\n\n');
                return (
                  <div key={index} className='space-y-5'>
                    <ChatMessage
                      standaloneAssistantName={assistantName}
                      message={{
                        id: `setup-${index}-user`,
                        role: 'user',
                        content: turn.request,
                        timestamp: turn.timestamp,
                      }}
                    />
                    {answer && (
                      <ChatMessage
                        standaloneAssistantName={assistantName}
                        message={{
                          id: `setup-${index}-assistant`,
                          role: 'assistant',
                          content: answer,
                          timestamp: turn.timestamp,
                        }}
                      />
                    )}
                    {current && (proposal?.kind === 'provider' || undo) && (
                      <div className='flex gap-2 ps-10'>
                        {proposal?.kind === 'provider' &&
                          (!result || result === 'failed') && (
                            <Button
                              size='sm'
                              onClick={() => void apply(proposal)}
                              disabled={busy}
                            >
                              {t('setupAssistant.signIn', {
                                value: providerNames[proposal.value],
                              })}
                            </Button>
                          )}
                        {undo && result === 'done' && (
                          <Button
                            size='sm'
                            variant='outline'
                            disabled={busy}
                            onClick={() => {
                              setBusy(true);
                              void undo()
                                .then(() => {
                                  setUndo(null);
                                  setResult('undone');
                                })
                                .catch(() => setResult('failed'))
                                .finally(() => setBusy(false));
                            }}
                          >
                            {t('setupAssistant.undo')}
                          </Button>
                        )}
                      </div>
                    )}
                  </div>
                );
              }
            )}
            <div ref={endOfHistory} />
          </div>
        ) : (
          <div className='flex h-full flex-col items-center justify-center gap-3 px-4 text-center'>
            <Bot className='h-7 w-7 text-ink-muted' aria-hidden='true' />
            <h1 className='text-xl font-semibold text-ink'>{assistantName}</h1>
            <p className='text-sm text-ink-muted'>
              {t('setupAssistant.request')}
            </p>
          </div>
        )}
      </div>
      <div className='mx-auto w-full max-w-3xl shrink-0 px-4 pb-4 sm:px-6 md:px-8 wide:max-w-none wide:md:px-12'>
        <form
          className={composerSurfaceClass}
          data-composer-box=''
          onSubmit={event => {
            event.preventDefault();
            void submit(Math.round(performance.timeOrigin + event.timeStamp));
          }}
        >
          <CodeAwareTextarea
            ref={textareaRef}
            id='setup-assistant-request'
            autoComplete='off'
            aria-label={t('chat.input.placeholder')}
            value={text}
            onChange={event => setText(event.target.value)}
            onKeyDown={event => {
              if (
                event.key !== 'Enter' ||
                event.shiftKey ||
                event.nativeEvent.isComposing
              )
                return;
              event.preventDefault();
              event.currentTarget.form?.requestSubmit();
            }}
            placeholder={t('chat.input.placeholder')}
            rows={1}
            className={composerTextareaClass}
            maxLength={2000}
          />
          <div className='ms-auto flex w-56 max-w-full min-w-0 items-center justify-end gap-1.5'>
            <ModelSelector
              models={choices}
              selectedModel={selected ? chatModelOptionKey(selected) : ''}
              onModelChange={event => setModelKey(event.target.value)}
              getModelValue={chatModelOptionKey}
              onModelsRefresh={() => void loadModels({ quiet: true })}
              ariaLabel={t('setupAssistant.model')}
              className='min-w-0 flex-1'
              compact
              disabled={busy}
            />
            {busy && !proposal ? (
              <Button
                type='button'
                variant='ghost'
                size='sm'
                className={composerStopButtonClass}
                aria-label={t('chat.input.stopGeneration')}
                onClick={() => {
                  generation.current?.abort();
                  generation.current = null;
                  setBusy(false);
                }}
              >
                <Square className='h-4 w-4' aria-hidden='true' />
              </Button>
            ) : (
              <Button
                type='submit'
                size='sm'
                className={composerSendButtonClass}
                aria-label={t('setupAssistant.plan')}
                disabled={!text.trim() || busy || !selected}
              >
                <ArrowUp className='h-4 w-4' aria-hidden='true' />
              </Button>
            )}
          </div>
        </form>
        <p className='mt-1.5 min-h-4 text-center text-[10px] leading-relaxed text-ink-subtle'>
          {t('chat.footer.disclaimer')}
        </p>
      </div>
    </section>
  );
}

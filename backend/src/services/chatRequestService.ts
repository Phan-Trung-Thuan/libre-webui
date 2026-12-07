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
  toOllamaMessages,
  DEFAULT_CHAT_SYSTEM_PROMPT,
  withSystemPrompt,
  type ChatContextMessage,
} from '../utils/chatContext.js';
import {
  preparePluginChatContext,
  type PluginVariables,
} from '../utils/pluginChatContext.js';
import type { GenerationTarget } from './chatGenerationService.js';
import { parseOptionalDecisionQuestions } from '../utils/decisionProtocol.js';
import type {
  ChatMessage,
  ChatProviderSelection,
  ChatSession,
  GenerationOptions,
  OllamaChatMessage,
  Persona,
  UserPreferences,
} from '../types/index.js';
import { createLogger } from '../utils/logger.js';
import {
  ChatProviderSelectionError,
  normalizeChatProviderSelection,
} from '../utils/chatProviderSelection.js';

import {
  AUTO_CHAT_MODEL,
  type AutoChatRequirements,
} from './autoRoutingService.js';

const logger = createLogger('services:chat-request-service');

export interface ChatGenerationTargetService {
  prepareGenerationTarget(
    sessionModel: string,
    userId: string,
    options?: GenerationOptions,
    providerSelection?: ChatProviderSelection,
    signal?: AbortSignal,
    targetOptions?: {
      allowDecisionModels?: boolean;
      autoRequirements?: AutoChatRequirements;
    }
  ): Promise<GenerationTarget>;
}

export interface ChatPersonaLookupService {
  getPersonaById(id: string, userId?: string): Promise<Persona | null>;
}

export interface ChatPreferencesLookupService {
  getPreferences(
    userId?: string
  ): Promise<
    Pick<
      UserPreferences,
      'visionModel' | 'visionProviderType' | 'visionProviderId'
    >
  >;
}

export interface ChatRequestServiceDependencies {
  chatGenerationService: ChatGenerationTargetService;
  personaService?: ChatPersonaLookupService;
  preferencesService?: ChatPreferencesLookupService;
  /**
   * Whether the chat's own model is a decision model, which reads its own
   * images and so never hands them to the configured vision model.
   */
  isDecisionModel?: (
    model: string,
    selection: ChatProviderSelection | undefined,
    userId: string,
    signal?: AbortSignal
  ) => Promise<boolean>;
}

export interface PrepareGenerationMessagesOptions {
  isPrivate?: boolean;
  persistedMessages: readonly ChatMessage[];
  messageHistory?: readonly ChatContextMessage[];
  regenerate?: boolean;
  content: string;
  images?: string[];
  hasRelevantContext?: boolean;
  enhancedContent?: string;
  personaSystemPrompt?: string;
  pluginVariables?: PluginVariables;
  now?: () => number;
}

export interface PreparedGenerationMessages {
  enhancedContent: string;
  hasRelevantContext: boolean;
  contextMessages: ChatContextMessage[];
  ollamaMessages: OllamaChatMessage[];
  pluginMessages: ChatMessage[];
  shouldStreamPlugin: boolean;
}

export interface PrepareChatGenerationRequestOptions extends Omit<
  PrepareGenerationMessagesOptions,
  'pluginVariables' | 'personaSystemPrompt'
> {
  session: Pick<
    ChatSession,
    'model' | 'personaId' | 'providerType' | 'providerId'
  > &
    Partial<Pick<ChatSession, 'settings'>>;
  userId: string;
  options?: GenerationOptions;
  providerType?: ChatProviderSelection['providerType'];
  providerId?: ChatProviderSelection['providerId'];
  personaSystemPrompt?: string;
  includePersonaPrompt?: boolean;
  requiresTools?: boolean;
  signal?: AbortSignal;
}

export interface PreparedChatGenerationRequest
  extends PreparedGenerationMessages, GenerationTarget {
  target: GenerationTarget;
}

function messagesContainImages(
  messages: readonly { images?: readonly string[] | null }[]
): boolean {
  return messages.some(message => (message.images?.length ?? 0) > 0);
}

export function generationContextContainsImages({
  images,
  persistedMessages,
  messageHistory = [],
}: Pick<
  PrepareGenerationMessagesOptions,
  'images' | 'persistedMessages' | 'messageHistory'
>): boolean {
  return (
    (images?.length ?? 0) > 0 ||
    messagesContainImages(persistedMessages) ||
    messagesContainImages(messageHistory)
  );
}

export function buildDocumentEnhancedContent(
  content: string,
  relevantContext: readonly string[]
): string {
  if (relevantContext.length === 0) {
    return content;
  }

  const contextString = relevantContext.join('\n\n---\n\n');
  return `Context from uploaded documents:\n\n${contextString}\n\n---\n\nUser question: ${content}`;
}

export function prepareGenerationMessages({
  isPrivate = false,
  persistedMessages,
  messageHistory = [],
  regenerate = false,
  content,
  images,
  hasRelevantContext,
  enhancedContent,
  personaSystemPrompt,
  pluginVariables = {},
  now = Date.now,
}: PrepareGenerationMessagesOptions): PreparedGenerationMessages {
  const refreshDefaultPrompt = <T extends ChatContextMessage>(message: T): T =>
    message.role === 'system' &&
    message.content === 'You are a helpful assistant.'
      ? { ...message, content: DEFAULT_CHAT_SYSTEM_PROMPT }
      : message;
  persistedMessages = persistedMessages.map(refreshDefaultPrompt);
  messageHistory = messageHistory.map(refreshDefaultPrompt);
  const contextMessages: ChatContextMessage[] = isPrivate
    ? regenerate
      ? [...messageHistory]
      : [
          ...messageHistory,
          {
            role: 'user',
            content,
            images,
          },
        ]
    : [...persistedMessages];

  const finalEnhancedContent = enhancedContent ?? content;
  const usesRelevantContext =
    hasRelevantContext ?? finalEnhancedContent !== content;

  const ollamaMessages = withSystemPrompt(
    toOllamaMessages(contextMessages, {
      latestUserContent: usesRelevantContext ? finalEnhancedContent : undefined,
    }),
    personaSystemPrompt
  );

  const { messages: pluginMessages, shouldStream } = preparePluginChatContext({
    isPrivate,
    persistedMessages,
    messageHistory,
    regenerate,
    content,
    images,
    hasRelevantContext: usesRelevantContext,
    enhancedContent: finalEnhancedContent,
    pluginVariables,
    now,
  });

  return {
    enhancedContent: finalEnhancedContent,
    hasRelevantContext: usesRelevantContext,
    contextMessages,
    ollamaMessages,
    pluginMessages,
    shouldStreamPlugin: shouldStream,
  };
}

export class ChatRequestService {
  private readonly chatGenerationService: ChatGenerationTargetService;
  private readonly personaService?: ChatPersonaLookupService;
  private readonly preferencesService?: ChatPreferencesLookupService;
  private readonly isDecisionModel?: ChatRequestServiceDependencies['isDecisionModel'];

  constructor({
    chatGenerationService,
    personaService,
    preferencesService,
    isDecisionModel,
  }: ChatRequestServiceDependencies) {
    this.chatGenerationService = chatGenerationService;
    this.personaService = personaService;
    this.preferencesService = preferencesService;
    this.isDecisionModel = isDecisionModel;
  }

  async resolvePersonaSystemPrompt(
    session: Pick<ChatSession, 'personaId'>,
    userId: string
  ): Promise<string | undefined> {
    if (!session.personaId || !this.personaService) {
      return undefined;
    }

    try {
      const persona = await this.personaService.getPersonaById(
        session.personaId,
        userId
      );
      const parts: string[] = [];
      // An assistant profile can bind a library prompt; it leads the persona's
      // own system prompt. A missing or inaccessible binding degrades to the
      // persona prompt instead of failing the turn.
      const promptId = persona?.bindings?.prompt_id;
      if (promptId) {
        try {
          const { getPrompt, renderPrompt } =
            await import('./promptService.js');
          const boundPrompt = await getPrompt(promptId, { userId });
          if (boundPrompt) {
            let rendered = boundPrompt.content;
            try {
              rendered = renderPrompt(
                boundPrompt.content,
                boundPrompt.variables,
                {}
              );
            } catch {
              // Prompts with required variables serve their raw content here.
            }
            if (rendered.trim()) parts.push(rendered.trim());
          }
        } catch (error) {
          logger.error('Error loading bound profile prompt:', error);
        }
      }
      const own = persona?.parameters?.system_prompt?.trim();
      if (own) parts.push(own);
      return parts.length > 0 ? parts.join('\n\n') : undefined;
    } catch (error) {
      logger.error('Error loading persona system prompt:', error);
      return undefined;
    }
  }

  async prepareGenerationRequest({
    session,
    userId,
    options = {},
    providerType,
    providerId,
    personaSystemPrompt,
    includePersonaPrompt = true,
    requiresTools = false,
    signal,
    ...messageOptions
  }: PrepareChatGenerationRequestOptions): Promise<PreparedChatGenerationRequest> {
    const sessionProviderSelection = normalizeChatProviderSelection(session);
    const requestProviderSelection = messageOptions.isPrivate
      ? normalizeChatProviderSelection({ providerType, providerId })
      : undefined;
    const providerSelection = messageOptions.isPrivate
      ? (sessionProviderSelection ?? requestProviderSelection)
      : sessionProviderSelection;
    let generationModel = session.model;
    let generationProviderSelection = providerSelection;

    const vision = generationContextContainsImages(messageOptions);
    const sessionAuto = generationModel === AUTO_CHAT_MODEL;
    const savedAffinity = sessionAuto
      ? [...messageOptions.persistedMessages]
          .reverse()
          .find(message => message.role === 'assistant')?.providerMetadata
          ?.autoAffinity
      : undefined;
    if (this.preferencesService && vision && !sessionAuto) {
      const preferences = await this.preferencesService.getPreferences(userId);
      const visionModel = preferences.visionModel?.trim();

      // A decision model reads its own images (Clef, Elephant); the vision
      // model never takes its turn.
      const decisionChat =
        Boolean(visionModel) &&
        !session.model.startsWith('persona:') &&
        (await this.isDecisionModel?.(
          session.model,
          providerSelection,
          userId,
          signal
        )) === true;

      if (visionModel && !decisionChat) {
        const visionProviderSelection = normalizeChatProviderSelection({
          providerType: preferences.visionProviderType,
          providerId: preferences.visionProviderId,
        });

        if (!visionProviderSelection) {
          throw new ChatProviderSelectionError(
            'The configured vision model has no provider identity. Re-select it in Settings > Model > Vision Model.'
          );
        }

        generationModel = visionModel;
        generationProviderSelection = visionProviderSelection;
      }
    }

    let target = await this.chatGenerationService.prepareGenerationTarget(
      generationModel,
      userId,
      options,
      generationProviderSelection,
      signal,
      {
        allowDecisionModels: generationModel === session.model,
        ...(generationModel === AUTO_CHAT_MODEL && {
          autoRequirements: {
            query: messageOptions.content,
            vision,
            tools: requiresTools,
            ...(savedAffinity != null &&
              typeof savedAffinity === 'object' &&
              'model' in savedAffinity &&
              typeof savedAffinity.model === 'string' &&
              'providerId' in savedAffinity &&
              typeof savedAffinity.providerId === 'string' &&
              'accountId' in savedAffinity &&
              typeof savedAffinity.accountId === 'string' && {
                affinity: {
                  model: savedAffinity.model,
                  providerId: savedAffinity.providerId,
                  accountId: savedAffinity.accountId,
                },
              }),
            localOnly: Boolean(
              messageOptions.isPrivate || messageOptions.hasRelevantContext
            ),
            contextCharacters:
              (messageOptions.enhancedContent ?? messageOptions.content)
                .length +
              [
                ...messageOptions.persistedMessages,
                ...(messageOptions.messageHistory ?? []),
              ].reduce(
                (total, message) => total + (message.content?.length ?? 0),
                0
              ),
            technical:
              /```|\b(code|debug|proof|algorithm|sql)\b|lập trình|thuật toán/iu.test(
                messageOptions.content
              ),
          },
        }),
      }
    );
    if (target.decision) {
      target = {
        ...target,
        decision: {
          ...target.decision,
          questions: parseOptionalDecisionQuestions(
            session.settings?.decisionQuestions
          ),
        },
      };
    }

    const resolvedPersonaSystemPrompt =
      personaSystemPrompt ??
      (includePersonaPrompt
        ? await this.resolvePersonaSystemPrompt(session, userId)
        : undefined);

    const preparedMessages = prepareGenerationMessages({
      ...messageOptions,
      personaSystemPrompt: resolvedPersonaSystemPrompt,
      pluginVariables:
        target.activePlugin?.id === 'codex-oauth'
          ? { ...target.pluginVariables, stream: true }
          : target.pluginVariables,
    });

    return {
      target,
      ...target,
      ...preparedMessages,
    };
  }
}

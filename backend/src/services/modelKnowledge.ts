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

import { getSystemSetting, setSystemSetting } from './systemSettingsService.js';

export interface ModelKnowledgeProfile {
  strengths: string[];
  weaknesses: string[];
  sources: string[];
  evaluator?: string;
  checkedAt?: number;
  fingerprint?: string;
  visibilityReview?: { inventory: string; checkedAt: number };
}

const gpt6 = 'https://openai.com/index/gpt-6-astra/';
const gpt56 = 'https://openai.com/index/gpt-5-6/';
const gpt62 = 'https://openai.com/index/introducing-gpt-6-2-astra-sol/';
const med =
  'https://cdn.openai.com/pdf/09c4ec60-a32e-4652-837b-1811368a3bb0/medchembench-paper.pdf';
export const bundledKnowledge: Readonly<Record<string, ModelKnowledgeProfile>> =
  Object.fromEntries(
    Object.entries({
      'gpt-5.3-codex-spark': [
        ['interactive coding', 'code editing', 'lập trình', 'sửa mã'],
        ['complex reasoning', 'long horizon agent tasks'],
        ['https://openai.com/index/introducing-gpt-5-3-codex-spark/'],
      ],
      'gpt-5.5': [
        [
          'software engineering',
          'coding',
          'financial analysis',
          'phân tích tài chính',
          'lập trình',
        ],
        [],
        ['https://openai.com/index/introducing-gpt-5-5/'],
      ],
      'gpt-5.6-luna': [
        ['short requests', 'high volume chat', 'phản hồi nhanh'],
        ['long context retrieval', 'abstract reasoning'],
        [gpt56],
      ],
      'gpt-5.6-sol': [
        [
          'coding',
          'long context retrieval',
          'tool use',
          'abstract reasoning',
          'lập trình',
        ],
        [],
        [gpt56],
      ],
      'gpt-5.6-terra': [
        ['vision reasoning', 'data analysis', 'phân tích dữ liệu'],
        ['abstract reasoning'],
        [gpt56],
      ],
      'gpt-6-astra': [
        [
          'complex reasoning',
          'research engineering',
          'coding',
          'lập trình',
          'nghiên cứu',
        ],
        [],
        [gpt6],
      ],
      'gpt-6-luna': [
        ['high volume chat', 'short requests', 'phản hồi nhanh'],
        ['medicinal chemistry reasoning'],
        [gpt6, med],
      ],
      'gpt-6-sol': [
        ['general reasoning', 'knowledge work'],
        ['medicinal chemistry reasoning'],
        [gpt6, med],
      ],
      'gpt-6.1-sol': [
        ['research engineering', 'medicinal chemistry reasoning'],
        [],
        ['https://deploymentsafety.openai.com/gpt-6-1-sol', med],
      ],
      'gpt-6.1-terra': [
        [
          'computer use',
          'data analysis',
          'medicinal chemistry reasoning',
          'phân tích dữ liệu',
        ],
        [],
        ['https://openai.com/index/introducing-gpt-6-1-terra/', med],
      ],
      'gpt-6.2-astra': [
        [
          'complex reasoning',
          'coding',
          'scientific research',
          'spreadsheets',
          'lập trình',
          'bảng tính',
        ],
        [],
        [gpt62],
      ],
      'gpt-6.2-sol': [
        [
          'coding',
          'data analysis',
          'everyday work',
          'lập trình',
          'phân tích dữ liệu',
        ],
        [],
        [gpt62],
      ],
    }).map(([id, [strengths, weaknesses, sources]]) => [
      `codex-oauth/${id}`,
      { strengths, weaknesses, sources },
    ])
  );

const catalogSetting = (userId: string) => `model_knowledge_catalog:${userId}`;

export async function readResearchedKnowledge(
  userId: string
): Promise<Record<string, ModelKnowledgeProfile>> {
  const raw = await getSystemSetting(catalogSetting(userId));
  return raw ? JSON.parse(raw) : {};
}

export async function writeResearchedKnowledge(
  userId: string,
  profiles: Record<string, ModelKnowledgeProfile>
) {
  await setSystemSetting(catalogSetting(userId), JSON.stringify(profiles));
}

export function normalizeKnowledgeText(text: string): string {
  return text
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/\u0111/g, 'd');
}

function vector(text: string): Set<string> {
  const words = normalizeKnowledgeText(text).match(/[\p{L}\p{N}]+/gu) ?? [];
  return new Set([
    ...words.filter(word => word.length > 2),
    ...words.slice(1).map((word, index) => `${words[index]} ${word}`),
  ]);
}

export function knowledgeScorer(query: string) {
  const input = vector(query.slice(0, 8000));
  const match = (terms: readonly string[]) =>
    terms.reduce((best, term) => {
      const target = vector(term);
      if (!target.size || !input.size) return best;
      const overlap = Array.from(target).filter(token =>
        input.has(token)
      ).length;
      if (target.size > 1 && overlap < 2) return best;
      return Math.max(best, overlap / Math.sqrt(input.size * target.size));
    }, 0);
  return (
    profile: Pick<ModelKnowledgeProfile, 'strengths' | 'weaknesses'> | undefined
  ) =>
    profile
      ? Math.round(
          45 * match(profile.strengths) - 20 * match(profile.weaknesses)
        )
      : 0;
}

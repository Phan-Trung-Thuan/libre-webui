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

import type { TFunction } from 'i18next';
import { toast } from 'react-hot-toast';
import { useChatStore } from '@/store/chatStore';
import { documentsApi } from '@/utils/api';
import { SUPPORTED_UPLOAD_EXTENSIONS } from '@/utils/documentUploadTypes';
import { createLogger } from '@/utils/logger';

const logger = createLogger('utils:chat-document-drop');
const SUPPORTED_EXT_SET = new Set(SUPPORTED_UPLOAD_EXTENSIONS);

export function isSupportedChatDropFile(file: File): boolean {
  const name = file.name.toLowerCase();
  if (name === 'dockerfile') return true;
  const dotIdx = name.lastIndexOf('.');
  if (dotIdx < 0) return false;
  const ext = name.slice(dotIdx + 1);
  return SUPPORTED_EXT_SET.has(ext);
}

export async function uploadChatDroppedFiles(
  files: FileList | File[],
  sessionId: string | undefined,
  t: TFunction
): Promise<void> {
  const candidates = Array.from(files);
  if (candidates.length === 0) return;

  const supported = candidates.filter(isSupportedChatDropFile);
  if (supported.length === 0) {
    toast.error(t('chat.input.menu.unsupportedFileType'));
    return;
  }

  let attachedCount = 0;
  for (const file of supported) {
    try {
      const res = await documentsApi.uploadDocument(file, sessionId);
      if (res.success) {
        attachedCount += 1;
        if (res.data) {
          useChatStore
            .getState()
            .addDraftDocument(sessionId || '__welcome__', res.data);
        }
      } else {
        toast.error(res.error || t('chat.input.menu.attachFailed'));
      }
    } catch (err) {
      logger.error('Dropped file upload failed:', err);
      toast.error(t('chat.input.menu.attachFailed'));
    }
  }

  if (attachedCount > 0) {
    toast.success(
      attachedCount === 1
        ? t('chat.input.menu.documentAttached')
        : t('chat.input.menu.documentsAttachedCount', { count: attachedCount })
    );
    window.dispatchEvent(new Event('libre:documents-updated'));
  }
}

import type { Ref } from 'vue'
import { attachmentFlagsFromMeta, editMessage, encodeAttachmentToken, getAttachment, markMessageRead, parseMessageContent, sendMessage, setAttachmentMeta, toggleMessageReaction } from 'combox-api'
import { mediaPipelineClient } from '../../lib/mediaPipeline/client'
import { resolvePendingUpload } from './photoSend/photoSendUtils'
import { hydrateAttachmentURLs } from './chatWorkspace.attachments'
import { MSG_CACHE_PREFIX, PENDING_CHAT_PREFIX, STATUS_CACHE_PREFIX, STATUS_GLOBAL_CACHE_KEY } from './chatWorkspace.constants'
import { readJSON, writeJSON } from './chatWorkspace.storage'
import { enqueueOutbox, isOfflineError } from '../../lib/offline/outbox'
import { resolveReactionEmoji } from './reactionEmoji'
import type { MessageStatus } from './chatWorkspace.types'
import type { WorkspaceActionsInput } from './chatWorkspace.actions.shared'

type ReactionLike = { emoji?: unknown; count?: unknown; user_ids?: unknown }

/**
 * Canonical reaction comparison (order-insensitive). A reaction toggle
 * produces TWO patches for the same final state — the REST response and the
 * realtime `message.reaction` echo — and without this guard the second patch
 * rebuilds `rawMessages` (new array + new item object), which recomputes every
 * ViewMessage and re-renders the whole media subtree: image remount, `src`
 * reset, skeleton flash, scroll jump, and a lost lazy-observer (hang).
 */
function normalizeReactionsForCompare(
  list: ReactionLike[] | undefined,
): Array<{ emoji: string; count: number; user_ids: string[] }> {
  const out = (Array.isArray(list) ? list : [])
    .map((item) => {
      const emoji = String(item?.emoji || '').trim()
      if (!emoji) return null
      const idsRaw = Array.isArray(item?.user_ids) ? (item.user_ids as unknown[]) : []
      const user_ids = idsRaw
        .map((id) => String(id || '').trim())
        .filter(Boolean)
        .sort()
      const countRaw = Number(item?.count)
      const count = Number.isFinite(countRaw) && countRaw > 0 ? Math.floor(countRaw) : user_ids.length
      return { emoji, count, user_ids }
    })
    .filter((item): item is { emoji: string; count: number; user_ids: string[] } => item !== null)
  out.sort((a, b) => (a.emoji < b.emoji ? -1 : a.emoji > b.emoji ? 1 : 0))
  return out
}

function sameReactions(a: ReactionLike[] | undefined, b: ReactionLike[] | undefined): boolean {
  const left = normalizeReactionsForCompare(a)
  const right = normalizeReactionsForCompare(b)
  if (left.length !== right.length) return false
  for (let i = 0; i < left.length; i += 1) {
    const x = left[i]
    const y = right[i]
    if (x.emoji !== y.emoji || x.count !== y.count || x.user_ids.length !== y.user_ids.length) return false
    for (let j = 0; j < x.user_ids.length; j += 1) {
      if (x.user_ids[j] !== y.user_ids[j]) return false
    }
  }
  return true
}

export function createMessageActions(input: WorkspaceActionsInput) {
  // Foreign reaction echo (see useChatRealtime broadcast): patch reactions
  // in place instead of reloading the whole feed. A full reloadMessages here
  // replaces every MessageItem, re-runs hydration and remounts media
  // observers — that is what made a photo vanish right after reacting.
  // Own reactions are already applied from the toggle response below; this
  // only handles echoes for any sender without touching attachments/URLs.
  try {
    const holder = window as unknown as { __comboxReactionListener?: boolean }
    if (!holder.__comboxReactionListener) {
      holder.__comboxReactionListener = true
      window.addEventListener('combox:message-reaction', (event) => {
        try {
          const detail = (event as CustomEvent<{
            chatID?: unknown
            messageID?: unknown
            reactions?: Array<{ emoji?: unknown; count?: unknown; user_ids?: unknown }>
          }>).detail
          const chatID = String(detail?.chatID || '').trim()
          const messageID = String(detail?.messageID || '').trim()
          if (!chatID || !messageID) return
          if ((input.activeMessagesChatID.value || '').trim() !== chatID) return
          const next = (Array.isArray(detail?.reactions) ? detail.reactions : [])
            .map((item) => {
              const emoji = String(item?.emoji || '').trim()
              if (!emoji) return null
              const userIdsRaw = Array.isArray(item?.user_ids) ? (item.user_ids as unknown[]) : []
              const user_ids = userIdsRaw.map((id) => String(id || '').trim()).filter(Boolean)
              const countRaw = Number(item?.count)
              const count = Number.isFinite(countRaw) && countRaw > 0 ? Math.floor(countRaw) : user_ids.length
              return { emoji, count, user_ids }
            })
            .filter(Boolean) as Array<{ emoji: string; count: number; user_ids: string[] }>
          const current = input.rawMessages.value.find((item) => (item.id || '').trim() === messageID)
          if (current && sameReactions(current.reactions, next)) return
          let changed = false
          input.rawMessages.value = input.rawMessages.value.map((item) => {
            if ((item.id || '').trim() !== messageID) return item
            changed = true
            return { ...item, reactions: next }
          })
          if (changed && input.activeMessagesChatID.value) {
            writeJSON(`${MSG_CACHE_PREFIX}${input.activeMessagesChatID.value}`, input.rawMessages.value)
          }
        } catch {
          // reaction patch is best-effort; the next full load will converge
        }
      })
    }
  } catch {
    // event bus unavailable (SSR/tests) — reactions still work via toggle response
  }

  async function sendDraft(draft: string) {
    let chatID = input.activeMessagesChatID.value
    const text = draft.trim()
    if (!chatID) return false

    input.sending.value = true
    input.errorText.value = ''
    try {
      // A conversation opened from search stays pending until the first
      // message: create the real chat now and send to it.
      if (chatID.startsWith(PENDING_CHAT_PREFIX)) {
        const resolved = await input.resolvePendingDirectChat(chatID)
        if (!resolved) throw new Error(input.t('chat.start_chat_failed'))
        chatID = resolved
      }
      const existingAttachmentIDs = input.editingMessage.value
        ? parseMessageContent(input.editingMessage.value.raw.content || '').attachments.map((item) => item.id).filter(Boolean)
        : []
      if (!text && input.pendingFiles.value.length === 0 && existingAttachmentIDs.length === 0) return false

      const replyToMessageID = (input.replyToMessage.value?.raw.id || '').trim()

      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        if (text && input.pendingFiles.value.length === 0 && existingAttachmentIDs.length === 0 && !input.editingMessage.value) {
          enqueueOutbox({ type: 'sendMessage', chatID, content: text, attachmentIDs: [], replyToMessageID })
          input.pendingFiles.value = []
          input.replyToMessage.value = null
          input.unreadByChatId.value = { ...input.unreadByChatId.value, [chatID]: 0 }
          return true
        }
      }

      const uploaded = await Promise.all(
        input.pendingFiles.value.map(async (pending) => {
          const prepared = await resolvePendingUpload(pending)
          const up = await mediaPipelineClient.uploadFile({
            file: prepared.file,
            kind: prepared.kind,
            isClientCompressed: prepared.isClientCompressed,
            onProgress: (percent) => {
              input.pendingFiles.value = input.pendingFiles.value.map((item) => (item.id === pending.id ? { ...item, progress: percent } : item))
            },
          })
          if (pending.meta) {
            try {
              await setAttachmentMeta(up.attachment.id, pending.meta)
            } catch {
              // metadata is optional: playback still works without waveform/duration
            }
          }
          return {
            id: up.attachment.id,
            token: encodeAttachmentToken({
              id: up.attachment.id,
              filename: up.attachment.filename,
              mimeType: up.attachment.mime_type,
              kind: up.attachment.kind,
              flags: attachmentFlagsFromMeta(pending.meta),
            }),
            details: up,
            meta: pending.meta,
          }
        }),
      )

      // The upload already returned everything the bubble needs. Seed the
      // attachment map with it so a just-sent file shows mime/size/preview
      // immediately and stays complete even if the follow-up lookup fails.
      if (uploaded.length > 0) {
        const seeded: Record<string, (typeof input.urlsByAttachment.value)[string]> = {}
        for (const item of uploaded) {
          const attachment = item.details.attachment
          const meta = item.meta
          seeded[item.id] = {
            url: item.details.url,
            previewUrl: item.details.previewUrl || '',
            width: attachment.width || 0,
            height: attachment.height || 0,
            durationMs:
              attachment.duration_ms || Number(meta?.duration_ms) || Number(attachment.user_meta?.duration_ms) || 0,
            sizeBytes: attachment.size_bytes || 0,
            mimeType: attachment.mime_type || '',
            filename: attachment.filename || '',
            userMeta: { ...(attachment.user_meta || {}), ...(meta || {}) },
            fetchedAt: Date.now(),
            failedAt: 0,
          }
        }
        input.urlsByAttachment.value = { ...input.urlsByAttachment.value, ...seeded }
      }

      const attachmentTokens = uploaded.length > 0
        ? uploaded.map((item) => item.token)
        : input.editingMessage.value
          ? parseMessageContent(input.editingMessage.value.raw.content || '').attachments.map((item) =>
              encodeAttachmentToken({
                id: item.id,
                filename: item.filename,
                mimeType: item.mimeType,
                kind: item.kind,
                flags: item.flags,
              }),
            )
          : []
      const attachmentIDs = uploaded.length > 0 ? uploaded.map((item) => item.id) : existingAttachmentIDs
      const content = [text, attachmentTokens.join(' ')].filter(Boolean).join('\n')
      if (input.editingMessage.value) {
        let updated
        try {
          updated = await editMessage(chatID, input.editingMessage.value.raw.id, content, attachmentIDs)
        } catch (error) {
          if (isOfflineError(error) && content) {
            enqueueOutbox({ type: 'editMessage', chatID, messageID: input.editingMessage.value.raw.id, content, attachmentIDs })
            input.pendingFiles.value = []
            input.replyToMessage.value = null
            input.editingMessage.value = null
            return true
          }
          throw error
        }
        input.rawMessages.value = input.rawMessages.value.map((item) => (item.id === updated.id ? { ...item, ...updated } : item))
        await hydrateAttachmentURLs([updated], input.urlsByAttachment, input.attachmentRequests, parseMessageContent, getAttachment)
        writeJSON(`${MSG_CACHE_PREFIX}${chatID}`, input.rawMessages.value)
        input.updateGroupChannelPreview(chatID, updated.content || content, updated.created_at)
        input.pendingFiles.value = []
        input.replyToMessage.value = null
        input.editingMessage.value = null
        void input.loadChats()
        const groupID = input.findGroupIDByChannelID(chatID)
        if (groupID) void input.loadGroupChannels(groupID)
        return true
      }

      let created
      try {
        created = await sendMessage(chatID, content, attachmentIDs, replyToMessageID)
      } catch (error) {
        if (isOfflineError(error) && content && attachmentIDs.length === 0) {
          enqueueOutbox({ type: 'sendMessage', chatID, content, attachmentIDs: [], replyToMessageID })
          input.pendingFiles.value = []
          input.replyToMessage.value = null
          input.unreadByChatId.value = { ...input.unreadByChatId.value, [chatID]: 0 }
          return true
        }
        throw error
      }
      input.rawMessages.value = [...input.rawMessages.value, created]
      await hydrateAttachmentURLs([created], input.urlsByAttachment, input.attachmentRequests, parseMessageContent, getAttachment)
      writeJSON(`${MSG_CACHE_PREFIX}${chatID}`, input.rawMessages.value)
      input.updateGroupChannelPreview(chatID, created.content || content, created.created_at)

      input.pendingFiles.value = []
      input.replyToMessage.value = null
      input.unreadByChatId.value = { ...input.unreadByChatId.value, [chatID]: 0 }
      const groupID = input.findGroupIDByChannelID(chatID)
      if (groupID) void input.loadGroupChannels(groupID)

      window.setTimeout(() => {
        void input.loadMessages(chatID)
      }, 160)

      return true
    } catch (error) {
      input.errorText.value = error instanceof Error ? error.message : input.t('chat.send_failed_runtime')
      return false
    } finally {
      input.sending.value = false
    }
  }

  async function reactToMessage(messageID: string, emoji: string) {
    const target = input.rawMessages.value.find((item) => item.id === messageID)
    const resolved = resolveReactionEmoji(target?.reactions, emoji, input.currentUser?.id || '')
    try {
      const result = await toggleMessageReaction(messageID, resolved)
      const next = result.reactions || []
      // The realtime echo may have already applied this exact state (or the
      // server no-op'd): rebuilding rawMessages here would re-render every
      // media bubble for nothing — skip the no-op patch entirely.
      const fresh = input.rawMessages.value.find((item) => item.id === messageID)
      if (fresh && sameReactions(fresh.reactions, next)) return
      input.rawMessages.value = input.rawMessages.value.map((item) => (item.id === messageID ? { ...item, reactions: next } : item))
      if (input.activeMessagesChatID.value) writeJSON(`${MSG_CACHE_PREFIX}${input.activeMessagesChatID.value}`, input.rawMessages.value)
    } catch (error) {
      if (isOfflineError(error)) {
        enqueueOutbox({ type: 'toggleReaction', messageID, emoji: resolved })
        return
      }
      input.errorText.value = error instanceof Error ? error.message : input.t('chat.reaction_failed')
    }
  }

  async function markMessagesRead(chatID: string, messageIDs: string[], readReportedMessageIDs: Ref<Set<string>>) {
    const cleanChatID = chatID.trim()
    const pending = messageIDs.filter((id) => id && !readReportedMessageIDs.value.has(id))
    if (!cleanChatID || pending.length === 0) return

    for (const messageID of pending) readReportedMessageIDs.value.add(messageID)
    let results: PromiseSettledResult<unknown>[]
    try {
      results = await Promise.allSettled(pending.map((messageID) => markMessageRead(cleanChatID, messageID)))
    } catch (error) {
      if (isOfflineError(error)) {
        for (const messageID of pending) enqueueOutbox({ type: 'markRead', chatID: cleanChatID, messageID })
        const next = { ...input.messageStatusesByMessage.value }
        for (const messageID of pending) {
          next[messageID] = {
            message_id: messageID,
            chat_id: cleanChatID,
            user_id: input.currentUser?.id || '',
            status: 'read',
            updated_at: new Date().toISOString(),
          }
        }
        input.messageStatusesByMessage.value = next
        writeJSON(`${STATUS_CACHE_PREFIX}${cleanChatID}`, next)
        writeJSON(STATUS_GLOBAL_CACHE_KEY, { ...readJSON<Record<string, MessageStatus>>(STATUS_GLOBAL_CACHE_KEY, {}), ...next })
        input.unreadByChatId.value = { ...input.unreadByChatId.value, [cleanChatID]: 0 }
        return
      }
      throw error
    }
    const successful = results
      .map((result, index) => ({ result, messageID: pending[index] }))
      .filter((item) => item.result.status === 'fulfilled')

    if (successful.length > 0) {
      const next = { ...input.messageStatusesByMessage.value }
      for (const item of successful) {
        const resultRaw = (item.result as PromiseFulfilledResult<unknown>).value
        const result = (resultRaw && typeof resultRaw === 'object' ? resultRaw : {}) as Partial<MessageStatus>
        const mID = result?.message_id || item.messageID
        next[mID] = {
          message_id: mID,
          chat_id: result?.chat_id || cleanChatID,
          user_id: result?.user_id || input.currentUser?.id || '',
          status: result?.status || 'read',
          updated_at: result?.updated_at || new Date().toISOString(),
        }
      }
      input.messageStatusesByMessage.value = next
      writeJSON(`${STATUS_CACHE_PREFIX}${cleanChatID}`, next)
      writeJSON(STATUS_GLOBAL_CACHE_KEY, { ...readJSON<Record<string, MessageStatus>>(STATUS_GLOBAL_CACHE_KEY, {}), ...next })
      input.unreadByChatId.value = { ...input.unreadByChatId.value, [cleanChatID]: 0 }
    }

    for (let i = 0; i < results.length; i += 1) {
      if (results[i].status === 'rejected') {
        readReportedMessageIDs.value.delete(pending[i])
      }
    }
  }

  return {
    sendDraft,
    reactToMessage,
    markMessagesRead,
  }
}

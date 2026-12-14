<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from '../../../i18n/i18n'
import PhotoEditor from './PhotoEditor.vue'
import {
  loadImageDimensions,
  SEND_AS_DOCUMENT_STORAGE_KEY,
  type ImageSize,
  type PhotoSendCommit,
  type PhotoSendItem,
} from './photoSendUtils'

const props = defineProps<{
  open: boolean
  items: PhotoSendItem[]
  draft: string
}>()

const emit = defineEmits<{
  'update:draft': [value: string]
  add: []
  cancel: []
  send: [items: PhotoSendCommit[]]
}>()

const { t } = useI18n()

type Entry = { id: string; original: File; current: File; url: string }

const EMOJIS = ['😀', '😂', '🥰', '😍', '🤔', '😎', '👍', '🙏', '🔥', '❤️', '✨', '🎉', '😅', '😭', '🙌', '🍻']

const entries = ref<Entry[]>([])
const activeIndex = ref(0)
const asDocument = ref(false)
const remember = ref(false)
const menuOpen = ref(false)
const emojiOpen = ref(false)
const editingId = ref('')
const dims = ref<Record<string, ImageSize>>({})
const sent = ref(false)

const menuWrapRef = ref<HTMLElement | null>(null)
const emojiWrapRef = ref<HTMLElement | null>(null)

const titleText = computed(() => t('chat.photo_send_title', undefined, 'Send an image'))
const addText = computed(() => t('chat.photo_add', undefined, 'Add'))
const cancelText = computed(() => t('chat.cancel', undefined, 'Cancel'))
const sendText = computed(() => t('chat.send', undefined, 'Send'))
const asDocumentText = computed(() => t('chat.photo_as_document', undefined, 'Send as a document'))
const rememberText = computed(() => t('chat.photo_remember_choice', undefined, 'Remember this choice'))
const captionText = computed(() => t('chat.photo_caption', undefined, 'Caption'))
const emojiText = computed(() => t('chat.emoji', undefined, 'Emoji'))
const editPhotoText = computed(() => t('chat.photo_edit', undefined, 'Edit'))
const menuText = computed(() => t('chat.photo_menu', undefined, 'Image options'))
const loadErrorText = computed(() => t('chat.photo_load_failed', undefined, 'Unable to load the image'))

const caption = computed({
  get: () => props.draft,
  set: (value: string) => emit('update:draft', value),
})

const activeEntry = computed(() => entries.value[activeIndex.value] ?? null)

const activeSize = computed(() => {
  const entry = activeEntry.value
  return entry ? dims.value[entry.id] ?? null : null
})

function readStoredChoice(): boolean {
  try {
    return localStorage.getItem(SEND_AS_DOCUMENT_STORAGE_KEY) === '1'
  } catch {
    return false
  }
}

function persistChoice() {
  try {
    if (asDocument.value && remember.value) localStorage.setItem(SEND_AS_DOCUMENT_STORAGE_KEY, '1')
    else localStorage.removeItem(SEND_AS_DOCUMENT_STORAGE_KEY)
  } catch {
    // storage unavailable
  }
}

function reconcile(items: PhotoSendItem[]) {
  const next: Entry[] = []
  for (const item of items) {
    const existing = entries.value.find((entry) => entry.id === item.id && entry.original === item.file)
    if (existing) {
      next.push(existing)
      continue
    }
    next.push({ id: item.id, original: item.file, current: item.file, url: URL.createObjectURL(item.file) })
  }
  const keptURLs = new Set(next.map((entry) => entry.url))
  for (const entry of entries.value) {
    if (!keptURLs.has(entry.url)) URL.revokeObjectURL(entry.url)
  }
  entries.value = next
  if (activeIndex.value >= next.length) activeIndex.value = Math.max(0, next.length - 1)
  void loadDims()
}

async function loadDims() {
  for (const entry of entries.value) {
    if (dims.value[entry.id]) continue
    const size = await loadImageDimensions(entry.current)
    if (size) dims.value = { ...dims.value, [entry.id]: size }
  }
}

function openEditor() {
  const entry = activeEntry.value
  if (!entry) return
  menuOpen.value = false
  editingId.value = entry.id
}

function onEditorDone(file: File) {
  const id = editingId.value
  editingId.value = ''
  const entry = entries.value.find((item) => item.id === id)
  if (!entry || entry.current === file) return
  URL.revokeObjectURL(entry.url)
  entry.current = file
  entry.url = URL.createObjectURL(file)
  const nextDims = { ...dims.value }
  delete nextDims[id]
  dims.value = nextDims
  void loadDims()
}

function handleSend() {
  if (sent.value || entries.value.length === 0) return
  sent.value = true
  persistChoice()
  emit(
    'send',
    entries.value.map((entry) => ({ id: entry.id, file: entry.current, asDocument: asDocument.value })),
  )
}

function insertEmoji(emoji: string) {
  emit('update:draft', `${props.draft}${emoji}`)
  emojiOpen.value = false
}

function onDocPointerDown(event: PointerEvent) {
  const target = event.target as Node | null
  if (!target) return
  if (menuOpen.value && menuWrapRef.value && !menuWrapRef.value.contains(target)) menuOpen.value = false
  if (emojiOpen.value && emojiWrapRef.value && !emojiWrapRef.value.contains(target)) emojiOpen.value = false
}

watch(
  () => props.open,
  (open) => {
    menuOpen.value = false
    emojiOpen.value = false
    if (open) {
      sent.value = false
      const stored = readStoredChoice()
      asDocument.value = stored
      remember.value = stored
    } else {
      editingId.value = ''
    }
  },
  { immediate: true },
)

watch(
  () => props.items,
  (items) => reconcile(items),
  { immediate: true },
)

watch(activeIndex, () => {
  editingId.value = ''
})

onMounted(() => document.addEventListener('pointerdown', onDocPointerDown))

onBeforeUnmount(() => {
  document.removeEventListener('pointerdown', onDocPointerDown)
  for (const entry of entries.value) URL.revokeObjectURL(entry.url)
  entries.value = []
})
</script>

<template>
  <v-dialog :model-value="open" max-width="760" scrim="black" persistent>
    <div class="psd" role="dialog" aria-modal="true" :aria-label="titleText">
      <div class="psdHead">
        <div class="psdTitle">{{ titleText }}</div>
        <div ref="menuWrapRef" class="psdMenuWrap">
          <button
            type="button"
            class="psdIconBtn"
            :aria-label="menuText"
            :aria-expanded="menuOpen"
            :title="menuText"
            @click.stop="menuOpen = !menuOpen"
          >
            <v-icon icon="mdi-dots-vertical" size="20" />
          </button>
          <div v-if="menuOpen" class="psdMenu">
            <button type="button" class="psdMenuItem" :disabled="!activeEntry" @click="openEditor">
              <v-icon icon="mdi-crop" size="16" />
              <span>{{ editPhotoText }}</span>
            </button>
            <button type="button" class="psdMenuItem" @click="asDocument = !asDocument">
              <v-icon icon="mdi-file-document-outline" size="16" />
              <span>{{ asDocumentText }}</span>
              <v-icon v-if="asDocument" icon="mdi-check" size="16" />
            </button>
          </div>
        </div>
      </div>

      <div class="psdBody">
        <button
          type="button"
          class="psdPreview"
          :aria-label="editPhotoText"
          :title="editPhotoText"
          @click="openEditor"
        >
          <img v-if="activeEntry" :src="activeEntry.url" :alt="activeEntry.current.name" />
          <span v-else class="psdPreviewEmpty">{{ loadErrorText }}</span>
        </button>

        <div v-if="entries.length > 1" class="psdStrip">
          <button
            v-for="(entry, index) in entries"
            :key="entry.id"
            type="button"
            class="psdThumb"
            :class="{ active: index === activeIndex }"
            :aria-label="entry.current.name"
            @click="activeIndex = index"
          >
            <img :src="entry.url" alt="" />
          </button>
        </div>

        <div v-if="asDocument && activeEntry" class="psdMeta">
          <img class="psdMetaThumb" :src="activeEntry.url" alt="" />
          <span class="psdMetaName" :title="activeEntry.current.name">{{ activeEntry.current.name }}</span>
          <span v-if="activeSize" class="psdMetaSize">{{ activeSize.width }}×{{ activeSize.height }}</span>
        </div>

        <label class="psdCheck">
          <input v-model="asDocument" type="checkbox" />
          <span>{{ asDocumentText }}</span>
        </label>
        <label v-if="asDocument" class="psdCheck">
          <input v-model="remember" type="checkbox" />
          <span>{{ rememberText }}</span>
        </label>

        <div class="psdCaption">
          <textarea
            v-model="caption"
            class="psdCaptionInput"
            rows="1"
            :placeholder="captionText"
            :aria-label="captionText"
            spellcheck="false"
          />
          <div ref="emojiWrapRef" class="psdEmojiWrap">
            <button
              type="button"
              class="psdIconBtn"
              :aria-label="emojiText"
              :aria-expanded="emojiOpen"
              :title="emojiText"
              @click.stop="emojiOpen = !emojiOpen"
            >
              <v-icon icon="mdi-emoticon-happy-outline" size="20" />
            </button>
            <div v-if="emojiOpen" class="psdEmoji">
              <button
                v-for="emoji in EMOJIS"
                :key="emoji"
                type="button"
                class="psdEmojiItem"
                :aria-label="emoji"
                @click="insertEmoji(emoji)"
              >
                {{ emoji }}
              </button>
            </div>
          </div>
        </div>
      </div>

      <div class="psdFoot">
        <button type="button" class="psdBtn" @click="emit('add')">{{ addText }}</button>
        <span class="psdSpacer" />
        <button type="button" class="psdBtn" @click="emit('cancel')">{{ cancelText }}</button>
        <button type="button" class="psdBtn primary" :disabled="entries.length === 0 || sent" @click="handleSend">
          {{ sendText }}
        </button>
      </div>
    </div>
  </v-dialog>

  <PhotoEditor
    v-if="editingId && activeEntry && activeEntry.id === editingId"
    :file="activeEntry.current"
    @done="onEditorDone"
    @cancel="editingId = ''"
  />
</template>

<style scoped>
.psd {
  display: flex;
  flex-direction: column;
  max-height: calc(100vh - 48px);
  background: #1c1c1f;
  color: #fff;
  border-radius: 12px;
  overflow: hidden;
  font-family: inherit;
}

.psdHead {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 12px 8px 12px 16px;
  background: #232327;
  border-bottom: 1px solid rgba(255, 255, 255, 0.06);
}

.psdTitle {
  font-size: 15px;
  font-weight: 800;
}

.psdMenuWrap {
  position: relative;
}

.psdMenu {
  position: absolute;
  top: calc(100% + 4px);
  right: 0;
  z-index: 5;
  min-width: 210px;
  padding: 6px;
  border-radius: 10px;
  background: #2a2a2f;
  border: 1px solid rgba(255, 255, 255, 0.08);
  box-shadow: 0 14px 34px rgba(0, 0, 0, 0.45);
  display: grid;
  gap: 2px;
}

.psdMenuItem {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 8px 10px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: #fff;
  font-size: 13.5px;
  text-align: left;
  cursor: pointer;
}

.psdMenuItem:hover:not(:disabled) {
  background: rgba(255, 255, 255, 0.08);
}

.psdMenuItem:disabled {
  opacity: 0.45;
  cursor: default;
}

.psdBody {
  display: grid;
  gap: 10px;
  padding: 14px 16px;
  overflow-y: auto;
}

.psdPreview {
  display: grid;
  place-items: center;
  min-height: 200px;
  max-height: 46vh;
  padding: 0;
  border: 0;
  border-radius: 8px;
  background: #101012;
  cursor: zoom-in;
  overflow: hidden;
}

.psdPreview img {
  max-width: 100%;
  max-height: 46vh;
  object-fit: contain;
  display: block;
}

.psdPreviewEmpty {
  padding: 24px;
  font-size: 13px;
  color: rgba(255, 255, 255, 0.6);
  cursor: default;
}

.psdStrip {
  display: flex;
  gap: 6px;
  overflow-x: auto;
  padding-bottom: 2px;
}

.psdThumb {
  flex: 0 0 auto;
  width: 56px;
  height: 56px;
  padding: 0;
  border: 2px solid transparent;
  border-radius: 6px;
  overflow: hidden;
  background: #101012;
  cursor: pointer;
  opacity: 0.65;
}

.psdThumb.active {
  border-color: var(--accent, #4a90d9);
  opacity: 1;
}

.psdThumb img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}

.psdMeta {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 10px;
  border-radius: 8px;
  background: rgba(255, 255, 255, 0.06);
}

.psdMetaThumb {
  width: 34px;
  height: 34px;
  border-radius: 4px;
  object-fit: cover;
  flex: 0 0 auto;
}

.psdMetaName {
  flex: 1 1 auto;
  min-width: 0;
  font-size: 13px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.psdMetaSize {
  flex: 0 0 auto;
  font-size: 12.5px;
  color: rgba(255, 255, 255, 0.65);
  font-variant-numeric: tabular-nums;
}

.psdCheck {
  display: flex;
  align-items: center;
  gap: 9px;
  font-size: 13.5px;
  cursor: pointer;
  user-select: none;
  -webkit-user-select: none;
}

.psdCheck input {
  width: 16px;
  height: 16px;
  accent-color: var(--accent, #4a90d9);
  cursor: pointer;
}

.psdCaption {
  position: relative;
  display: flex;
  align-items: flex-end;
  gap: 6px;
  border: 1px solid rgba(255, 255, 255, 0.12);
  border-radius: 10px;
  background: rgba(255, 255, 255, 0.05);
  padding: 6px 6px 6px 10px;
}

.psdCaption:focus-within {
  border-color: var(--accent, #4a90d9);
}

.psdCaptionInput {
  flex: 1 1 auto;
  min-width: 0;
  border: 0;
  outline: 0;
  resize: none;
  background: transparent;
  color: #fff;
  font-family: inherit;
  font-size: 14.5px;
  line-height: 1.35;
  padding: 4px 0;
}

.psdCaptionInput::placeholder {
  color: rgba(255, 255, 255, 0.45);
}

.psdEmojiWrap {
  position: relative;
  flex: 0 0 auto;
}

.psdEmoji {
  position: absolute;
  right: 0;
  bottom: calc(100% + 6px);
  z-index: 6;
  display: grid;
  grid-template-columns: repeat(8, 30px);
  gap: 2px;
  padding: 8px;
  border-radius: 10px;
  background: #2a2a2f;
  border: 1px solid rgba(255, 255, 255, 0.08);
  box-shadow: 0 14px 34px rgba(0, 0, 0, 0.45);
}

.psdEmojiItem {
  width: 30px;
  height: 30px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  font-size: 18px;
  line-height: 1;
  cursor: pointer;
}

.psdEmojiItem:hover {
  background: rgba(255, 255, 255, 0.1);
}

.psdFoot {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 12px;
  background: #232327;
  border-top: 1px solid rgba(255, 255, 255, 0.06);
}

.psdSpacer {
  flex: 1 1 auto;
}

.psdBtn {
  border: 0;
  background: transparent;
  color: var(--accent, #4a90d9);
  font-size: 14px;
  font-weight: 700;
  padding: 8px 14px;
  border-radius: 999px;
  cursor: pointer;
}

.psdBtn:disabled {
  opacity: 0.5;
  cursor: default;
}

.psdBtn.primary {
  background: var(--accent, #4a90d9);
  color: #fff;
}

.psdBtn.primary:hover:not(:disabled) {
  background: var(--accent-strong, #2563eb);
}

.psdIconBtn {
  width: 32px;
  height: 32px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: rgba(255, 255, 255, 0.85);
  display: grid;
  place-items: center;
  cursor: pointer;
}

.psdIconBtn:hover {
  background: rgba(255, 255, 255, 0.1);
}
</style>

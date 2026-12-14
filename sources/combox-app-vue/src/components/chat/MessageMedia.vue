<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from '../../i18n/i18n'
import AudioPlayer from './AudioPlayer.vue'
import type { ResolvedAttachment } from './chatTypes'
import { attachmentExtLabel, attachmentFileIcon, formatFileSize } from './chatUtils'
import RoundPlayer from './RoundPlayer.vue'
import VideoPlayer from './VideoPlayer.vue'
import { getSharedMediaLazyQueue } from './mediaLazyQueue'

const props = defineProps<{
  attachment: ResolvedAttachment
  mediaOverlayOpen: boolean
}>()

const emit = defineEmits<{
  openImage: [src: string]
  openVideo: [payload: { attachmentID: string; src: string; poster?: string; filename?: string }]
}>()

const { t } = useI18n()

const rootEl = ref<HTMLElement | null>(null)
const imageSrc = ref(props.attachment.previewUrl || props.attachment.url)
const fullLoaded = ref(!props.attachment.previewUrl)
let preloadImage: HTMLImageElement | null = null
const isNearViewport = ref(false)
const thumbLoaded = ref(false)
let cleanupVisibility: (() => void) | null = null
const mediaQueue = getSharedMediaLazyQueue()
let destroyed = false

const baseMime = computed(() => (props.attachment.mimeType || '').toLowerCase().split(';')[0].trim())
/** A round recorded with the camera plays as video, the audio-only fallback stays audio. */
const isRoundVideo = computed(
  () => Boolean(props.attachment.round) && (baseMime.value.startsWith('video/') || baseMime.value === 'application/ogg'),
)

const mediaTitle = computed(() => {
  if (props.attachment.round) return t('chat.video_message', undefined, 'Video message')
  if (props.attachment.voice) return t('chat.audio_message', undefined, 'Voice message')
  return props.attachment.filename || ''
})

const fileIcon = computed(() => attachmentFileIcon(props.attachment.filename || ''))
const fileExtLabel = computed(() => attachmentExtLabel(props.attachment.filename || ''))
const fileMetaLabel = computed(() => formatFileSize(props.attachment.sizeBytes || 0))

const isGif = computed(() => {
  const type = (props.attachment.mimeType || '').toLowerCase()
  const name = (props.attachment.filename || '').toLowerCase()
  const url = (props.attachment.url || '').toLowerCase()
  return type.includes('gif') || name.endsWith('.gif') || url.includes('.gif')
})

const pageVisible = ref(document.visibilityState === 'visible')

const shouldFreezeAnimatedMedia = computed(() => isGif.value && (props.mediaOverlayOpen || !pageVisible.value))
const isPreviewMode = computed(() => Boolean(props.attachment.previewUrl) && !fullLoaded.value)

const numericWidth = () => (props.attachment.width > 0 ? props.attachment.width : 0)
const numericHeight = () => (props.attachment.height > 0 ? props.attachment.height : 0)

const lockedDims = ref<{ width: number; height: number }>({ width: numericWidth() || 0, height: numericHeight() || 0 })

// The id identifies the message attachment; width/height arrive later via
// hydration (urlsByAttachment) for tokens minted before the server knew the
// mime. Watching only the id leaves lockedDims at 0x0 forever (giant
// letterboxing) and — worse — a file→image kind flip after hydration never
// (re-)observes the lazy queue (see observeImageIfNeeded below), so the image
// stays at isNearViewport=false (skeleton) forever: the "reaction kills media"
// shape (a WS reload + hydrate flips kind after mount).
const prevAttachmentId = ref(props.attachment.id)
watch(
  () => [props.attachment.id, props.attachment.width, props.attachment.height] as const,
  ([nextId, nextW, nextH]) => {
    if (nextId !== prevAttachmentId.value) {
      prevAttachmentId.value = nextId
      lockedDims.value = { width: (nextW > 0 ? nextW : 0), height: (nextH > 0 ? nextH : 0) }
      return
    }
    const current = lockedDims.value
    const width = nextW > 0 ? nextW : current.width
    const height = nextH > 0 ? nextH : current.height
    if (width !== current.width || height !== current.height) lockedDims.value = { width, height }
  },
  { immediate: true },
)

function resetImageState() {
  const nextSrc = props.attachment.previewUrl || props.attachment.url
  // Only a real src swap resets the loaded flags. Toggling the media overlay
  // (or any other unrelated watcher wake-up) re-ran this with the SAME src:
  // <img> never refires `load` for an unchanged src, so thumbLoaded stayed
  // false and the skeleton covered an already decoded thumbnail forever.
  if (imageSrc.value === nextSrc) return
  imageSrc.value = nextSrc
  fullLoaded.value = !props.attachment.previewUrl
  thumbLoaded.value = false
  void nextTick(() => {
    if (destroyed) return
    const img = rootEl.value?.querySelector('img.media-image') as HTMLImageElement | null
    if (img && img.complete && img.naturalWidth > 0) thumbLoaded.value = true
  })
}

function cleanupPreload() {
  if (!preloadImage) return
  preloadImage.onload = null
  preloadImage.onerror = null
  preloadImage = null
}

function scheduleFullImageLoad() {
  cleanupPreload()
  if (!props.attachment.url) return

  if (!isNearViewport.value) return

  if (shouldFreezeAnimatedMedia.value) {
    imageSrc.value = props.attachment.previewUrl || props.attachment.url
    fullLoaded.value = !props.attachment.previewUrl
    return
  }

  if (!props.attachment.previewUrl || props.attachment.previewUrl === props.attachment.url) {
    imageSrc.value = props.attachment.url
    fullLoaded.value = true
    return
  }
  preloadImage = new Image()
  preloadImage.decoding = 'async'
  preloadImage.src = props.attachment.url
  preloadImage.onload = () => {
    if (destroyed) return
    imageSrc.value = props.attachment.url
    fullLoaded.value = true
    cleanupPreload()
  }
  preloadImage.onerror = () => {
    cleanupPreload()
  }
}

// mediaOverlayOpen is deliberately NOT part of this source list: opening an
// unrelated overlay (video lightbox, gallery) used to reset the thumbnail of
// every mounted image and — since <img> keeps the same src — the skeleton
// never cleared. Animated-freeze handling lives in the watcher below.
watch(
  () => [props.attachment.previewUrl, props.attachment.url],
  () => {
    resetImageState()
    scheduleFullImageLoad()
  },
  { immediate: true },
)

watch(
  () => shouldFreezeAnimatedMedia.value,
  (freeze) => {
    if (!freeze) {
      scheduleFullImageLoad()
      return
    }
    cleanupPreload()
    imageSrc.value = props.attachment.previewUrl || props.attachment.url
    fullLoaded.value = !props.attachment.previewUrl
  },
)

onBeforeUnmount(cleanupPreload)

function onVisibilityChange() {
  pageVisible.value = document.visibilityState === 'visible'
}

function stopImageObserver() {
  if (cleanupVisibility) {
    cleanupVisibility()
    cleanupVisibility = null
  }
}

function observeImageIfNeeded() {
  // Only images use the lazy queue. Other kinds render immediately and must
  // not retain a stale observer. Crucially, an attachment whose token arrived
  // without mime/kind (legacy / cache-rebuilt, see chatUtils.toViewMessage)
  // mounts as kind='file' (no observer) and flips to kind='image' only after
  // hydrate fills filename/mime — a WS reload (e.g. message.reaction echo)
  // triggers exactly this flip after mount. Without re-observing here the new
  // image button keeps isNearViewport=false forever (skeleton, never loads):
  // the permanent "reaction kills media" shape that survives even after the
  // reaction is removed (and shows as "loads a second from cache, then dies"
  // on refresh: cache renders file tile, server+hydrate flips to unobserved
  // image).
  if (props.attachment.kind !== 'image') {
    stopImageObserver()
    return
  }
  if (!rootEl.value) return
  if (cleanupVisibility) return
  cleanupVisibility = mediaQueue.observe(
    {
      target: rootEl.value,
      load: () => {
        isNearViewport.value = true
        scheduleFullImageLoad()
      },
    },
    (visible) => {
      if (visible === isNearViewport.value) return
      isNearViewport.value = visible
      if (visible) scheduleFullImageLoad()
    },
  )
}

onMounted(() => {
  document.addEventListener('visibilitychange', onVisibilityChange)
  observeImageIfNeeded()
})

watch(
  () => props.attachment.kind,
  () => {
    // The image button (rootEl) mounts only after the kind flip renders, so
    // defer one tick for the ref to exist before observing.
    if (props.attachment.kind !== 'image') {
      stopImageObserver()
      isNearViewport.value = false
      return
    }
    void nextTick(() => observeImageIfNeeded())
  },
)

onBeforeUnmount(() => {
  destroyed = true
  document.removeEventListener('visibilitychange', onVisibilityChange)
  if (cleanupVisibility) cleanupVisibility()
  cleanupVisibility = null
})

function maybeUpdateDimsFromImage(el: HTMLImageElement | null) {
  if (!el) return
  const w = el.naturalWidth || 0
  const h = el.naturalHeight || 0
  if (!w || !h) return

  // If backend metadata is missing/zero (common for GIFs), use the real dimensions
  // so aspect-ratio matches and we don't get giant letterboxing.
  const current = lockedDims.value
  if (current.width !== w || current.height !== h) {
    lockedDims.value = { width: w, height: h }
  }
}

function onImageLoad(event: Event) {
  maybeUpdateDimsFromImage(event.target as HTMLImageElement | null)
  thumbLoaded.value = true
}

function imageSizeStyle() {
  const width = lockedDims.value.width || 320
  const height = lockedDims.value.height || 320
  return {
    ['--media-target-width' as string]: `${Math.max(180, Math.min(420, width))}px`,
    ['--media-aspect-ratio' as string]: `${width} / ${height}`,
  }
}

function videoSizeStyle() {
  const width = lockedDims.value.width || 320
  const height = lockedDims.value.height || 180
  return {
    ['--media-target-width' as string]: `${Math.max(180, Math.min(420, width))}px`,
    ['--media-aspect-ratio' as string]: `${width} / ${height}`,
  }
}
</script>

<template>
  <button
    v-if="attachment.kind === 'image'"
    type="button"
    class="media-image-wrap"
    :class="{ 'is-preview': isPreviewMode }"
    :style="imageSizeStyle()"
    :disabled="!attachment.url"
    @click="attachment.url && emit('openImage', attachment.url)"
    ref="rootEl"
  >
    <div class="media-skeleton" :class="{ loaded: thumbLoaded }" aria-hidden="true" />
    <template v-if="imageSrc && isNearViewport">
      <img
        :src="imageSrc"
        :class="['media-image', { loaded: thumbLoaded, 'is-preview': !fullLoaded && Boolean(attachment.previewUrl) }]"
        :alt="attachment.filename || 'image'"
        loading="lazy"
        decoding="async"
        @load="onImageLoad"
      />
      <span v-if="isPreviewMode" class="media-progress" aria-hidden="true" />
    </template>
  </button>

  <RoundPlayer
    v-else-if="isRoundVideo && attachment.url"
    :src="attachment.url"
    :poster="attachment.previewUrl"
    :duration-ms="attachment.durationMs"
  />

  <AudioPlayer
    v-else-if="attachment.round && attachment.url"
    :src="attachment.url"
    :attachment-id="attachment.id"
    :poster="attachment.previewUrl"
    :pending="!attachment.url"
    :title="mediaTitle"
    :duration-ms="attachment.durationMs"
    :waveform="attachment.waveform"
    :round="true"
    :voice="attachment.voice"
  />

  <!-- Voice-flagged attachments whose token mime/kind is still unknown resolve
       kind='video' via the .webm/.ogg extension rule (see
       chatUtils.detectAttachmentPreviewKind): they must skip the generic
       video branches and reach the voice AudioPlayer below. Round video notes
       are already handled by the branches above. -->
  <VideoPlayer
    v-else-if="attachment.kind === 'video' && !attachment.voice && attachment.url"
    :attachment-i-d="attachment.id"
    :src="attachment.url"
    :poster="attachment.previewUrl"
    :duration-ms="attachment.durationMs"
    :width="attachment.width"
    :height="attachment.height"
    :caption="attachment.filename"
    :filename="attachment.filename"
    :prevent-live-preview-start="mediaOverlayOpen"
    @open="emit('openVideo', $event)"
  />

  <div v-else-if="attachment.kind === 'video' && !attachment.voice" class="media-video-placeholder" :style="videoSizeStyle()">
    <span class="media-placeholder-label">{{ attachment.filename || 'video' }}</span>
  </div>

  <!-- BUG8: voice/round-flagged attachments render the waveform player even
       when the mime/kind is still unknown (kind 'file' before hydration):
       play + interactive waveform-seek + time, no text block (the player
       itself hides text for voice). -->
  <AudioPlayer
    v-else-if="attachment.kind === 'audio' || attachment.voice || attachment.round"
    :src="attachment.url"
    :attachment-id="attachment.id"
    :poster="attachment.previewUrl"
    :pending="!attachment.url"
    :title="mediaTitle"
    :duration-ms="attachment.durationMs"
    :waveform="attachment.waveform"
    :round="attachment.round"
    :voice="attachment.voice"
  />

  <a v-else-if="attachment.url" class="fileTile" :href="attachment.url" target="_blank" rel="noreferrer" :title="attachment.filename || undefined">
    <span class="fileTileIcon" aria-hidden="true">
      <v-icon :icon="fileIcon" size="24" />
    </span>
    <span class="fileTileBody">
      <span class="fileTileName">{{ attachment.filename || t('common.file', undefined, 'File') }}</span>
      <span class="fileTileMeta">
        <span v-if="fileExtLabel" class="fileTileExt">{{ fileExtLabel }}</span>
        <span v-if="fileMetaLabel">{{ fileMetaLabel }}</span>
      </span>
    </span>
    <span class="fileTileAction" aria-hidden="true">
      <v-icon icon="mdi-tray-arrow-down" size="18" />
    </span>
  </a>

  <div v-else class="fileTile fileTilePending">
    <span class="fileTileIcon" aria-hidden="true">
      <v-icon :icon="fileIcon" size="24" />
    </span>
    <span class="fileTileBody">
      <span class="fileTileName">{{ attachment.filename || t('common.file', undefined, 'File') }}</span>
    </span>
  </div>
</template>

<style scoped>
.media-image-wrap {
  position: relative;
  display: block;
  width: var(--media-target-width);
  aspect-ratio: var(--media-aspect-ratio);
  content-visibility: auto;
  contain: layout paint size;
  padding: 0;
  border: 1px solid var(--border);
  border-radius: 12px;
  background: var(--surface-soft);
  overflow: hidden;
  cursor: pointer;
}

.media-image-wrap.is-preview::after {
  content: '';
  position: absolute;
  inset: 0;
  pointer-events: none;
  background:
    radial-gradient(120% 100% at 70% 12%, rgba(255, 255, 255, 0.08), rgba(255, 255, 255, 0) 52%),
    linear-gradient(180deg, rgba(10, 14, 20, 0.22), rgba(10, 14, 20, 0.34));
  opacity: 0.9;
}

.media-image-wrap:disabled {
  cursor: default;
}

.media-skeleton {
  position: absolute;
  inset: 0;
  background: rgba(148, 163, 184, 0.12);
  overflow: hidden;
}

html[data-theme='dark'] .media-skeleton {
  background: rgba(255, 255, 255, 0.06);
}

.media-skeleton::before {
  content: '';
  position: absolute;
  inset: 0;
  transform: translateX(-120%);
  will-change: transform;
  background: linear-gradient(
    90deg,
    transparent 0%,
    rgba(255, 255, 255, 0.24) 44%,
    transparent 100%
  );
  animation: mmSweep 1100ms ease-in-out infinite;
}

html[data-theme='light'] .media-skeleton::before {
  background: linear-gradient(
    90deg,
    transparent 0%,
    rgba(0, 0, 0, 0.18) 44%,
    transparent 100%
  );
}

.media-skeleton.loaded {
  opacity: 0;
  animation: none;
}

.media-image {
  width: 100%;
  height: 100%;
  object-fit: contain;
  display: block;
  border-radius: 0;
  opacity: 0;
  transition: opacity 160ms ease;
}

.media-image.loaded {
  opacity: 1;
}

.media-image.is-preview {
  filter: blur(16px) saturate(1.12) contrast(1.06);
  transform: scale(1.06);
  opacity: 0.92;
}

.media-progress {
  position: absolute;
  right: 10px;
  top: 10px;
  width: 22px;
  height: 22px;
  border-radius: 999px;
  border: 2px solid rgba(255, 255, 255, 0.35);
  border-top-color: rgba(255, 255, 255, 0.95);
  animation: mediaSpin 780ms linear infinite;
  box-shadow: 0 8px 22px rgba(0, 0, 0, 0.22);
  pointer-events: none;
}

html[data-theme='light'] .media-progress {
  border: 2px solid rgba(0, 0, 0, 0.18);
  border-top-color: rgba(0, 0, 0, 0.72);
  box-shadow: 0 10px 26px rgba(0, 0, 0, 0.12);
}

@keyframes mediaSpin {
  0% { transform: rotate(0deg); }
  100% { transform: rotate(360deg); }
}

@keyframes mmSweep {
  0% { transform: translateX(-120%); }
  100% { transform: translateX(120%); }
}

.media-placeholder,
.media-video-placeholder {
  position: relative;
  display: grid;
  place-items: center;
  width: var(--media-target-width);
  aspect-ratio: var(--media-aspect-ratio);
  min-height: 120px;
  border: 1px solid var(--border);
  background: var(--surface-soft);
  overflow: hidden;
}

.media-placeholder-label {
  max-width: calc(100% - 24px);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12px;
  color: var(--text-muted);
}

.fileTile {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 220px;
  max-width: 340px;
  padding: 9px 10px;
  border: 1px solid var(--border);
  border-radius: 12px;
  background: var(--surface-soft);
  color: inherit;
  text-decoration: none;
  cursor: pointer;
  transition: background 120ms ease, border-color 120ms ease;
}

.fileTile:hover {
  background: var(--surface-soft-hover, var(--surface-soft));
  border-color: var(--border-strong);
}

.fileTilePending {
  cursor: default;
}

.fileTileIcon {
  flex: 0 0 auto;
  display: grid;
  place-items: center;
  width: 40px;
  height: 40px;
  border-radius: 10px;
  background: color-mix(in srgb, var(--text) 9%, transparent);
  color: var(--text-soft);
  border: 1px solid color-mix(in srgb, var(--text) 10%, transparent);
}

.fileTileBody {
  display: grid;
  gap: 2px;
  min-width: 0;
  flex: 1 1 auto;
}

.fileTileName {
  font-size: 13.5px;
  line-height: 1.25;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.fileTileMeta {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--text-muted);
}

.fileTileExt {
  padding: 0 5px;
  border-radius: 5px;
  background: var(--surface-strong, var(--surface-soft));
  font-size: 10.5px;
  font-weight: 600;
  letter-spacing: 0.04em;
  text-transform: uppercase;
}

.fileTileAction {
  flex: 0 0 auto;
  display: grid;
  place-items: center;
  width: 28px;
  height: 28px;
  border-radius: 8px;
  color: var(--text-muted);
}

/* R9: keep voice/audio player compact inside the message bubble. */
:deep(.audioPlayer) {
  width: 100%;
  max-width: 340px;
  min-width: 0;
  justify-self: start;
}

:deep(.audioArt),
:deep(.audioSide) {
  flex: 0 0 auto;
}

:deep(.audioBody) {
  min-width: 0;
}

@media (max-width: 560px) {
  :deep(.audioPlayer) {
    max-width: min(320px, 100%);
  }
}
</style>

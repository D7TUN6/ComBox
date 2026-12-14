<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from '../../i18n/i18n'
import { resolveAudioMeta } from '../../utils/audioMetadata'
import { activate, enqueueTrack, seek as playerSeek, toggle, useChatPlayback } from '../../composables/useChatPlayback'
import { usePlaylist } from '../../composables/usePlaylist'
import { useToast } from '../../composables/useToast'
import { extractAttachmentIdFromUrl } from '../../utils/playlistAttachment'

const props = defineProps<{
  src: string
  attachmentId?: string
  poster?: string
  pending?: boolean
  title?: string
  artist?: string
  durationMs?: number
  waveform?: number[]
  round?: boolean
  /** Voice note: hide the file name/extension, show a generic label instead. Regular audio files keep their name. */
  voice?: boolean
}>()

const { t } = useI18n()
const toast = useToast()
const { state } = useChatPlayback()
const playlist = usePlaylist()

const resolvedTitle = ref('')
const resolvedArtist = ref('')
const smoothTime = ref(0)
// BUG7b: upfront duration without pressing play. props.durationMs (API) wins
// when present; otherwise a hidden preload="metadata" probe fills this in on
// loadedmetadata. Never derived from playback state alone.
const probeEl = ref<HTMLAudioElement | null>(null)
const probedDuration = ref(0)

let rafHandle = 0
let lastTickTs = 0

// The chat queue keys tracks by attachment id, this component by file URL:
// resolve our own queue entry by URL so both agree on what is "active".
const trackId = computed(() => {
  const queued = state.queue.find((item) => item.url && item.url === props.src)
  if (queued) return queued.id
  return props.src || `local:${props.title || props.artist || ''}`
})
const isActive = computed(() => Boolean(props.src) && state.currentId === trackId.value)
const isPlaying = computed(() => isActive.value && state.playing)
const time = computed(() => (isActive.value ? state.time : 0))
const duration = computed(() => {
  if (isActive.value && state.duration > 0) return state.duration
  if (probedDuration.value > 0) return probedDuration.value
  if (props.durationMs && props.durationMs > 0) return props.durationMs / 1000
  return 0
})
const displayTime = computed(() => (isActive.value ? smoothTime.value : 0))
const progress = computed(() => (duration.value > 0 ? (displayTime.value / duration.value) * 100 : 0))
// Server peaks (attachment.user_meta.waveform) are OPTIONAL: old messages,
// foreign clients and failed analyses arrive without them. When they are
// missing the player used to fall back to a hair-thin 6px line with 0% fill
// before the first play — perceived as "no waveform/seekbar at all".
// effectivePeaks below guarantees a TG-style bar seekbar in every case:
// server peaks → client-decoded peaks → deterministic placeholder.
const serverPeaks = computed(() => {
  const values = Array.isArray(props.waveform) ? props.waveform.filter((value) => Number.isFinite(value)) : []
  return values.length > 1 ? values.slice(0, 1024) : []
})
const playedRatio = computed(() => Math.min(1, Math.max(0, progress.value / 100)))

// Voice/round notes never expose the backing file name: Telegram-style play +
// waveform + time only. Hoisted above the waveform fallback so the placeholder
// can stay visible for voice even while the playback URL is still missing.
const isVoiceNote = computed(() => Boolean(props.voice || props.round))

// ── Client-side waveform fallback (no server data → still a bar seekbar) ──
const CLIENT_PEAK_COUNT = 64
const PLACEHOLDER_PEAK_COUNT = 56
const DECODED_CACHE_LIMIT = 200
const decodedWaveformCache = new Map<string, number[]>()
const decodedWaveformInflight = new Map<string, Promise<number[]>>()

function hashSeed(input: string): number {
  let hash = 2166136261
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index)
    hash = Math.imul(hash, 16777619)
  }
  return hash >>> 0
}

/** Instant stable bars so the seekbar is visible before the decode lands.
 * Voice notes never go empty here: while the playback URL is still missing
 * (pre-hydration) or the upload is pending, the bars seed from the stable
 * attachment id/title instead of collapsing to the hair-thin fallback line. */
const placeholderPeaks = computed(() => {
  if (!props.src || props.pending) {
    if (!isVoiceNote.value) return []
    if (!props.attachmentId && !props.title && !props.src) {
      // Voice with nothing loaded yet: still show bars (stable seed).
    }
  }
  let state = hashSeed(`${props.attachmentId || ''}|${props.src || ''}|${props.title || ''}`) || 1
  const out: number[] = []
  for (let index = 0; index < PLACEHOLDER_PEAK_COUNT; index += 1) {
    state ^= state << 13
    state >>>= 0
    state ^= state >> 17
    state ^= state << 5
    state >>>= 0
    out.push(14 + (state % 73))
  }
  return out
})

const decodedPeaks = ref<number[]>([])
let lastDecodedUrl = ''

const effectivePeaks = computed(() => {
  if (serverPeaks.value.length > 1) return serverPeaks.value
  if (decodedPeaks.value.length > 1) return decodedPeaks.value
  return placeholderPeaks.value
})

async function decodePeaksFor(url: string): Promise<number[]> {
  const cached = decodedWaveformCache.get(url)
  if (cached) return cached
  const inflight = decodedWaveformInflight.get(url)
  if (inflight) return inflight
  const job = (async (): Promise<number[]> => {
    const response = await fetch(url)
    if (!response.ok) throw new Error('waveform_fetch_failed')
    const raw = await response.arrayBuffer()
    if (raw.byteLength === 0) throw new Error('waveform_empty')
    const Ctor =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    if (!Ctor) throw new Error('waveform_no_webaudio')
    const context = new Ctor()
    try {
      const decoded = await context.decodeAudioData(raw.slice(0))
      const data = decoded.getChannelData(0)
      if (data.length === 0) return []
      const block = Math.max(1, Math.floor(data.length / CLIENT_PEAK_COUNT))
      const rawPeaks: number[] = []
      let max = 0
      for (let index = 0; index < CLIENT_PEAK_COUNT; index += 1) {
        const start = index * block
        const end = Math.min(data.length, start + block)
        let peak = 0
        for (let sample = start; sample < end; sample += 8) {
          const value = Math.abs(data[sample] || 0)
          if (value > peak) peak = value
        }
        rawPeaks.push(peak)
        if (peak > max) max = peak
      }
      if (!(max > 0)) return []
      const scale = 1 / max
      return rawPeaks.map((value) => Math.max(4, Math.min(100, Math.round(value * scale * 100))))
    } finally {
      void context.close().catch(() => undefined)
    }
  })()
  decodedWaveformInflight.set(url, job)
  try {
    const result = await job
    if (result.length > 1) {
      if (decodedWaveformCache.size >= DECODED_CACHE_LIMIT) {
        const oldest = decodedWaveformCache.keys().next().value
        if (oldest) decodedWaveformCache.delete(oldest)
      }
      decodedWaveformCache.set(url, result)
    }
    return result
  } finally {
    decodedWaveformInflight.delete(url)
  }
}

function maybeDecodeClientWaveform(): void {
  // Server data wins and needs no client work.
  if (serverPeaks.value.length > 1) return
  const url = props.src || ''
  if (!url || props.pending) return
  const cached = decodedWaveformCache.get(url)
  if (cached && cached.length > 1) {
    lastDecodedUrl = url
    if (decodedPeaks.value !== cached) decodedPeaks.value = cached
    return
  }
  if (lastDecodedUrl === url && decodedPeaks.value.length > 1) return
  lastDecodedUrl = url
  void decodePeaksFor(url)
    .then((result) => {
      // A slow decode must not paint bars onto a recycled bubble (new src).
      if ((props.src || '') !== url || result.length <= 1) return
      decodedPeaks.value = result
    })
    .catch(() => {
      // Fetch/CORS/decode failures keep the deterministic placeholder:
      // playback and seek never depend on the waveform.
    })
}
// The locally known queue entry wins: a filename attached to the message or
// ID3 tags read from the file only fill in what we do not already know.
const queuedTrack = computed(() => state.queue.find((item) => item.id === trackId.value))
// Voice/round notes never expose the backing file name (no "voice-123.ogg"
// like in a file manager): Telegram-style generic label + duration only.
// Plain audio files are untouched and keep their file/ID3 name.
const voiceLabel = computed(() => t('chat.audio_message', undefined, 'Voice message'))
const statusTitle = computed(() => {
  if (isVoiceNote.value) return voiceLabel.value
  return (
    // A real ID3/Vorbis title beats both the queue entry and the raw file
    // name: the queue is seeded from the file name at first play (before the
    // tag probe lands) and props.title is the attachment filename anyway.
    resolvedTitle.value ||
    queuedTrack.value?.title ||
    props.title ||
    t('chat.audio_message', undefined, 'Audio message')
  )
})
const artistLabel = computed(() => {
  if (isVoiceNote.value) return ''
  return resolvedArtist.value || queuedTrack.value?.artist || props.artist || ''
})
// No "Unknown artist" synthesis anywhere: a missing artist renders as an
// empty string and the artist row is hidden entirely (voice notes never reach
// this branch — they show no text at all).
const artistDisplay = computed(() => artistLabel.value)
const ringStyle = computed(() => ({ ['--ring' as string]: `${Math.round(playedRatio.value * 3600) / 10}deg` }))

function formatTime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '0:00'
  const total = Math.floor(sec)
  const min = Math.floor(total / 60)
  const rest = total % 60
  return `${min}:${String(rest).padStart(2, '0')}`
}

function stopProgressLoop() {
  if (rafHandle) {
    cancelAnimationFrame(rafHandle)
    rafHandle = 0
  }
  lastTickTs = 0
}

function progressTick(ts: number) {
  rafHandle = requestAnimationFrame(progressTick)
  const target = time.value
  if (!lastTickTs) {
    lastTickTs = ts
    smoothTime.value = target
    return
  }
  const dt = Math.min(0.5, (ts - lastTickTs) / 1000)
  lastTickTs = ts
  if (!isPlaying.value) {
    smoothTime.value = target
    return
  }
  const rate = Number.isFinite(state.rate) && state.rate > 0 ? state.rate : 1
  let next = smoothTime.value + dt * rate
  const drift = target - next
  if (Math.abs(drift) > 1) {
    next = target
  } else {
    next += drift * Math.min(1, dt * 3)
  }
  const total = duration.value
  if (total > 0) next = Math.min(next, total)
  smoothTime.value = Math.max(0, next)
}

function startProgressLoop() {
  if (rafHandle) return
  lastTickTs = 0
  rafHandle = requestAnimationFrame(progressTick)
}

watch(
  () => [isActive.value, isPlaying.value],
  ([active, playing]) => {
    if (active && playing) {
      startProgressLoop()
      return
    }
    stopProgressLoop()
    smoothTime.value = time.value
  },
  { immediate: true },
)

watch(time, () => {
  if (!isPlaying.value) smoothTime.value = time.value
})

onBeforeUnmount(stopProgressLoop)

async function togglePlayback() {
  if (props.pending || !props.src) return
  if (isActive.value) {
    toggle()
    return
  }
  const started = await activate(currentTrackInput())
  if (!started) toast.error(t('player.play_failed', undefined, 'Could not play this track'))
}

function currentTrackInput() {
  return {
    id: trackId.value,
    url: props.src,
    title: statusTitle.value,
    artist: artistLabel.value,
    durationMs: props.durationMs || Math.round(probedDuration.value * 1000) || 0,
    poster: props.poster || '',
  }
}

function ratioFromEvent(event: MouseEvent, line: HTMLDivElement): number {
  const rect = line.getBoundingClientRect()
  if (!(rect.width > 0)) return 0
  return Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width))
}

// BUG8: the waveform/line is an interactive seekbar for voice too — including
// BEFORE the first play. A tap then activates the track and seeks in one
// gesture instead of being ignored (the old `!isActive` early-return).
async function seek(event: MouseEvent) {
  const line = event.currentTarget as HTMLDivElement | null
  if (!line || props.pending || !props.src) return
  const total = duration.value
  if (!(total > 0)) {
    // Duration still unknown (no API value, probe not ready): start playback
    // so metadata arrives; the progress loop follows from there.
    await togglePlayback()
    return
  }
  const ratio = ratioFromEvent(event, line)
  if (!isActive.value) {
    const started = await activate(currentTrackInput())
    if (!started) {
      toast.error(t('player.play_failed', undefined, 'Could not play this track'))
      return
    }
    playerSeek(ratio * total)
    return
  }
  playerSeek(ratio * total)
}

function seekByKeyboard(event: KeyboardEvent) {
  if (props.pending || !props.src) return
  const total = duration.value
  if (!(total > 0)) return
  let target: number | null = null
  if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
    event.preventDefault()
    const delta = event.key === 'ArrowRight' ? 5 : -5
    target = (isActive.value ? time.value : 0) + delta
  } else if (event.key === 'Home') {
    event.preventDefault()
    target = 0
  } else if (event.key === 'End') {
    event.preventDefault()
    target = total
  }
  if (target === null) return
  const clamped = Math.min(total, Math.max(0, target))
  if (!isActive.value) {
    void activate(currentTrackInput()).then((started) => {
      if (started) playerSeek(clamped)
    })
    return
  }
  playerSeek(clamped)
}

async function loadMeta() {
  // Voice notes show the generic label: never resolve file/ID3 names for them.
  if (isVoiceNote.value) {
    resolvedTitle.value = ''
    resolvedArtist.value = ''
    return
  }
  // BUG7a: resolveAudioMeta only trusts real tags now; the file-name fallback
  // is the name as-is (no '-' split), so meta.artist is '' when tags lack it.
  const fallback = props.title || props.artist || ''
  const meta = await resolveAudioMeta(props.src, fallback)
  if (!meta) return
  if (props.title) {
    if (!resolvedArtist.value && !props.artist) resolvedArtist.value = meta.artist
    // The attachment file name is only a fallback: keep it unless a real tag
    // carries a different title (resolveAudioMeta echoes the name when the
    // file has no tags at all).
    if (meta.title && meta.title !== props.title) resolvedTitle.value = meta.title
    return
  }
  resolvedTitle.value = meta.title || resolvedTitle.value
  if (!resolvedArtist.value) resolvedArtist.value = meta.artist
}

const menu = ref({ open: false, x: 0, y: 0 })
const MENU_WIDTH = 208
const MENU_HEIGHT = 176
const MENU_MARGIN = 8

const menuStyle = computed(() => ({ left: `${menu.value.x}px`, top: `${menu.value.y}px` }))

function openMenu(event: MouseEvent) {
  // Never show the browser menu on audio; while the file is still uploading
  // fall back to the regular message menu instead.
  event.preventDefault()
  if (props.pending || !props.src) return
  event.stopPropagation()
  const x = Math.max(MENU_MARGIN, Math.min(event.clientX, window.innerWidth - MENU_WIDTH - MENU_MARGIN))
  const y = Math.max(MENU_MARGIN, Math.min(event.clientY, window.innerHeight - MENU_HEIGHT - MENU_MARGIN))
  menu.value = { open: true, x, y }
}

function closeMenu() {
  if (!menu.value.open) return
  menu.value.open = false
}

async function menuTogglePlayback() {
  closeMenu()
  await togglePlayback()
}

function menuEnqueue() {
  const queued = enqueueTrack(currentTrackInput())
  closeMenu()
  if (queued) toast.info(t('player.queued', undefined, 'Track added to the queue'))
  else toast.error(t('player.play_failed', undefined, 'Could not add this track to the queue'))
}

async function menuSaveToPlaylist() {
  const attachmentId = (props.attachmentId || '').trim() || extractAttachmentIdFromUrl(props.src)
  const input = { title: statusTitle.value.trim(), artist: artistLabel.value.trim(), duration: Math.round(duration.value) || 0, fileUrl: props.src, ...(attachmentId ? { attachmentId } : {}) }
  closeMenu()
  if (!input.title) {
    toast.error(t('player.save_failed', undefined, 'Could not save the track'))
    return
  }
  if (!attachmentId && !(props.src || '').trim()) {
    toast.error(t('player.save_failed', undefined, 'Could not save the track'))
    return
  }
  try {
    const saved = await playlist.addTrack(input)
    if (saved) {
      toast.success(t('player.saved_to_playlist', { count: 1 }, 'Track saved to your playlist'))
      return
    }
    if (playlist.isSaved(input)) toast.info(t('player.already_saved', undefined, 'Track is already in your playlist'))
    else toast.error(t('player.save_failed', undefined, 'Could not save the track'))
  } catch {
    toast.error(t('player.save_failed', undefined, 'Could not save the track'))
  }
}

function menuCopyLink() {
  const url = props.src
  closeMenu()
  if (!navigator.clipboard?.writeText) return
  void navigator.clipboard
    .writeText(url)
    .then(() => toast.success(t('player.link_copied', undefined, 'Link copied')))
    .catch(() => toast.error(t('player.copy_failed', undefined, 'Could not copy the link')))
}

function onMenuKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape') closeMenu()
}

watch(
  () => menu.value.open,
  (open) => {
    if (open) {
      window.addEventListener('keydown', onMenuKeydown)
      window.addEventListener('scroll', closeMenu, true)
      window.addEventListener('resize', closeMenu)
    } else {
      window.removeEventListener('keydown', onMenuKeydown)
      window.removeEventListener('scroll', closeMenu, true)
      window.removeEventListener('resize', closeMenu)
    }
  },
)

function releaseMenu() {
  window.removeEventListener('keydown', onMenuKeydown)
  window.removeEventListener('scroll', closeMenu, true)
  window.removeEventListener('resize', closeMenu)
}

onBeforeUnmount(releaseMenu)

function onProbeLoadedMetadata() {
  const node = probeEl.value
  if (!node) return
  const value = node.duration
  if (Number.isFinite(value) && value > 0) probedDuration.value = value
}

watch([() => props.src, () => props.pending], () => {
  smoothTime.value = 0
  probedDuration.value = 0
  resolvedTitle.value = ''
  resolvedArtist.value = ''
  decodedPeaks.value = []
  lastDecodedUrl = ''
  closeMenu()
  void loadMeta()
  maybeDecodeClientWaveform()
}, { flush: 'post' })

watch(
  () => [props.title, props.artist],
  () => {
    void loadMeta()
  },
)

onMounted(() => {
  void loadMeta()
  maybeDecodeClientWaveform()
})
</script>

<template>
  <div v-if="props.round" class="roundPlayer" :class="{ error: isActive && state.error }" @contextmenu="openMenu">
    <button
      type="button"
      class="roundArt"
      :disabled="props.pending || !props.src"
      :style="ringStyle"
      :aria-label="isPlaying ? t('player.pause', undefined, 'Pause') : t('player.play', undefined, 'Play')"
      @click="togglePlayback"
    >
      <img v-if="poster" class="roundArtImg" :src="poster" alt="round preview" />
      <span v-else class="roundArtDisc" aria-hidden="true" />
      <span class="roundArtToggle" aria-hidden="true">
        <v-icon :icon="isPlaying ? 'mdi-pause' : 'mdi-play'" size="30" />
      </span>
    </button>
    <div class="roundMeta">
      <div v-if="isActive && state.error" class="roundTime roundErrorText">
        {{ t('player.play_failed_short', undefined, "Can't play the audio") }}
      </div>
      <div v-else class="roundTime">
        {{ props.pending || !props.src ? '--:--' : `${formatTime(displayTime)} / ${formatTime(duration)}` }}
      </div>
    </div>
    <!-- BUG7b: upfront duration probe (never played, metadata only). -->
    <audio
      v-if="props.src && !props.pending"
      ref="probeEl"
      class="audioProbe"
      :src="props.src"
      preload="metadata"
      aria-hidden="true"
      tabindex="-1"
      @loadedmetadata="onProbeLoadedMetadata"
    />
  </div>

  <div v-else class="audioPlayer" :class="{ error: isActive && state.error, voice: isVoiceNote }" @contextmenu="openMenu">
    <button
      type="button"
      class="audioArt"
      :disabled="props.pending || !props.src"
      :aria-label="isPlaying ? t('player.pause', undefined, 'Pause') : t('player.play', undefined, 'Play')"
      @click="togglePlayback"
    >
      <img v-if="poster && !isVoiceNote" class="audioArtImg" :src="poster" alt="audio preview" />
      <div v-else class="audioArtImg audioArtPlaceholder" aria-hidden="true"></div>
      <span class="audioArtDim" aria-hidden="true" />
      <span class="audioArtToggle" aria-hidden="true">
        <v-icon :icon="isPlaying ? 'mdi-pause' : 'mdi-play'" size="22" />
      </span>
    </button>
    <div class="audioBody">
      <!-- Voice/round notes show no text at all (no title/artist/placeholder):
           play + waveform + time only. Plain audio files keep the block below. -->
      <div v-if="!isVoiceNote || (isActive && state.error)" class="audioMeta">
        <div v-if="!isVoiceNote" class="audioTitle" :title="statusTitle">{{ statusTitle }}</div>
        <div v-if="!isVoiceNote && !(isActive && state.error) && artistDisplay" class="audioArtist">{{ artistDisplay }}</div>
        <div v-else-if="isActive && state.error" class="audioArtist audioErrorText">
          {{ t('player.play_failed_short', undefined, "Can't play the audio") }}
        </div>
      </div>
      <!-- BUG8: waveform-seek stays mounted AND interactive for voice
           (play + waveform + time, no text block above). The bar is a slider
           even before the first play: click activates + seeks (see seek()).
           effectivePeaks is never empty for voice (server peaks → client
           decode → deterministic placeholder, seeded from the attachment
           id/title while the URL is still missing), so the TG-style bar
           seekbar is always visible — not just for freshly recorded notes. -->
      <div
        class="audioLine"
        :class="{ pending: props.pending || !props.src, wave: isVoiceNote && effectivePeaks.length > 0 }"
        role="slider"
        :tabindex="props.pending || !props.src ? -1 : 0"
        :aria-label="t('player.play', undefined, 'Play')"
        :aria-valuemin="0"
        :aria-valuemax="Math.round(duration)"
        :aria-valuenow="Math.round(displayTime)"
        :aria-disabled="props.pending || !props.src"
        @click="seek"
        @keydown="seekByKeyboard"
      >
        <div v-if="isVoiceNote && effectivePeaks.length > 0" class="audioWave" aria-hidden="true">
          <span
            v-for="(peak, index) in effectivePeaks"
            :key="index"
            class="audioWaveBar"
            :class="{ played: playedRatio > index / effectivePeaks.length }"
            :style="{ height: `${Math.max(4, Math.min(100, peak))}%` }"
          />
        </div>
        <div v-else class="audioLineValue" :style="{ width: `${progress}%` }" />
      </div>
    </div>
    <div class="audioSide">
      <div class="audioTime">
        {{ props.pending || !props.src ? '--:--' : `${formatTime(displayTime)} / ${formatTime(duration)}` }}
      </div>
    </div>
    <!-- BUG7b: upfront duration probe (never played, metadata only). -->
    <audio
      v-if="props.src && !props.pending"
      ref="probeEl"
      class="audioProbe"
      :src="props.src"
      preload="metadata"
      aria-hidden="true"
      tabindex="-1"
      @loadedmetadata="onProbeLoadedMetadata"
    />
  </div>

  <Teleport to="body">
    <div v-if="menu.open" class="audioCtxOverlay" @click="closeMenu" @contextmenu.prevent="closeMenu" />
    <div v-if="menu.open" class="audioCtxMenu" :style="menuStyle" @click.stop>
      <button type="button" class="audioCtxItem" @click="menuTogglePlayback">
        <v-icon :icon="isPlaying ? 'mdi-pause' : 'mdi-play'" size="16" />
        <span>{{ isPlaying ? t('player.pause', undefined, 'Pause') : t('player.play', undefined, 'Play') }}</span>
      </button>
      <button type="button" class="audioCtxItem" @click="menuEnqueue">
        <v-icon icon="mdi-playlist-plus" size="16" />
        <span>{{ t('player.play_next', undefined, 'Play next') }}</span>
      </button>
      <button type="button" class="audioCtxItem" @click="menuSaveToPlaylist">
        <v-icon icon="mdi-heart-plus" size="16" />
        <span>{{ t('chat.save_to_playlist', undefined, 'Save to playlist') }}</span>
      </button>
      <button type="button" class="audioCtxItem" @click="menuCopyLink">
        <v-icon icon="mdi-link-variant" size="16" />
        <span>{{ t('player.copy_link', undefined, 'Copy link') }}</span>
      </button>
    </div>
  </Teleport>
</template>

<style scoped>
.audioPlayer {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto;
  align-items: center;
  gap: 10px;
  min-width: 0;
  max-width: 100%;
  width: min(300px, 100%);
  min-height: 46px;
  /* Contains the metadata probe and keeps a long file name from spilling
     past the card: every child below either clips itself or can shrink. */
  position: relative;
  overflow: hidden;
}

.audioArt {
  position: relative;
  width: 44px;
  height: 44px;
  padding: 0;
  margin: 0;
  border: 0;
  border-radius: 50%;
  overflow: hidden;
  cursor: pointer;
  background: var(--surface-soft);
  color: #fff;
  display: block;
  outline: 0;
}

.audioArt:disabled {
  cursor: default;
}

.audioArtImg {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}

.audioArtPlaceholder {
  display: grid;
  place-items: center;
  /* BUG8b: the play circle takes the LIVE theme accent — a single source,
     var(--accent) (inline on <html> via theme.ts applyTheme, beating the
     :root fallback). The solid background-color is the fallback if color-mix
     is unsupported; the gradient derives its dark stop from the same live
     var, never from a static blue hex. */
  background-color: var(--accent);
  background: linear-gradient(135deg, var(--accent), color-mix(in srgb, var(--accent) 78%, black));
  color: #fff;
}

.audioArtDim {
  position: absolute;
  inset: 0;
  background: rgba(9, 13, 22, 0.35);
  transition: background 140ms ease;
}

.audioArt:hover .audioArtDim {
  background: rgba(9, 13, 22, 0.22);
}

.audioArtToggle {
  position: absolute;
  inset: 0;
  display: grid;
  place-items: center;
  color: #fff;
  text-shadow: 0 2px 10px rgba(0, 0, 0, 0.45);
  opacity: 0.95;
  transition: transform 120ms ease, opacity 120ms ease;
}

.audioArt:hover .audioArtToggle {
  transform: scale(1.08);
}

.audioArt:active .audioArtToggle {
  transform: scale(0.94);
  opacity: 0.85;
}

.audioArt:disabled .audioArtToggle,
.audioArt:disabled .audioArtDim {
  opacity: 0.5;
}

.audioBody {
  display: grid;
  gap: 5px;
  min-width: 0;
  overflow: hidden;
}

.audioMeta {
  display: grid;
  gap: 1px;
  min-width: 0;
  overflow: hidden;
}

.audioTitle {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--text);
  white-space: nowrap;
  min-width: 0;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
}

.audioArtist {
  font-size: 11.5px;
  color: var(--text-muted);
  white-space: nowrap;
  min-width: 0;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
}

.audioErrorText {
  color: #ef4444;
}

.audioLine {
  position: relative;
  height: 6px;
  background: color-mix(in srgb, currentColor 22%, transparent);
  cursor: pointer;
  border-radius: 999px;
}

.audioLine.pending {
  cursor: default;
}

.audioLineValue {
  position: absolute;
  inset: 0 auto 0 0;
  background: currentColor;
  border-radius: 999px;
}

.audioTime {
  font-size: 11.5px;
  color: var(--text-muted);
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}

.audioSide {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  min-width: 0;
}

.audioLine.wave {
  height: 28px;
  background: transparent;
  border-radius: 8px;
}

.audioWave {
  position: absolute;
  inset: 0 8px 0 0;
  display: flex;
  align-items: center;
  gap: 1.5px;
  overflow: hidden;
}

.audioWaveBar {
  flex: 1 1 0;
  min-width: 1px;
  border-radius: 2px;
  background: color-mix(in srgb, currentColor 35%, transparent);
  transition: background 90ms linear;
}

.audioWaveBar.played {
  background: currentColor;
}

/* Voice notes sit on the accent-colored bubble: dark bars would vanish, so
   unplayed bars are translucent white and played bars solid white (TG-style). */
.audioPlayer.voice .audioWaveBar {
  background: rgba(255, 255, 255, 0.45);
}

.audioPlayer.voice .audioWaveBar.played {
  background: #fff;
}

.audioProbe {
  position: absolute;
  width: 0;
  height: 0;
  overflow: hidden;
  opacity: 0;
  pointer-events: none;
}

.audioPlayer.error .audioLineValue {
  background: #ef4444;
}

.roundPlayer {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  padding: 6px 4px 4px;
  min-width: 0;
  --round-size: 240px;
}

.roundArt {
  position: relative;
  width: var(--round-size);
  height: var(--round-size);
  max-width: 100%;
  aspect-ratio: 1;
  padding: 0;
  margin: 0;
  border: 0;
  border-radius: 50%;
  cursor: pointer;
  display: block;
  outline: 0;
  /* BUG8b: progress ring takes the live theme accent. */
  background: conic-gradient(var(--accent) var(--ring, 0deg), var(--border-strong) 0deg);
}

.roundArt:disabled {
  cursor: default;
  opacity: 0.6;
}

.roundArtImg {
  position: absolute;
  left: 7px;
  top: 7px;
  width: calc(100% - 14px);
  height: calc(100% - 14px);
  border-radius: 50%;
  object-fit: cover;
  display: block;
}

.roundArtDisc {
  position: absolute;
  inset: 7px;
  border-radius: 50%;
  /* BUG8b: same live-accent source as .audioArtPlaceholder. */
  background-color: var(--accent);
  background: linear-gradient(135deg, var(--accent), color-mix(in srgb, var(--accent) 78%, black));
}

.roundArtToggle {
  position: absolute;
  inset: 0;
  display: grid;
  place-items: center;
  color: #fff;
  text-shadow: 0 2px 10px rgba(0, 0, 0, 0.45);
  opacity: 0.96;
  transition: transform 120ms ease, opacity 120ms ease;
}

.roundArt:hover:not(:disabled) .roundArtToggle {
  transform: scale(1.06);
}

.roundArt:active:not(:disabled) .roundArtToggle {
  transform: scale(0.94);
  opacity: 0.85;
}

.roundMeta {
  display: grid;
  gap: 1px;
  justify-items: center;
  min-width: 0;
  max-width: 100%;
}

@media (max-width: 560px) {
  .roundPlayer { --round-size: min(240px, 64vw); }
}

.roundTime {
  font-size: 12px;
  color: var(--text-muted);
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}

.roundErrorText {
  color: #ef4444;
}

.roundPlayer.error .roundArt {
  background: conic-gradient(#ef4444 var(--ring, 0deg), var(--border-strong) 0deg);
}

.audioCtxOverlay {
  position: fixed;
  inset: 0;
  z-index: 1090;
}

.audioCtxMenu {
  position: fixed;
  z-index: 1091;
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 208px;
  padding: 6px;
  background: var(--surface-strong);
  color: var(--text);
  border: 1px solid var(--border);
  border-radius: 14px;
  box-shadow: var(--shadow-card);
  backdrop-filter: blur(16px);
}

.audioCtxItem {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  padding: 9px 10px;
  border: 0;
  border-radius: 10px;
  background: transparent;
  color: var(--text);
  font-size: 13.5px;
  text-align: left;
  cursor: pointer;
  transition: background 120ms ease;
}

.audioCtxItem:hover {
  background: var(--surface-soft-hover, var(--surface-soft));
}
</style>

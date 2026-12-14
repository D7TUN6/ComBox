<script setup lang="ts">
import type { PendingFile } from '../../models/chat'
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useI18n } from '../../i18n/i18n'

const props = defineProps<{
  item: PendingFile
}>()

const emit = defineEmits<{
  remove: [id: string]
}>()

const { t } = useI18n()

const previewUrl = ref('')
const isVideo = computed(() => props.item.file.type.startsWith('video/'))
const isImage = computed(() => props.item.file.type.startsWith('image/'))
// Voice notes are uploaded from a dedicated tile: no file-name row and no
// WEBM/OGG extension chip — the mic badge + percent is the whole tile.
const isVoice = computed(() => Boolean(props.item.meta?.voice))

function fileExt(name: string): string {
  const base = (name || '').trim()
  const idx = base.lastIndexOf('.')
  if (idx < 0) return ''
  const ext = base.slice(idx + 1).trim().toLowerCase()
  return ext && ext.length <= 8 ? ext : ''
}

const extLabel = computed(() => fileExt(props.item.file.name))

onMounted(() => {
  // Only create blob previews for media that we can actually render.
  if (isVideo.value || isImage.value) {
    previewUrl.value = URL.createObjectURL(props.item.file)
  }
})

onBeforeUnmount(() => {
  if (previewUrl.value) URL.revokeObjectURL(previewUrl.value)
})
</script>

<template>
  <div class="tile" :class="{ voice: isVoice }">
    <div class="tileMedia">
      <video v-if="previewUrl && isVideo" :src="previewUrl" muted playsinline preload="metadata" />
      <img v-else-if="previewUrl && isImage" :src="previewUrl" :alt="item.file.name" />
      <div v-else-if="isVoice" class="tileFile tileVoice">
        <v-icon icon="mdi-microphone" size="26" />
      </div>
      <div v-else class="tileFile">
        <v-icon icon="mdi-file-outline" size="28" />
        <div v-if="extLabel" class="tileExt">{{ extLabel }}</div>
      </div>
      <button type="button" class="tileRemove" :aria-label="t('common.remove', undefined, 'Remove')" @click="emit('remove', item.id)">
        <v-icon icon="mdi-close" size="16" />
      </button>
    </div>
    <div v-if="!isVoice" class="tileName" :title="item.file.name">{{ item.file.name }}</div>
    <div v-if="item.progress > 0" class="tileProgress">{{ item.progress }}%</div>
  </div>
</template>

<style scoped>
.tile {
  width: 86px;
  display: grid;
  gap: 4px;
}

.tileMedia {
  position: relative;
  width: 86px;
  height: 86px;
  border-radius: 6px;
  overflow: hidden;
  border: 1px solid var(--border);
  background: var(--surface-soft);
}

.tileMedia img,
.tileMedia video {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}

.tileFile {
  width: 100%;
  height: 100%;
  display: grid;
  place-items: center;
  color: var(--text-muted);
  background: var(--surface-soft);
  position: relative;
}

.tileVoice {
  color: #fff;
  background: linear-gradient(135deg, var(--accent), color-mix(in srgb, var(--accent) 78%, black));
}

.tileExt {
  position: absolute;
  bottom: 6px;
  left: 6px;
  padding: 2px 6px;
  border-radius: 999px;
  font-size: 10px;
  font-weight: 800;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  color: var(--text);
  background: var(--surface-strong);
  border: 1px solid var(--border);
}

.tileRemove {
  position: absolute;
  top: 2px;
  right: 2px;
  width: 22px;
  height: 22px;
  border: 0;
  border-radius: 0 6px 0 6px;
  background: rgba(9, 13, 22, 0.6);
  color: #fff;
  display: grid;
  place-items: center;
  cursor: pointer;
}

.tileName,
.tileProgress {
  font-size: 11px;
  line-height: 1.15;
  color: var(--text-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.tileProgress {
  font-size: 10px;
}
</style>

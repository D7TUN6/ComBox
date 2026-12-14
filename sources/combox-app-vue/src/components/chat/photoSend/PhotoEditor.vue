<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from '../../../i18n/i18n'
import { canvasToBlobFile, decodeImage, type DecodedImage } from './photoSendUtils'

const props = defineProps<{ file: File }>()
const emit = defineEmits<{
  done: [file: File]
  cancel: []
}>()

const { t } = useI18n()

type Tool = 'crop' | 'pen' | 'marker' | 'arrow' | 'rect' | 'ellipse' | 'text'
type DrawTool = 'pen' | 'marker' | 'arrow' | 'rect' | 'ellipse' | 'text'
type Corner = 'nw' | 'ne' | 'sw' | 'se'
type AspectID = 'free' | '1:1' | '4:3' | '16:9'
type Rect = { x: number; y: number; w: number; h: number }
type Point = { x: number; y: number }
type StrokeTool = 'pen' | 'marker' | 'arrow' | 'rect' | 'ellipse'

type DrawOp =
  | { type: 'crop'; rect: Rect }
  | { type: 'path'; points: Point[]; color: string; width: number; alpha: number }
  | { type: 'shape'; tool: 'arrow' | 'rect' | 'ellipse'; from: Point; to: Point; color: string; width: number }
  | { type: 'text'; point: Point; text: string; color: string; size: number }

const TOOLS: Tool[] = ['crop', 'pen', 'marker', 'arrow', 'rect', 'ellipse', 'text']
const DRAW_TOOLS: DrawTool[] = ['pen', 'marker', 'arrow', 'rect', 'ellipse', 'text']
const COLORS = ['#ff3b30', '#ff9500', '#ffcc00', '#34c759', '#32ade6', '#af52de', '#ffffff', '#000000']
const ASPECTS: AspectID[] = ['free', '1:1', '4:3', '16:9']
const CORNERS: Corner[] = ['nw', 'ne', 'sw', 'se']

/** Brush widths are CSS pixels on a ~1000px wide preview, scaled to the image. */
const BRUSH_REFERENCE_PX = 1000
const PEN_WIDTH = 4
const MARKER_WIDTH = 16
const MARKER_ALPHA = 0.4
const SHAPE_WIDTH = 4
const TEXT_BASE_PX = 32

const stageRef = ref<HTMLDivElement | null>(null)
const boxRef = ref<HTMLDivElement | null>(null)
const baseRef = ref<HTMLCanvasElement | null>(null)
const overlayRef = ref<HTMLCanvasElement | null>(null)
const textInputRef = ref<HTMLInputElement | null>(null)

const tool = ref<Tool | null>('crop')
const color = ref(COLORS[0])
const aspect = ref<AspectID>('free')
const ops = ref<DrawOp[]>([])
const redoStack = ref<DrawOp[]>([])
const cropRect = ref<Rect | null>(null)
const imgW = ref(0)
const imgH = ref(0)
const displaySize = ref({ width: 0, height: 0 })
const textPoint = ref<Point | null>(null)
const textDraft = ref('')
const textFontSize = ref(24)
const busy = ref(false)

const isDrawTool = computed(() => (tool.value ? (DRAW_TOOLS as string[]).includes(tool.value) : false))
const canUndo = computed(() => ops.value.length > 0 || redoStack.value.length > 0 || pendingCrop.value)
const canRedo = computed(() => redoStack.value.length > 0)

const pendingCrop = computed(() => {
  const rect = cropRect.value
  if (!rect || !imgW.value || !imgH.value) return false
  return !(rect.x < 1 && rect.y < 1 && Math.abs(rect.w - imgW.value) < 1.5 && Math.abs(rect.h - imgH.value) < 1.5)
})

const cropStyle = computed(() => {
  const rect = cropRect.value
  if (!rect || !imgW.value || !imgH.value) return {}
  return {
    left: `${(rect.x / imgW.value) * 100}%`,
    top: `${(rect.y / imgH.value) * 100}%`,
    width: `${(rect.w / imgW.value) * 100}%`,
    height: `${(rect.h / imgH.value) * 100}%`,
  }
})

const textStyle = computed(() => {
  const point = textPoint.value
  if (!point || !imgW.value || !imgH.value) return {}
  return {
    left: `${(point.x / imgW.value) * 100}%`,
    top: `${(point.y / imgH.value) * 100}%`,
    fontSize: `${textFontSize.value}px`,
    color: color.value,
  }
})

const boxStyle = computed(() => {
  const { width, height } = displaySize.value
  if (!width || !height) return { visibility: 'hidden' as const }
  return { width: `${width}px`, height: `${height}px` }
})

let baseCanvas: HTMLCanvasElement | null = null
let decoded: DecodedImage | null = null
const stateCache = new Map<number, HTMLCanvasElement>()
let stroke: { tool: StrokeTool; from: Point; points: Point[] } | null = null
let cropDrag: { corner: Corner | 'move'; startX: number; startY: number; rect: Rect } | null = null
let disposed = false

function toolIcon(name: Tool): string {
  switch (name) {
    case 'crop':
      return 'mdi-crop'
    case 'pen':
      return 'mdi-pencil-outline'
    case 'marker':
      return 'mdi-marker'
    case 'arrow':
      return 'mdi-arrow-top-right'
    case 'rect':
      return 'mdi-square-outline'
    case 'ellipse':
      return 'mdi-circle-outline'
    default:
      return 'mdi-format-text'
  }
}

function toolLabel(name: Tool): string {
  switch (name) {
    case 'crop':
      return t('chat.editor_tool_crop', undefined, 'Crop')
    case 'pen':
      return t('chat.editor_tool_pen', undefined, 'Pen')
    case 'marker':
      return t('chat.editor_tool_marker', undefined, 'Marker')
    case 'arrow':
      return t('chat.editor_tool_arrow', undefined, 'Arrow')
    case 'rect':
      return t('chat.editor_tool_rectangle', undefined, 'Rectangle')
    case 'ellipse':
      return t('chat.editor_tool_ellipse', undefined, 'Ellipse')
    default:
      return t('chat.editor_tool_text', undefined, 'Text')
  }
}

const titleText = computed(() => t('chat.editor_title', undefined, 'Edit photo'))
const cancelLabel = computed(() => t('chat.cancel', undefined, 'Cancel'))
const doneText = computed(() => t('chat.editor_done', undefined, 'Done'))
const undoText = computed(() => t('chat.editor_undo', undefined, 'Undo'))
const redoText = computed(() => t('chat.editor_redo', undefined, 'Redo'))
const colorText = computed(() => t('chat.editor_color', undefined, 'Color'))
const freeText = computed(() => t('chat.editor_aspect_free', undefined, 'Free'))

function aspectLabel(id: AspectID): string {
  return id === 'free' ? freeText.value : id
}

function aspectRatio(id: AspectID): number | null {
  if (id === '1:1') return 1
  if (id === '4:3') return 4 / 3
  if (id === '16:9') return 16 / 9
  return null
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function cloneCanvas(source: HTMLCanvasElement): HTMLCanvasElement | null {
  const canvas = document.createElement('canvas')
  canvas.width = source.width
  canvas.height = source.height
  const ctx = canvas.getContext('2d')
  if (!ctx) return null
  ctx.drawImage(source, 0, 0)
  return canvas
}

function drawArrow(ctx: CanvasRenderingContext2D, from: Point, to: Point, width: number, color: string) {
  const dx = to.x - from.x
  const dy = to.y - from.y
  const length = Math.hypot(dx, dy)
  if (length < 1) return
  const head = Math.max(width * 3.5, length * 0.22)
  const angle = Math.atan2(dy, dx)
  ctx.strokeStyle = color
  ctx.lineWidth = width
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'
  ctx.beginPath()
  ctx.moveTo(from.x, from.y)
  ctx.lineTo(to.x, to.y)
  ctx.stroke()
  ctx.beginPath()
  ctx.moveTo(to.x, to.y)
  ctx.lineTo(to.x - head * Math.cos(angle - Math.PI / 7), to.y - head * Math.sin(angle - Math.PI / 7))
  ctx.moveTo(to.x, to.y)
  ctx.lineTo(to.x - head * Math.cos(angle + Math.PI / 7), to.y - head * Math.sin(angle + Math.PI / 7))
  ctx.stroke()
}

function drawOp(ctx: CanvasRenderingContext2D, op: DrawOp) {
  ctx.save()
  if (op.type === 'path') {
    const first = op.points[0]
    if (first) {
      ctx.globalAlpha = op.alpha
      ctx.strokeStyle = op.color
      ctx.fillStyle = op.color
      ctx.lineWidth = op.width
      ctx.lineCap = 'round'
      ctx.lineJoin = 'round'
      ctx.beginPath()
      if (op.points.length === 1) {
        ctx.arc(first.x, first.y, Math.max(0.5, op.width / 2), 0, Math.PI * 2)
        ctx.fill()
      } else {
        ctx.moveTo(first.x, first.y)
        for (let index = 1; index < op.points.length; index += 1) {
          const point = op.points[index]
          ctx.lineTo(point.x, point.y)
        }
        ctx.stroke()
      }
    }
  } else if (op.type === 'shape') {
    ctx.strokeStyle = op.color
    ctx.lineWidth = op.width
    if (op.tool === 'rect') {
      ctx.strokeRect(
        Math.min(op.from.x, op.to.x),
        Math.min(op.from.y, op.to.y),
        Math.abs(op.to.x - op.from.x),
        Math.abs(op.to.y - op.from.y),
      )
    } else if (op.tool === 'ellipse') {
      ctx.beginPath()
      ctx.ellipse(
        (op.from.x + op.to.x) / 2,
        (op.from.y + op.to.y) / 2,
        Math.abs(op.to.x - op.from.x) / 2,
        Math.abs(op.to.y - op.from.y) / 2,
        0,
        0,
        Math.PI * 2,
      )
      ctx.stroke()
    } else {
      drawArrow(ctx, op.from, op.to, op.width, op.color)
    }
  } else if (op.type === 'text') {
    ctx.fillStyle = op.color
    ctx.font = `${op.size}px system-ui, -apple-system, "Segoe UI", Roboto, sans-serif`
    ctx.textBaseline = 'top'
    const measured = ctx.measureText(op.text).width
    const x = clamp(op.point.x, 0, Math.max(0, ctx.canvas.width - measured - 2))
    ctx.fillText(op.text, x, op.point.y)
  }
  ctx.restore()
}

function cropCanvasTo(source: HTMLCanvasElement, rect: Rect): HTMLCanvasElement | null {
  const x = clamp(Math.round(rect.x), 0, Math.max(0, source.width - 1))
  const y = clamp(Math.round(rect.y), 0, Math.max(0, source.height - 1))
  const w = clamp(Math.round(rect.w), 1, source.width - x)
  const h = clamp(Math.round(rect.h), 1, source.height - y)
  const canvas = document.createElement('canvas')
  canvas.width = w
  canvas.height = h
  const ctx = canvas.getContext('2d')
  if (!ctx) return null
  ctx.drawImage(source, -x, -y)
  return canvas
}

function stateAt(length: number): HTMLCanvasElement | null {
  const base = baseCanvas
  if (!base) return null
  if (length <= 0) return base
  const cached = stateCache.get(length)
  if (cached) return cached
  const previous = stateAt(length - 1)
  const op = ops.value[length - 1]
  if (!previous || !op) return previous
  let next: HTMLCanvasElement | null = null
  if (op.type === 'crop') {
    next = cropCanvasTo(previous, op.rect)
  } else {
    const clone = cloneCanvas(previous)
    if (clone) {
      const ctx = clone.getContext('2d')
      if (ctx) drawOp(ctx, op)
      next = clone
    }
  }
  if (next) stateCache.set(length, next)
  return next
}

function fit() {
  const stage = stageRef.value
  if (!stage || !imgW.value || !imgH.value) return
  const maxW = Math.max(1, stage.clientWidth - 32)
  const maxH = Math.max(1, stage.clientHeight - 32)
  const scale = Math.min(maxW / imgW.value, maxH / imgH.value)
  displaySize.value = { width: Math.max(1, Math.round(imgW.value * scale)), height: Math.max(1, Math.round(imgH.value * scale)) }
}

function syncCropRect() {
  if (tool.value !== 'crop') return
  cropRect.value = { x: 0, y: 0, w: imgW.value, h: imgH.value }
}

function render() {
  const canvas = baseRef.value
  const state = stateAt(ops.value.length)
  if (!canvas || !state) return
  if (canvas.width !== state.width) canvas.width = state.width
  if (canvas.height !== state.height) canvas.height = state.height
  const ctx = canvas.getContext('2d')
  if (ctx) {
    ctx.clearRect(0, 0, canvas.width, canvas.height)
    ctx.drawImage(state, 0, 0)
  }
  const overlay = overlayRef.value
  if (overlay) {
    if (overlay.width !== state.width) overlay.width = state.width
    if (overlay.height !== state.height) overlay.height = state.height
    overlay.getContext('2d')?.clearRect(0, 0, overlay.width, overlay.height)
  }
  imgW.value = state.width
  imgH.value = state.height
  syncCropRect()
  fit()
}

function brushWidth(base: number): number {
  if (!imgW.value) return base
  return Math.max(1, Math.round((base * imgW.value) / BRUSH_REFERENCE_PX))
}

function textSize(): number {
  if (!imgW.value) return TEXT_BASE_PX
  return Math.max(14, Math.round((TEXT_BASE_PX * imgW.value) / BRUSH_REFERENCE_PX))
}

function pushOp(op: DrawOp) {
  for (const key of Array.from(stateCache.keys())) {
    if (key >= ops.value.length) stateCache.delete(key)
  }
  ops.value = [...ops.value, op]
  redoStack.value = []
  render()
}

function hasPendingCrop(): boolean {
  return pendingCrop.value
}

function commitPendingCrop() {
  if (tool.value !== 'crop' || !hasPendingCrop() || !cropRect.value) return
  pushOp({ type: 'crop', rect: { ...cropRect.value } })
}

function undo() {
  if (busy.value) return
  if (tool.value === 'crop' && hasPendingCrop()) {
    syncCropRect()
    return
  }
  if (ops.value.length === 0) return
  const last = ops.value[ops.value.length - 1]
  ops.value = ops.value.slice(0, -1)
  redoStack.value = [...redoStack.value, last]
  render()
}

function redo() {
  if (busy.value || redoStack.value.length === 0) return
  if (tool.value === 'crop') syncCropRect()
  const next = redoStack.value[redoStack.value.length - 1]
  redoStack.value = redoStack.value.slice(0, -1)
  ops.value = [...ops.value, next]
  render()
}

function selectTool(next: Tool) {
  if (busy.value) return
  commitPendingCrop()
  cancelText()
  if (tool.value === next) {
    tool.value = null
    aspect.value = 'free'
    return
  }
  tool.value = next
  if (next === 'crop') {
    aspect.value = 'free'
    nextTick(syncCropRect)
  }
}

function applyAspect(id: AspectID) {
  aspect.value = id
  const ratio = aspectRatio(id)
  if (!ratio || !imgW.value || !imgH.value) return
  let w = imgW.value
  let h = w / ratio
  if (h > imgH.value) {
    h = imgH.value
    w = h * ratio
  }
  cropRect.value = { x: (imgW.value - w) / 2, y: (imgH.value - h) / 2, w, h }
}

function pointFromEvent(event: { clientX: number; clientY: number }): Point | null {
  const canvas = baseRef.value
  if (!canvas || !imgW.value || !imgH.value) return null
  const rect = canvas.getBoundingClientRect()
  if (!rect.width || !rect.height) return null
  return {
    x: clamp(((event.clientX - rect.left) / rect.width) * imgW.value, 0, imgW.value),
    y: clamp(((event.clientY - rect.top) / rect.height) * imgH.value, 0, imgH.value),
  }
}

function currentStrokeOp(): DrawOp | null {
  const current = stroke
  if (!current) return null
  if (current.tool === 'pen' || current.tool === 'marker') {
    return {
      type: 'path',
      points: current.points,
      color: color.value,
      width: brushWidth(current.tool === 'pen' ? PEN_WIDTH : MARKER_WIDTH),
      alpha: current.tool === 'marker' ? MARKER_ALPHA : 1,
    }
  }
  return {
    type: 'shape',
    tool: current.tool,
    from: current.from,
    to: current.points[current.points.length - 1],
    color: color.value,
    width: brushWidth(SHAPE_WIDTH),
  }
}

function drawStrokePreview() {
  const overlay = overlayRef.value
  const op = currentStrokeOp()
  if (!overlay || !op) return
  const ctx = overlay.getContext('2d')
  if (!ctx) return
  ctx.clearRect(0, 0, overlay.width, overlay.height)
  drawOp(ctx, op)
}

function releasePointer(event: PointerEvent) {
  try {
    boxRef.value?.releasePointerCapture(event.pointerId)
  } catch {
    // pointer capture is best effort
  }
}

function onBoxPointerDown(event: PointerEvent) {
  if (busy.value) return
  if (event.button !== 0 && event.pointerType === 'mouse') return
  const active = tool.value
  if (!active) return
  const point = pointFromEvent(event)
  if (!point) return
  if (active === 'text') {
    openTextInput(point)
    return
  }
  if (active === 'crop') return
  stroke = { tool: active, from: point, points: [point] }
  try {
    boxRef.value?.setPointerCapture(event.pointerId)
  } catch {
    // pointer capture is best effort
  }
  drawStrokePreview()
}

function onBoxPointerMove(event: PointerEvent) {
  if (!stroke) return
  const point = pointFromEvent(event)
  if (!point) return
  stroke.points.push(point)
  drawStrokePreview()
}

function onBoxPointerUp(event: PointerEvent) {
  if (!stroke) return
  const current = stroke
  stroke = null
  releasePointer(event)
  const overlay = overlayRef.value
  overlay?.getContext('2d')?.clearRect(0, 0, overlay.width, overlay.height)
  if (current.tool === 'pen' || current.tool === 'marker') {
    if (current.points.length === 0) return
    pushOp({
      type: 'path',
      points: current.points,
      color: color.value,
      width: brushWidth(current.tool === 'pen' ? PEN_WIDTH : MARKER_WIDTH),
      alpha: current.tool === 'marker' ? MARKER_ALPHA : 1,
    })
    return
  }
  const last = current.points[current.points.length - 1]
  if (Math.hypot(last.x - current.from.x, last.y - current.from.y) < 3) return
  pushOp({ type: 'shape', tool: current.tool, from: current.from, to: last, color: color.value, width: brushWidth(SHAPE_WIDTH) })
}

function minCropSize(): number {
  return Math.max(24, Math.round(Math.min(imgW.value, imgH.value) * 0.05))
}

function onCropDragStart(event: PointerEvent, corner: Corner | 'move') {
  if (busy.value || !cropRect.value) return
  const point = pointFromEvent(event)
  if (!point) return
  cropDrag = { corner, startX: point.x, startY: point.y, rect: { ...cropRect.value } }
  try {
    ;(event.currentTarget as HTMLElement | null)?.setPointerCapture?.(event.pointerId)
  } catch {
    // pointer capture is best effort
  }
}

function onCropDrag(event: PointerEvent) {
  const drag = cropDrag
  if (!drag) return
  const point = pointFromEvent(event)
  if (!point) return
  const start = drag.rect
  if (drag.corner === 'move') {
    cropRect.value = {
      ...start,
      x: clamp(start.x + (point.x - drag.startX), 0, Math.max(0, imgW.value - start.w)),
      y: clamp(start.y + (point.y - drag.startY), 0, Math.max(0, imgH.value - start.h)),
    }
    return
  }

  const movesLeft = drag.corner === 'nw' || drag.corner === 'sw'
  const movesTop = drag.corner === 'nw' || drag.corner === 'ne'
  const anchorX = movesLeft ? start.x + start.w : start.x
  const anchorY = movesTop ? start.y + start.h : start.y
  let w = Math.abs(point.x - anchorX)
  let h = Math.abs(point.y - anchorY)
  const ratio = aspectRatio(aspect.value)
  if (ratio) {
    const wDrive = Math.abs(w - start.w) / Math.max(1, start.w)
    const hDrive = Math.abs(h - start.h) / Math.max(1, start.h)
    if (wDrive >= hDrive) h = w / ratio
    else w = h * ratio
  }
  const maxW = movesLeft ? anchorX : imgW.value - anchorX
  const maxH = movesTop ? anchorY : imgH.value - anchorY
  const fitScale = Math.min(1, maxW / Math.max(1, w), maxH / Math.max(1, h))
  w *= fitScale
  h *= fitScale
  const min = minCropSize()
  if (w < min || h < min) return
  cropRect.value = {
    x: movesLeft ? anchorX - w : anchorX,
    y: movesTop ? anchorY - h : anchorY,
    w,
    h,
  }
}

function endCropDrag(event: PointerEvent) {
  if (!cropDrag) return
  cropDrag = null
  try {
    ;(event.currentTarget as HTMLElement | null)?.releasePointerCapture?.(event.pointerId)
  } catch {
    // pointer capture is best effort
  }
}

function openTextInput(point: Point) {
  textPoint.value = point
  textDraft.value = ''
  void nextTick(() => {
    const canvas = baseRef.value
    if (canvas && imgW.value) {
      textFontSize.value = Math.max(12, Math.round((textSize() * canvas.getBoundingClientRect().width) / imgW.value))
    }
    textInputRef.value?.focus()
  })
}

function cancelText() {
  textPoint.value = null
  textDraft.value = ''
}

function commitText() {
  const point = textPoint.value
  const text = textDraft.value
  textPoint.value = null
  textDraft.value = ''
  if (!point || !text.trim()) return
  pushOp({ type: 'text', point, text, color: color.value, size: textSize() })
}

function onColorInput(event: Event) {
  const value = (event.target as HTMLInputElement | null)?.value
  if (value) color.value = value
}

async function onDone() {
  if (busy.value) return
  if (textPoint.value) commitText()
  commitPendingCrop()
  const state = ops.value.length > 0 ? stateAt(ops.value.length) : null
  if (!state || state === baseCanvas) {
    emit('done', props.file)
    return
  }
  busy.value = true
  try {
    const file = await canvasToBlobFile(state, props.file)
    emit('done', file ?? props.file)
  } catch {
    // tainted canvas / encode failure: keep the unedited image
    emit('done', props.file)
  } finally {
    busy.value = false
  }
}

function onKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape') emit('cancel')
}

function releaseSource() {
  decoded?.close()
  decoded = null
  baseCanvas = null
  stateCache.clear()
}

async function loadFile() {
  releaseSource()
  ops.value = []
  redoStack.value = []
  cropRect.value = null
  cancelText()
  const file = props.file
  let next: DecodedImage
  try {
    next = await decodeImage(file)
  } catch {
    if (!disposed) emit('cancel')
    return
  }
  if (disposed) {
    next.close()
    return
  }
  const canvas = document.createElement('canvas')
  canvas.width = next.width
  canvas.height = next.height
  const ctx = canvas.getContext('2d')
  if (!ctx) {
    next.close()
    if (!disposed) emit('cancel')
    return
  }
  ctx.drawImage(next.source, 0, 0)
  decoded = next
  baseCanvas = canvas
  render()
}

watch(() => props.file, () => void loadFile(), { immediate: true })

onMounted(() => {
  window.addEventListener('resize', fit)
  window.addEventListener('keydown', onKeydown)
  if (baseCanvas) render()
})

onBeforeUnmount(() => {
  disposed = true
  window.removeEventListener('resize', fit)
  window.removeEventListener('keydown', onKeydown)
  releaseSource()
})
</script>

<template>
  <v-dialog :model-value="true" fullscreen scrim="black" persistent>
    <div class="edRoot" role="dialog" aria-modal="true" :aria-label="titleText">
      <div ref="stageRef" class="edStage">
        <div
          ref="boxRef"
          class="edBox"
          :class="{ activeDraw: isDrawTool, activeCrop: tool === 'crop', activeText: tool === 'text' }"
          :style="boxStyle"
          @pointerdown="onBoxPointerDown"
          @pointermove="onBoxPointerMove"
          @pointerup="onBoxPointerUp"
          @pointercancel="onBoxPointerUp"
        >
          <canvas ref="baseRef" class="edCanvas" />
          <canvas ref="overlayRef" class="edCanvas edOverlay" />

          <div
            v-if="tool === 'crop' && cropRect"
            class="edCrop"
            :style="cropStyle"
            @pointerdown.stop="onCropDragStart($event, 'move')"
            @pointermove="onCropDrag"
            @pointerup="endCropDrag"
            @pointercancel="endCropDrag"
          >
            <span
              v-for="corner in CORNERS"
              :key="corner"
              class="edHandle"
              :class="corner"
              @pointerdown.stop="onCropDragStart($event, corner)"
            />
          </div>

          <input
            v-if="textPoint"
            ref="textInputRef"
            v-model="textDraft"
            class="edTextInput"
            :style="textStyle"
            :placeholder="t('chat.editor_text_placeholder', undefined, 'Text')"
            :aria-label="t('chat.editor_tool_text', undefined, 'Text')"
            spellcheck="false"
            @keydown.enter.prevent="commitText"
            @keydown.esc.stop="cancelText"
            @blur="commitText"
          />
        </div>
      </div>

      <div class="edToolbar">
        <div class="edContext">
          <template v-if="tool === 'crop'">
            <button
              v-for="id in ASPECTS"
              :key="id"
              type="button"
              class="edChip"
              :class="{ active: aspect === id }"
              @click="applyAspect(id)"
            >
              {{ aspectLabel(id) }}
            </button>
          </template>

          <template v-else>
            <template v-if="isDrawTool">
              <button
                v-for="swatch in COLORS"
                :key="swatch"
                type="button"
                class="edSwatch"
                :class="{ active: color === swatch, outlined: swatch === '#ffffff' }"
                :style="{ background: swatch }"
                :aria-label="colorText"
                :title="colorText"
                @click="color = swatch"
              />
              <input
                type="color"
                class="edColorPick"
                :value="color"
                :aria-label="colorText"
                :title="colorText"
                @input="onColorInput"
              />
              <span class="edSpacer" />
            </template>

            <button
              type="button"
              class="edIconBtn"
              :disabled="!canUndo"
              :aria-label="undoText"
              :title="undoText"
              @click="undo"
            >
              <v-icon icon="mdi-undo" size="20" />
            </button>
            <button
              type="button"
              class="edIconBtn"
              :disabled="!canRedo"
              :aria-label="redoText"
              :title="redoText"
              @click="redo"
            >
              <v-icon icon="mdi-redo" size="20" />
            </button>
          </template>
        </div>

        <div class="edMain">
          <button type="button" class="edAction" @click="emit('cancel')">{{ cancelLabel }}</button>

          <div class="edTools">
            <button
              v-for="name in TOOLS"
              :key="name"
              type="button"
              class="edTool"
              :class="{ active: tool === name }"
              :aria-label="toolLabel(name)"
              :title="toolLabel(name)"
              @click="selectTool(name)"
            >
              <v-icon :icon="toolIcon(name)" size="18" />
            </button>
          </div>

          <button type="button" class="edAction edPrimary" :disabled="busy" @click="onDone">{{ doneText }}</button>
        </div>
      </div>
    </div>
  </v-dialog>
</template>

<style scoped>
.edRoot {
  height: 100%;
  width: 100%;
  display: flex;
  flex-direction: column;
  background: #000;
  color: #fff;
}

.edStage {
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: hidden;
  padding: 16px;
}

.edBox {
  position: relative;
  flex: 0 0 auto;
  touch-action: none;
  user-select: none;
  -webkit-user-select: none;
  cursor: crosshair;
}

.edBox.activeCrop {
  cursor: default;
}

.edBox.activeText {
  cursor: text;
}

.edCanvas {
  display: block;
  width: 100%;
  height: 100%;
  border-radius: 2px;
}

.edOverlay {
  position: absolute;
  inset: 0;
  pointer-events: none;
}

.edCrop {
  position: absolute;
  box-shadow: 0 0 0 9999px rgba(0, 0, 0, 0.55);
  border: 1px solid rgba(255, 255, 255, 0.9);
  cursor: move;
}

.edHandle {
  position: absolute;
  width: 26px;
  height: 26px;
  border: 3px solid #fff;
  border-radius: 4px;
}

.edHandle.nw {
  top: -6px;
  left: -6px;
  border-right: 0;
  border-bottom: 0;
  cursor: nwse-resize;
}

.edHandle.ne {
  top: -6px;
  right: -6px;
  border-left: 0;
  border-bottom: 0;
  cursor: nesw-resize;
}

.edHandle.sw {
  bottom: -6px;
  left: -6px;
  border-right: 0;
  border-top: 0;
  cursor: nesw-resize;
}

.edHandle.se {
  bottom: -6px;
  right: -6px;
  border-left: 0;
  border-top: 0;
  cursor: nwse-resize;
}

.edTextInput {
  position: absolute;
  min-width: 120px;
  max-width: 70vw;
  padding: 2px 6px;
  border: 1px dashed rgba(255, 255, 255, 0.85);
  border-radius: 4px;
  background: rgba(0, 0, 0, 0.35);
  font-family: inherit;
  font-weight: 700;
  line-height: 1.2;
  outline: 0;
}

.edToolbar {
  flex: 0 0 auto;
  display: grid;
  gap: 6px;
  padding: 8px 12px calc(10px + env(safe-area-inset-bottom));
  background: #17171a;
  border-top: 1px solid rgba(255, 255, 255, 0.08);
}

.edContext {
  display: flex;
  align-items: center;
  gap: 6px;
  min-height: 34px;
  overflow-x: auto;
}

.edSpacer {
  flex: 1 1 auto;
}

.edChip {
  border: 1px solid rgba(255, 255, 255, 0.18);
  background: transparent;
  color: rgba(255, 255, 255, 0.85);
  border-radius: 999px;
  padding: 5px 12px;
  font-size: 12.5px;
  font-weight: 700;
  cursor: pointer;
}

.edChip.active {
  background: var(--accent, #4a90d9);
  border-color: transparent;
  color: #fff;
}

.edSwatch {
  width: 24px;
  height: 24px;
  border: 0;
  border-radius: 50%;
  padding: 0;
  cursor: pointer;
  box-shadow: 0 0 0 1px rgba(0, 0, 0, 0.35);
}

.edSwatch.outlined {
  box-shadow: 0 0 0 1px rgba(255, 255, 255, 0.55);
}

.edSwatch.active {
  box-shadow: 0 0 0 2px #17171a, 0 0 0 4px #fff;
}

.edColorPick {
  width: 26px;
  height: 26px;
  padding: 0;
  border: 0;
  background: transparent;
  cursor: pointer;
}

.edIconBtn {
  width: 34px;
  height: 34px;
  border: 0;
  border-radius: 10px;
  background: rgba(255, 255, 255, 0.08);
  color: #fff;
  display: grid;
  place-items: center;
  cursor: pointer;
}

.edIconBtn:disabled {
  opacity: 0.35;
  cursor: default;
}

.edMain {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.edTools {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  flex-wrap: wrap;
}

.edTool {
  width: 34px;
  height: 34px;
  border: 0;
  border-radius: 10px;
  background: transparent;
  color: rgba(255, 255, 255, 0.82);
  display: grid;
  place-items: center;
  cursor: pointer;
}

.edTool:hover {
  background: rgba(255, 255, 255, 0.1);
}

.edTool.active {
  background: var(--accent, #4a90d9);
  color: #fff;
}

.edAction {
  border: 0;
  background: transparent;
  color: var(--accent, #4a90d9);
  font-size: 14px;
  font-weight: 700;
  padding: 8px 10px;
  border-radius: 999px;
  cursor: pointer;
  white-space: nowrap;
}

.edAction:disabled {
  opacity: 0.5;
  cursor: default;
}

.edPrimary {
  background: var(--accent, #4a90d9);
  color: #fff;
  padding: 8px 18px;
}

.edPrimary:hover:not(:disabled) {
  background: var(--accent-strong, #2563eb);
}
</style>

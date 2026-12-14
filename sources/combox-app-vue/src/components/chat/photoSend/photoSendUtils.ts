import type { PendingFile } from '../../../models/chat'

export type PhotoSendItem = { id: string; file: File }

export type PhotoSendCommit = { id: string; file: File; asDocument: boolean }

export type PendingUploadPlan = { file: File; kind?: 'file'; isClientCompressed: boolean }

export type ImageSize = { width: number; height: number }

/** Telegram-style photo pipeline: never grow the longest edge past this. */
export const MAX_IMAGE_EDGE_PX = 1280
export const JPEG_QUALITY = 0.85
export const SEND_AS_DOCUMENT_STORAGE_KEY = 'combox_send_images_as_document'

/** Formats we hand over untouched: re-encoding them would break animation/vector content. */
const NO_REENCODE_MIMES = new Set(['image/gif', 'image/svg+xml'])

export function isImageFile(file: File): boolean {
  const mime = (file.type || '').toLowerCase().trim()
  if (mime.startsWith('image/')) return true
  if (mime) return false
  return /\.(png|jpe?g|gif|webp|bmp|avif|heic|heif)$/i.test(file.name || '')
}

function isJpegSource(file: File): boolean {
  const mime = (file.type || '').toLowerCase().trim()
  if (mime === 'image/jpeg' || mime === 'image/jpg') return true
  return !mime && /\.jpe?g$/i.test(file.name || '')
}

export type DecodedImage = {
  source: CanvasImageSource
  width: number
  height: number
  close: () => void
}

export async function decodeImage(file: File): Promise<DecodedImage> {
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(file)
      if (bitmap.width > 0 && bitmap.height > 0) {
        return { source: bitmap, width: bitmap.width, height: bitmap.height, close: () => bitmap.close() }
      }
      bitmap.close()
    } catch {
      // fall through to <img> decoding (e.g. exotic codecs)
    }
  }

  const url = URL.createObjectURL(file)
  try {
    const image = new Image()
    image.decoding = 'async'
    image.src = url
    await image.decode()
    if (!image.naturalWidth || !image.naturalHeight) throw new Error('image_decode_failed')
    const source = image
    return {
      source,
      width: source.naturalWidth,
      height: source.naturalHeight,
      close: () => {
        URL.revokeObjectURL(url)
        source.src = ''
      },
    }
  } catch (error) {
    URL.revokeObjectURL(url)
    throw error
  }
}

/** Header-only read: enough for the dialog meta row, no full decode. */
export function loadImageDimensions(file: File): Promise<ImageSize | null> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file)
    const image = new Image()
    const finish = (size: ImageSize | null) => {
      URL.revokeObjectURL(url)
      resolve(size)
    }
    image.onload = () => finish({ width: image.naturalWidth, height: image.naturalHeight })
    image.onerror = () => finish(null)
    image.src = url
  })
}

function canvasToBlob(canvas: HTMLCanvasElement, type: string, quality?: number): Promise<Blob | null> {
  return new Promise((resolve) => canvas.toBlob((blob) => resolve(blob), type, quality))
}

export function withExtension(name: string, extension: string): string {
  const base = (name || '').replace(/\.[^./\\]+$/, '').trim()
  return `${base || 'image'}${extension}`
}

function canvasHasTransparency(canvas: HTMLCanvasElement): boolean {
  const ctx = canvas.getContext('2d')
  if (!ctx) return false
  try {
    const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height)
    for (let index = 3; index < data.length; index += 4) {
      if (data[index] < 255) return true
    }
  } catch {
    // tainted canvas (SVG with external refs): assume no usable alpha
    return false
  }
  return false
}

function drawScaled(source: DecodedImage, width: number, height: number): HTMLCanvasElement | null {
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d')
  if (!ctx) return null
  ctx.imageSmoothingEnabled = true
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(source.source, 0, 0, width, height)
  return canvas
}

/**
 * Telegram-style client compression: longest edge <= 1280, JPEG quality 0.85.
 * PNG stays PNG when the re-encode does not grow the file or when the pixels
 * carry alpha; anything that would grow the upload is left untouched.
 */
export async function compressImageForUpload(file: File): Promise<{ file: File; compressed: boolean }> {
  if (!isImageFile(file)) return { file, compressed: false }
  const mime = (file.type || '').toLowerCase().trim()
  if (NO_REENCODE_MIMES.has(mime)) return { file, compressed: false }

  let decoded: DecodedImage
  try {
    decoded = await decodeImage(file)
  } catch {
    return { file, compressed: false }
  }

  try {
    const scale = Math.min(1, MAX_IMAGE_EDGE_PX / Math.max(decoded.width, decoded.height))
    const width = Math.max(1, Math.round(decoded.width * scale))
    const height = Math.max(1, Math.round(decoded.height * scale))
    const canvas = drawScaled(decoded, width, height)
    if (!canvas) return { file, compressed: false }

    const sourceIsPng = mime === 'image/png'
    const alpha = canvasHasTransparency(canvas)
    let pngBlob: Blob | null = null
    if (alpha || sourceIsPng) pngBlob = await canvasToBlob(canvas, 'image/png')

    if (alpha) {
      if (!pngBlob || pngBlob.size >= file.size) return { file, compressed: false }
      return {
        file: new File([pngBlob], withExtension(file.name, '.png'), { type: 'image/png', lastModified: file.lastModified }),
        compressed: true,
      }
    }

    const jpegBlob = await canvasToBlob(canvas, 'image/jpeg', JPEG_QUALITY)

    if (sourceIsPng) {
      if (pngBlob && pngBlob.size <= file.size) {
        return {
          file: new File([pngBlob], withExtension(file.name, '.png'), { type: 'image/png', lastModified: file.lastModified }),
          compressed: true,
        }
      }
      if (!jpegBlob || jpegBlob.size >= file.size) return { file, compressed: false }
    } else if (!jpegBlob || jpegBlob.size >= file.size) {
      return { file, compressed: false }
    }

    return {
      file: new File([jpegBlob], withExtension(file.name, '.jpg'), { type: 'image/jpeg', lastModified: file.lastModified }),
      compressed: true,
    }
  } catch {
    return { file, compressed: false }
  } finally {
    decoded.close()
  }
}

/**
 * Single choke point used by both upload loops: `kind='file'` uploads keep the
 * original bytes, everything else goes through the compression pipeline.
 */
export async function resolvePendingUpload(pending: PendingFile): Promise<PendingUploadPlan> {
  if (pending.asDocument) return { file: pending.file, kind: 'file', isClientCompressed: false }
  if (!isImageFile(pending.file)) return { file: pending.file, isClientCompressed: false }
  const result = await compressImageForUpload(pending.file)
  return { file: result.file, isClientCompressed: result.compressed }
}

/** Flattens an edited canvas back into a File, keeping the source format family. */
export async function canvasToBlobFile(canvas: HTMLCanvasElement, source: File): Promise<File | null> {
  const jpeg = isJpegSource(source)
  const type = jpeg ? 'image/jpeg' : 'image/png'
  const blob = await canvasToBlob(canvas, type, jpeg ? 0.92 : undefined)
  if (!blob) return null
  return new File([blob], withExtension(source.name, jpeg ? '.jpg' : '.png'), {
    type,
    lastModified: source.lastModified,
  })
}

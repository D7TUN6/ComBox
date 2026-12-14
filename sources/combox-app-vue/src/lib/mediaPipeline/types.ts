import type { MediaAttachment } from 'combox-api'

export type MediaUploadProtocol = 'multipart-legacy' | 'hls-session'

export type MediaUploadInput = {
  file: File
  onProgress?: (percent: number) => void
  /** Force the attachment kind instead of deriving it from the mime type. */
  kind?: 'file'
  /** The bytes were already resized/re-encoded on the client. */
  isClientCompressed?: boolean
}

export type MediaUploadResult = {
  attachment: MediaAttachment
  url: string
  previewUrl?: string
  protocol: MediaUploadProtocol
}

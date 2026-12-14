export type OggOpusWriterOptions = {
  preSkip?: number
  serial?: number
  vendor?: string
  pageSamples?: number
}

type OggPacket = {
  bytes: Uint8Array
  samples: number
}

type OggPage = {
  laces: number[]
  data: Uint8Array
  granule: number
  continued: boolean
}

const OGG_SAMPLE_RATE = 48000
const OGG_MAX_LACES = 255
const PAGE_FLAG_CONTINUED = 0x01
const PAGE_FLAG_BOS = 0x02
const PAGE_FLAG_EOS = 0x04
const DEFAULT_PAGE_SAMPLES = OGG_SAMPLE_RATE

let crcTable: Uint32Array | null = null

function crcTableFor(): Uint32Array {
  if (!crcTable) {
    const table = new Uint32Array(256)
    for (let index = 0; index < 256; index += 1) {
      let value = index << 24
      for (let bit = 0; bit < 8; bit += 1) {
        value = value & 0x80000000 ? ((value << 1) ^ 0x04c11db7) : value << 1
      }
      table[index] = value >>> 0
    }
    crcTable = table
  }
  return crcTable
}

function crc32(bytes: Uint8Array): number {
  const table = crcTableFor()
  let crc = 0
  for (let index = 0; index < bytes.length; index += 1) {
    crc = ((crc << 8) ^ table[((crc >>> 24) ^ bytes[index]) & 0xff]) >>> 0
  }
  return crc
}

function ascii(text: string): Uint8Array {
  const bytes = new Uint8Array(text.length)
  for (let index = 0; index < text.length; index += 1) {
    bytes[index] = text.charCodeAt(index) & 0xff
  }
  return bytes
}

function concatBytes(chunks: Uint8Array[]): Uint8Array<ArrayBuffer> {
  let total = 0
  for (const chunk of chunks) total += chunk.length
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.length
  }
  return out
}

function lacing(size: number): number[] {
  const laces: number[] = []
  let remaining = size
  while (remaining >= OGG_MAX_LACES) {
    laces.push(OGG_MAX_LACES)
    remaining -= OGG_MAX_LACES
  }
  laces.push(remaining)
  return laces
}

function frameSamples(config: number): number {
  if (config <= 11) return [480, 960, 1920, 2880][config & 3]
  if (config <= 15) return (config & 1) === 0 ? 480 : 960
  return [120, 240, 480, 960][(config - 16) & 3]
}

export function opusPacketSamples(bytes: Uint8Array): number {
  if (bytes.length === 0) return 0
  const toc = bytes[0]
  const code = toc & 3
  const frame = frameSamples(toc >> 3)
  if (code === 0) return frame
  if (code === 3) {
    if (bytes.length < 2) return frame
    const count = bytes[1] & 0x3f
    if (count > 0) return frame * count
    return frame
  }
  return frame * 2
}

function opusHead(preSkip: number): Uint8Array {
  const head = new Uint8Array(19)
  head.set(ascii('OpusHead'), 0)
  head[8] = 1
  head[9] = 1
  head[10] = preSkip & 0xff
  head[11] = (preSkip >> 8) & 0xff
  new DataView(head.buffer).setUint32(12, OGG_SAMPLE_RATE, true)
  return head
}

function opusTags(vendor: string): Uint8Array {
  const magic = ascii('OpusTags')
  const name = new TextEncoder().encode(vendor)
  const tags = new Uint8Array(magic.length + 4 + name.length + 4)
  const view = new DataView(tags.buffer)
  tags.set(magic, 0)
  view.setUint32(magic.length, name.length, true)
  tags.set(name, magic.length + 4)
  view.setUint32(magic.length + 4 + name.length, 0, true)
  return tags
}

function serialisePage(page: OggPage, index: number, total: number, serial: number): Uint8Array {
  const header = new Uint8Array(27 + page.laces.length)
  const view = new DataView(header.buffer)
  header.set(ascii('OggS'), 0)
  header[4] = 0
  let flags = page.continued ? PAGE_FLAG_CONTINUED : 0
  if (index === 0) flags |= PAGE_FLAG_BOS
  if (index === total - 1) flags |= PAGE_FLAG_EOS
  header[5] = flags
  view.setBigUint64(6, BigInt(page.granule), true)
  view.setUint32(14, serial, true)
  view.setUint32(18, index, true)
  view.setUint32(22, 0, true)
  header[26] = page.laces.length
  header.set(page.laces, 27)
  const out = new Uint8Array(header.length + page.data.length)
  out.set(header, 0)
  out.set(page.data, header.length)
  new DataView(out.buffer).setUint32(22, crc32(out), true)
  return out
}

function randomSerial(): number {
  const buf = new Uint32Array(1)
  crypto.getRandomValues(buf)
  return buf[0] >>> 0
}

export class OggOpusWriter {
  private readonly preSkip: number
  private readonly serial: number
  private readonly vendor: string
  private readonly pageSamples: number
  private readonly packets: OggPacket[] = []
  private granule = 0
  private result: Uint8Array<ArrayBuffer> | null = null

  constructor(options: OggOpusWriterOptions = {}) {
    this.preSkip = Math.max(0, Math.min(0xffff, Math.round(options.preSkip ?? 0)))
    this.serial = options.serial ?? randomSerial()
    this.vendor = options.vendor ?? 'combox'
    this.pageSamples = Math.max(1, Math.round(options.pageSamples ?? DEFAULT_PAGE_SAMPLES))
  }

  get sampleCount(): number {
    return this.granule
  }

  addPacket(bytes: Uint8Array, samples: number): void {
    if (this.result !== null) return
    const duration = Number.isFinite(samples) && samples > 0 ? Math.round(samples) : 0
    this.packets.push({ bytes, samples: duration })
    this.granule += duration
  }

  finish(): Uint8Array<ArrayBuffer> {
    if (this.result !== null) return this.result
    const pages: OggPage[] = []
    const head = opusHead(this.preSkip)
    pages.push({ laces: lacing(head.length), data: head, granule: 0, continued: false })
    const tags = opusTags(this.vendor)
    pages.push({ laces: lacing(tags.length), data: tags, granule: 0, continued: false })
    for (const page of this.audioPages()) pages.push(page)
    this.result = concatBytes(pages.map((page, index) => serialisePage(page, index, pages.length, this.serial)))
    return this.result
  }

  private audioPages(): OggPage[] {
    const pages: OggPage[] = []
    let laces: number[] = []
    let chunks: Uint8Array[] = []
    let continued = false
    let running = 0
    let pageStart = 0

    const flush = (): void => {
      if (laces.length === 0) return
      pages.push({ laces, data: concatBytes(chunks), granule: running, continued })
      laces = []
      chunks = []
      continued = false
      pageStart = running
    }

    for (const packet of this.packets) {
      const packetLaces = lacing(packet.bytes.length)
      let laceIndex = 0
      let byteIndex = 0
      while (laceIndex < packetLaces.length) {
        if (laces.length === OGG_MAX_LACES) flush()
        const take = Math.min(OGG_MAX_LACES - laces.length, packetLaces.length - laceIndex)
        let taken = 0
        for (let step = 0; step < take; step += 1) {
          laces.push(packetLaces[laceIndex + step])
          taken += packetLaces[laceIndex + step]
        }
        chunks.push(packet.bytes.subarray(byteIndex, byteIndex + taken))
        byteIndex += taken
        laceIndex += take
        if (laceIndex === packetLaces.length) {
          running += packet.samples
        } else {
          flush()
          continued = true
        }
      }
      if (running - pageStart >= this.pageSamples) flush()
    }
    flush()
    return pages
  }
}

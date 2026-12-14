#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'

import { OggOpusWriter, opusPacketSamples } from '../src/lib/oggOpus.ts'

const REF = '/tmp/ref.ogg'
const REF_HI = '/tmp/ref-hi.ogg'
const MUXED = '/tmp/muxed.ogg'
const MUXED_HI = '/tmp/muxed-hi.ogg'
const NO_GRANULE = 0xffffffffffffffffn

let passed = 0
let failed = 0

function pass(label) {
  passed += 1
  console.log(`PASS  ${label}`)
}

function fail(label, detail) {
  failed += 1
  console.log(`FAIL  ${label}${detail ? ` — ${detail}` : ''}`)
}

function check(condition, label, detail) {
  if (condition) pass(label)
  else fail(label, detail)
}

function checkEqual(actual, expected, label) {
  if (actual === expected) pass(label)
  else fail(label, `expected ${String(expected)}, got ${String(actual)}`)
}

function run(cmd, args) {
  const result = spawnSync(cmd, args, { encoding: 'utf8' })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`${cmd} exited with ${result.status}: ${(result.stderr || '').trim()}`)
  return result.stdout
}

function oggCrc32(bytes) {
  let crc = 0
  for (let index = 0; index < bytes.length; index += 1) {
    crc = (crc ^ (bytes[index] << 24)) >>> 0
    for (let bit = 0; bit < 8; bit += 1) {
      crc = crc & 0x80000000 ? (((crc << 1) ^ 0x04c11db7) >>> 0) : (crc << 1) >>> 0
    }
  }
  return crc >>> 0
}

function concat(chunks, total) {
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.length
  }
  return out
}

function bytesEqual(actual, wanted) {
  if (actual.length !== wanted.length) return false
  for (let pos = 0; pos < actual.length; pos += 1) {
    if (actual[pos] !== wanted[pos]) return false
  }
  return true
}

function ascii(bytes, start, end) {
  let text = ''
  for (let index = start; index < end; index += 1) text += String.fromCharCode(bytes[index])
  return text
}

function demux(buffer, label) {
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength)
  const pages = []
  const packets = []
  let openChunks = []
  let openLength = 0
  let offset = 0
  while (offset + 27 <= buffer.length) {
    if (buffer[offset] !== 0x4f || buffer[offset + 1] !== 0x67 || buffer[offset + 2] !== 0x67 || buffer[offset + 3] !== 0x53) {
      throw new Error(`${label}: missing OggS capture pattern at byte ${offset}`)
    }
    const version = buffer[offset + 4]
    const flags = buffer[offset + 5]
    const granule = view.getBigUint64(offset + 6, true)
    const serial = view.getUint32(offset + 14, true)
    const sequence = view.getUint32(offset + 18, true)
    const storedCrc = view.getUint32(offset + 22, true)
    const segmentCount = buffer[offset + 26]
    const lacingStart = offset + 27
    const bodyStart = lacingStart + segmentCount
    if (bodyStart > buffer.length) throw new Error(`${label}: truncated segment table on page ${sequence}`)
    const laces = Array.from(buffer.subarray(lacingStart, bodyStart))
    const bodyLength = laces.reduce((sum, lace) => sum + lace, 0)
    const pageEnd = bodyStart + bodyLength
    if (pageEnd > buffer.length) throw new Error(`${label}: truncated body on page ${sequence}`)
    const body = buffer.subarray(bodyStart, pageEnd)
    const crcBytes = Uint8Array.from(buffer.subarray(offset, pageEnd))
    crcBytes[22] = 0
    crcBytes[23] = 0
    crcBytes[24] = 0
    crcBytes[25] = 0
    const completed = []
    let position = 0
    for (const lace of laces) {
      openChunks.push(body.subarray(position, position + lace))
      openLength += lace
      position += lace
      if (lace < 255) {
        packets.push(concat(openChunks, openLength))
        completed.push(packets.length - 1)
        openChunks = []
        openLength = 0
      }
    }
    pages.push({
      version,
      flags,
      granule,
      serial,
      sequence,
      storedCrc,
      computedCrc: oggCrc32(crcBytes),
      laces,
      completed,
      openAfter: openLength,
      continued: (flags & 0x01) !== 0,
    })
    offset = pageEnd
  }
  if (offset !== buffer.length) throw new Error(`${label}: ${buffer.length - offset} trailing bytes after the last page`)
  if (openLength !== 0) throw new Error(`${label}: dangling incomplete packet at end of stream`)
  return { pages, packets }
}

function verifyStream(label, buffer, options) {
  const { pages, packets } = demux(buffer, label)
  check(pages.length >= 2, `${label}: ${pages.length} pages, ${packets.length} packets`)
  check(pages.every((page) => page.version === 0), `${label}: all page headers are version 0`)
  check(
    pages.every((page) => page.storedCrc === page.computedCrc),
    `${label}: CRC-32 recomputes for all ${pages.length} pages`,
  )
  check(
    pages.every((page, index) => page.sequence === index),
    `${label}: page sequence numbers are 0..${pages.length - 1}`,
  )
  check(
    (pages[0].flags & 0x02) !== 0 && (pages[0].flags & 0x01) === 0,
    `${label}: first page has BOS and no continuation flag`,
  )
  check((pages[pages.length - 1].flags & 0x04) !== 0, `${label}: last page has the EOS flag`)
  check(
    pages.slice(0, -1).every((page) => (page.flags & 0x04) === 0),
    `${label}: EOS appears only on the last page`,
  )
  check(
    pages.every((page, index) => index === 0 || page.continued === (pages[index - 1].openAfter > 0)),
    `${label}: continuation flags match packets split across pages`,
  )
  check(
    pages.every((page, index) => index === 0 || page.granule >= pages[index - 1].granule),
    `${label}: granule positions are non-decreasing`,
  )
  check(
    pages.every((page) => page.serial === pages[0].serial),
    `${label}: every page belongs to serial 0x${pages[0].serial.toString(16)}`,
  )
  const head = packets[0]
  const tags = packets[1]
  check(
    head && head.length === 19 && ascii(head, 0, 8) === 'OpusHead',
    `${label}: OpusHead ID header present`,
  )
  check(tags && ascii(tags, 0, 8) === 'OpusTags', `${label}: OpusTags comment header present`)
  if (tags && ascii(tags, 0, 8) === 'OpusTags') {
    const tagsView = new DataView(tags.buffer, tags.byteOffset, tags.byteLength)
    const vendorLength = tagsView.getUint32(8, true)
    check(12 + vendorLength + 4 <= tags.length, `${label}: OpusTags vendor/comment lengths fit inside the packet`)
  }
  if (head && head.length === 19) {
    checkEqual(head[8], 1, `${label}: OpusHead version is 1`)
    checkEqual(head[9], 1, `${label}: OpusHead channel count is 1`)
    if (options.preSkip !== undefined) {
      checkEqual(head[10] | (head[11] << 8), options.preSkip, `${label}: OpusHead pre-skip is ${options.preSkip}`)
    }
  }
  if (options.feeds) {
    const feeds = options.feeds
    let running = 0
    let mismatch = null
    for (const page of pages) {
      for (const packetIndex of page.completed) {
        if (packetIndex >= 2) {
          const delta = feeds[packetIndex - 2]
          if (delta === undefined) throw new Error(`${label}: page ${page.sequence} completes unknown packet ${packetIndex}`)
          running += delta
        }
      }
      if (page.granule !== BigInt(running)) {
        if (options.strictGranules || page.completed.length > 0 || page.granule !== NO_GRANULE) {
          mismatch = { page: page.sequence, expected: running, actual: page.granule.toString() }
        }
      }
    }
    check(mismatch === null, `${label}: every page granule equals the summed packet durations`, mismatch ? JSON.stringify(mismatch) : undefined)
    const total = feeds.reduce((sum, delta) => sum + delta, 0)
    checkEqual(Number(pages[pages.length - 1].granule), total, `${label}: final granule is ${total}`)
  }
  if (options.packets) {
    const expected = options.packets
    checkEqual(packets.length, expected.length, `${label}: packet count matches the reference stream`)
    let mismatchIndex = -1
    for (let index = 0; index < Math.min(packets.length, expected.length); index += 1) {
      if (index === 1) continue
      if (!bytesEqual(packets[index], expected[index])) {
        mismatchIndex = index
        break
      }
    }
    check(
      mismatchIndex === -1,
      `${label}: OpusHead and every audio packet are byte-identical to the reference (vendor tag excluded)`,
      mismatchIndex === -1 ? undefined : `packet ${mismatchIndex} differs`,
    )
  }
  if (options.expectLargePackets) {
    check(packets.some((packet) => packet.length > 255), `${label}: contains packets larger than 255 bytes (multi-lace lacing)`)
  }
  return { pages, packets }
}

function refDurationsAndCheck(label, ref) {
  const { pages, packets } = ref
  check(
    pages.every((page) => page.storedCrc === page.computedCrc),
    `${label}: reference page CRCs validate the test's independent CRC implementation`,
  )
  check((pages[0].flags & 0x02) !== 0, `${label}: reference first page has BOS`)
  check((pages[pages.length - 1].flags & 0x04) !== 0, `${label}: reference last page has EOS`)
  const durations = packets.slice(2).map((packet) => opusPacketSamples(packet))
  check(durations.length > 0, `${label}: reference contains at least one audio packet`)
  check(durations.every((value) => value > 0), `${label}: every reference audio packet reports a positive duration`)
  const lastIndex = packets.length - 1
  let running = 0
  let mismatches = []
  for (const page of pages) {
    const completesLast = page.completed.includes(lastIndex)
    for (const packetIndex of page.completed) {
      if (packetIndex >= 2) running += durations[packetIndex - 2]
    }
    if (completesLast) {
      const trimmed = running - Number(page.granule)
      check(
        trimmed >= 0 && trimmed <= durations[durations.length - 1],
        `${label}: reference final granule ${page.granule} trims only the encoder tail (${trimmed} of ${durations[durations.length - 1]} samples)`,
      )
    } else if (page.granule !== BigInt(running)) {
      mismatches.push(`page ${page.sequence}: granule ${page.granule} vs durations ${running}`)
    }
  }
  check(
    mismatches.length === 0,
    `${label}: reference page granules equal the summed per-packet durations from opusPacketSamples`,
    mismatches.join('; '),
  )
  return durations
}

function buildMux(label, sourceFile, targetFile, serial, options) {
  const sourceBuffer = fs.readFileSync(sourceFile)
  const ref = demux(sourceBuffer, `${label} reference`)
  const durations = refDurationsAndCheck(label, ref)
  const preSkip = ref.packets[0][10] | (ref.packets[0][11] << 8)
  const finalGranule = Number(ref.pages[ref.pages.length - 1].granule)
  const headSum = durations.slice(0, -1).reduce((sum, delta) => sum + delta, 0)
  const lastFeed = finalGranule - headSum
  check(
    lastFeed > 0 && lastFeed <= durations[durations.length - 1],
    `${label}: final packet granule delta ${lastFeed} fits its ${durations[durations.length - 1]}-sample duration`,
  )
  const feeds = [...durations.slice(0, -1), lastFeed]
  const writer = new OggOpusWriter({ preSkip, serial })
  for (let index = 0; index < ref.packets.length - 2; index += 1) {
    writer.addPacket(ref.packets[index + 2], feeds[index])
  }
  const output = writer.finish()
  fs.writeFileSync(targetFile, output)
  const muxed = verifyStream(`${label} muxed`, fs.readFileSync(targetFile), {
    preSkip,
    feeds,
    packets: ref.packets,
    strictGranules: true,
    expectLargePackets: options.expectLargePackets,
  })
  return { ref, muxed, preSkip, finalGranule, durations }
}

function decodeMd5(file) {
  const out = run('ffmpeg', ['-v', 'error', '-i', file, '-f', 'md5', '-'])
  const match = out.match(/MD5=([0-9a-fA-F]+)/)
  if (!match) throw new Error(`no md5 produced for ${file}: ${out.trim()}`)
  return match[1].toLowerCase()
}

function compareDecoded(label, sourceFile, muxedFile, expectedDuration) {
  const sourceMd5 = decodeMd5(sourceFile)
  const muxedMd5 = decodeMd5(muxedFile)
  console.log(`      md5 ${sourceFile}   = ${sourceMd5}`)
  console.log(`      md5 ${muxedFile} = ${muxedMd5}`)
  checkEqual(muxedMd5, sourceMd5, `${label}: decoded PCM md5 is identical for reference and muxed file`)
  const format = JSON.parse(run('ffprobe', ['-v', 'error', '-show_format', '-of', 'json', muxedFile]))
  const streams = JSON.parse(run('ffprobe', ['-v', 'error', '-show_streams', '-of', 'json', muxedFile]))
  check(
    String(format.format.format_name).includes('ogg'),
    `${label}: ffprobe reports ogg container (${format.format.format_name})`,
  )
  check(
    streams.streams.length === 1 && streams.streams[0].codec_name === 'opus',
    `${label}: ffprobe reports a single opus stream`,
  )
  const duration = Number(format.format.duration)
  check(
    Math.abs(duration - expectedDuration) < 0.05,
    `${label}: ffprobe duration ${duration}s is sane (expected ~${expectedDuration}s)`,
  )
}

function fakePacket(size, seed) {
  const bytes = new Uint8Array(size)
  for (let index = 0; index < size; index += 1) {
    bytes[index] = (seed * 131 + index * 17) & 0xff
  }
  return bytes
}

function opusHeadBytes(preSkip) {
  const head = new Uint8Array(19)
  const magic = 'OpusHead'
  for (let index = 0; index < magic.length; index += 1) head[index] = magic.charCodeAt(index)
  head[8] = 1
  head[9] = 1
  head[10] = preSkip & 0xff
  head[11] = (preSkip >> 8) & 0xff
  new DataView(head.buffer).setUint32(12, 48000, true)
  return head
}

function opusTagsBytes() {
  const magic = 'OpusTags'
  const vendor = 'combox'
  const tags = new Uint8Array(8 + 4 + vendor.length + 4)
  for (let index = 0; index < magic.length; index += 1) tags[index] = magic.charCodeAt(index)
  new DataView(tags.buffer).setUint32(8, vendor.length, true)
  for (let index = 0; index < vendor.length; index += 1) tags[12 + index] = vendor.charCodeAt(index)
  return tags
}

function unitTests() {
  checkEqual(opusPacketSamples(Uint8Array.of(0x00)), 480, 'opusPacketSamples: SILK NB 10 ms code 0 -> 480')
  checkEqual(opusPacketSamples(Uint8Array.of(0x18)), 2880, 'opusPacketSamples: SILK NB 60 ms code 0 -> 2880')
  checkEqual(opusPacketSamples(Uint8Array.of(0x80)), 120, 'opusPacketSamples: CELT NB 2.5 ms code 0 -> 120')
  checkEqual(opusPacketSamples(Uint8Array.of(0xf8)), 960, 'opusPacketSamples: CELT FB 20 ms code 0 -> 960')
  checkEqual(opusPacketSamples(Uint8Array.of(0xf9)), 1920, 'opusPacketSamples: CELT FB 20 ms code 1 (2 frames) -> 1920')
  checkEqual(opusPacketSamples(Uint8Array.of(0xfb, 0x03)), 2880, 'opusPacketSamples: code 3 with M=3 frames -> 2880')
  checkEqual(opusPacketSamples(Uint8Array.of(0x68)), 960, 'opusPacketSamples: Hybrid FB 20 ms -> 960')
}

function syntheticTests() {
  const writerA = new OggOpusWriter({ preSkip: 312, serial: 0x51525354, pageSamples: 1000000000 })
  const packetsA = []
  for (let index = 0; index < 200; index += 1) {
    const packet = fakePacket(500, index + 1)
    packetsA.push(packet)
    writerA.addPacket(packet, 960)
  }
  fs.writeFileSync('/tmp/muxed-synthetic-split.ogg', writerA.finish())
  const split = verifyStream('synthetic split', fs.readFileSync('/tmp/muxed-synthetic-split.ogg'), {
    preSkip: 312,
    feeds: new Array(200).fill(960),
    packets: [opusHeadBytes(312), opusTagsBytes(), ...packetsA],
    strictGranules: true,
    expectLargePackets: true,
  })
  check(
    split.pages.some((page) => page.continued),
    'synthetic split: at least one page continues a packet started on the previous page',
  )
  check(bytesEqual(split.packets[1], opusTagsBytes()), 'synthetic split: OpusTags matches an independent encoding of the vendor tag')

  const writerB = new OggOpusWriter({ preSkip: 0, serial: 0x61626364, pageSamples: 1000000000 })
  const big = fakePacket(70000, 999)
  writerB.addPacket(big, 4800)
  fs.writeFileSync('/tmp/muxed-synthetic-huge.ogg', writerB.finish())
  const huge = verifyStream('synthetic huge packet', fs.readFileSync('/tmp/muxed-synthetic-huge.ogg'), {
    preSkip: 0,
    feeds: [4800],
    packets: [opusHeadBytes(0), opusTagsBytes(), big],
    strictGranules: true,
    expectLargePackets: true,
  })
  checkEqual(huge.pages.length, 4, 'synthetic huge packet: head + tags + continuation page + final page')
  const middle = huge.pages[2]
  check(
    middle.completed.length === 0 && middle.granule === 0n,
    'synthetic huge packet: page without completed packets keeps granule 0',
  )
  checkEqual(huge.pages[0].completed.length, 1, 'synthetic huge packet: OpusHead alone on the BOS page')

  const writerC = new OggOpusWriter({ preSkip: 312, serial: 0x71727374 })
  const empty = writerC.finish()
  fs.writeFileSync('/tmp/muxed-synthetic-empty.ogg', empty)
  const emptyStream = demux(empty, 'synthetic empty')
  checkEqual(emptyStream.pages.length, 2, 'synthetic empty: header-only stream has exactly two pages')
  checkEqual(emptyStream.packets.length, 2, 'synthetic empty: header-only stream has exactly two packets')
  check((emptyStream.pages[0].flags & 0x02) !== 0, 'synthetic empty: first page has BOS')
  check((emptyStream.pages[1].flags & 0x04) !== 0, 'synthetic empty: second page has EOS')
  check(
    emptyStream.pages.every((page) => page.storedCrc === page.computedCrc),
    'synthetic empty: header pages carry valid CRCs',
  )
}

function main() {
  console.log('Ogg/Opus muxer test')

  unitTests()
  syntheticTests()

  console.log('generating reference files with ffmpeg ...')
  run('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2:sample_rate=48000', '-c:a', 'libopus', '-b:a', '64k', '-ac', '1', REF])
  run('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'anoisesrc=color=pink:duration=3:sample_rate=48000', '-c:a', 'libopus', '-b:a', '250k', '-ac', '1', REF_HI])

  console.log('re-muxing reference 1 (440 Hz sine, 64 kbps) ...')
  const first = buildMux('64k', REF, MUXED, 0x1234abcd, { expectLargePackets: true })
  compareDecoded('64k', REF, MUXED, 2)
  check(first.finalGranule > 0 && first.ref.pages.length >= 3, '64k: reference structure is usable')

  console.log('re-muxing reference 2 (pink noise, 250 kbps) ...')
  buildMux('250k', REF_HI, MUXED_HI, 0x55667788, { expectLargePackets: true })
  compareDecoded('250k', REF_HI, MUXED_HI, 3)

  console.log('')
  console.log(`${passed} passed, ${failed} failed`)
  if (failed > 0) {
    console.log('RESULT: FAIL')
    process.exit(1)
  }
  console.log('RESULT: PASS')
}

try {
  main()
} catch (error) {
  console.log('')
  console.log(`RESULT: FAIL — ${error instanceof Error ? error.stack || error.message : String(error)}`)
  process.exit(1)
}

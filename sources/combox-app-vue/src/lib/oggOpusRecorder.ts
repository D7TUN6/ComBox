import { OggOpusWriter, opusPacketSamples } from './oggOpus'

const SAMPLE_RATE = 48000
const BITRATE = 64000
const PRE_SKIP = 312
const FRAME_SAMPLES = 960
const WORKLET_NAME = 'combox-pcm-capture'
const WORKLET_SOURCE = `
class ComboxPcmCaptureProcessor extends AudioWorkletProcessor {
  process(inputs) {
    const channels = inputs[0]
    if (!channels || channels.length === 0 || !channels[0]) return true
    const frames = channels[0].length
    if (frames === 0) return true
    const out = new Float32Array(frames)
    for (let channel = 0; channel < channels.length; channel += 1) {
      const data = channels[channel]
      for (let index = 0; index < frames; index += 1) out[index] += data[index]
    }
    if (channels.length > 1) {
      const gain = 1 / channels.length
      for (let index = 0; index < frames; index += 1) out[index] *= gain
    }
    this.port.postMessage(out, [out.buffer])
    return true
  }
}
registerProcessor('${WORKLET_NAME}', ComboxPcmCaptureProcessor)
`

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value))
}

export class OggOpusRecorder {
  private context: AudioContext | null = null
  private source: MediaStreamAudioSourceNode | null = null
  private worklet: AudioWorkletNode | null = null
  private encoder: AudioEncoder | null = null
  private writer = new OggOpusWriter({ preSkip: PRE_SKIP })
  private flushPromise: Promise<void> | null = null
  private pending: Float32Array[] = []
  private pendingFrames = 0
  private samplesFed = 0
  private packetCount = 0
  private accepting = false
  private paused = false
  private closed = false
  private failure: Error | null = null

  static isSupported(): boolean {
    return typeof AudioEncoder !== 'undefined' && typeof AudioData !== 'undefined' && typeof AudioWorkletNode !== 'undefined'
  }

  async start(stream: MediaStream): Promise<void> {
    if (!OggOpusRecorder.isSupported()) throw new Error('opus_encoder_unsupported')
    const ContextCtor = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    if (!ContextCtor) throw new Error('audio_context_unsupported')
    let context: AudioContext
    try {
      context = new ContextCtor({ sampleRate: SAMPLE_RATE })
    } catch {
      throw new Error('audio_context_unsupported')
    }
    this.context = context
    try {
      if (!context.audioWorklet) throw new Error('audio_worklet_unsupported')
      if (context.state !== 'running') throw new Error('audio_context_suspended')
      const moduleUrl = URL.createObjectURL(new Blob([WORKLET_SOURCE], { type: 'text/javascript' }))
      try {
        await context.audioWorklet.addModule(moduleUrl)
      } finally {
        URL.revokeObjectURL(moduleUrl)
      }
      if (this.closed) throw new Error('opus_recorder_cancelled')
      const config: AudioEncoderConfig = { codec: 'opus', sampleRate: SAMPLE_RATE, numberOfChannels: 1, bitrate: BITRATE }
      const support = await AudioEncoder.isConfigSupported(config)
      if (this.closed) throw new Error('opus_recorder_cancelled')
      if (!support.supported) throw new Error('opus_encoder_unsupported')
      const encoder = new AudioEncoder({
        output: (chunk) => this.onOutput(chunk),
        error: (error) => this.onFailure(error),
      })
      encoder.configure(config)
      const source = context.createMediaStreamSource(stream)
      const worklet = new AudioWorkletNode(context, WORKLET_NAME)
      worklet.port.onmessage = (event: MessageEvent) => this.onFrame(event)
      source.connect(worklet)
      this.encoder = encoder
      this.source = source
      this.worklet = worklet
      this.accepting = true
    } catch (error) {
      this.close()
      throw error
    }
  }

  pause(): void {
    if (!this.accepting || this.paused) return
    this.flushPending()
    this.paused = true
  }

  resume(): void {
    if (!this.accepting || !this.paused) return
    this.paused = false
  }

  async finish(): Promise<Blob> {
    if (this.accepting) {
      this.flushPending()
      const encoder = this.encoder
      if (encoder) {
        try {
          const pending = encoder.flush()
          this.flushPromise = pending
          await pending
        } catch (error) {
          this.onFailure(error)
        }
        this.flushPromise = null
      }
      this.accepting = false
    }
    const packets = this.packetCount
    this.close()
    if (packets === 0) throw this.failure ?? new Error('opus_encode_failed')
    return new Blob([this.writer.finish()], { type: 'audio/ogg' })
  }

  cancel(): void {
    this.accepting = false
    this.paused = false
    this.pending = []
    this.pendingFrames = 0
    if (this.flushPromise) {
      this.flushPromise.catch(() => undefined)
      this.flushPromise = null
    }
    this.close()
  }

  private onFailure(error: unknown): void {
    if (this.failure === null) this.failure = toError(error)
  }

  private onFrame(event: MessageEvent): void {
    const data = event.data
    if (!this.accepting || this.paused || this.failure !== null) return
    if (!(data instanceof Float32Array)) return
    this.pending.push(data)
    this.pendingFrames += data.length
    while (this.pendingFrames >= FRAME_SAMPLES) this.encodeChunk(FRAME_SAMPLES)
  }

  private encodeChunk(size: number): void {
    const samples = this.takeSamples(size)
    if (samples.length === 0 || !this.encoder) return
    try {
      const timestamp = Math.round((this.samplesFed / SAMPLE_RATE) * 1000000)
      const audio = new AudioData({
        format: 'f32-planar',
        sampleRate: SAMPLE_RATE,
        numberOfFrames: samples.length,
        numberOfChannels: 1,
        timestamp,
        data: samples,
      })
      this.samplesFed += samples.length
      this.encoder.encode(audio)
      audio.close()
    } catch (error) {
      this.onFailure(error)
    }
  }

  private takeSamples(size: number): Float32Array<ArrayBuffer> {
    const out = new Float32Array(size)
    let offset = 0
    while (offset < size && this.pending.length > 0) {
      const head = this.pending[0]
      const remaining = size - offset
      if (head.length <= remaining) {
        out.set(head, offset)
        offset += head.length
        this.pending.shift()
      } else {
        out.set(head.subarray(0, remaining), offset)
        this.pending[0] = head.subarray(remaining)
        offset = size
      }
    }
    this.pendingFrames = Math.max(0, this.pendingFrames - size)
    return out
  }

  private flushPending(): void {
    while (this.pendingFrames > 0) {
      const size = Math.min(this.pendingFrames, FRAME_SAMPLES)
      this.encodeChunk(size)
    }
  }

  private onOutput(chunk: EncodedAudioChunk): void {
    if (!this.accepting) return
    try {
      const bytes = new Uint8Array(chunk.byteLength)
      chunk.copyTo(bytes)
      const samples = opusPacketSamples(bytes)
      if (samples <= 0) return
      this.writer.addPacket(bytes, samples)
      this.packetCount += 1
    } catch (error) {
      this.onFailure(error)
    }
  }

  private close(): void {
    this.closed = true
    const encoder = this.encoder
    this.encoder = null
    if (encoder) {
      try {
        if (encoder.state !== 'closed') encoder.close()
      } catch {
        // encoder already closed
      }
    }
    const worklet = this.worklet
    this.worklet = null
    if (worklet) {
      worklet.port.onmessage = null
      try {
        worklet.disconnect()
      } catch {
        // node already gone
      }
    }
    const source = this.source
    this.source = null
    if (source) {
      try {
        source.disconnect()
      } catch {
        // node already gone
      }
    }
    const context = this.context
    this.context = null
    if (context && context.state !== 'closed') void context.close().catch(() => undefined)
  }
}

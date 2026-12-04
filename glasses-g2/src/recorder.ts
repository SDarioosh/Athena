// Records from the G2's microphones into Athena, the way the watch and the Echo do:
// 30-second WAV chunks (16 kHz mono PCM16) to the hub's relay, numbered from 0 within one
// session, then `sessions/{id}/end` on Stop. The server's `"stop": true` (trailing silence or
// the session's maximum length) ends the recording like Stop does.
//
// Uploads are serial and retried with backoff while the error is worth retrying (no network,
// the hub or Athena down); a final 4xx drops that chunk and says why. Chunks wait in memory
// (the WebView has no file storage the Even app keeps), up to `maxQueued`; beyond that the
// recording stops rather than lose audio silently. Chunks still waiting when the Even app
// closes the WebView are lost (nothing in the WebView survives it).

import { BYTES_PER_SECOND, levelDb, wav } from './wav'
import type { Chunk, ChunkAnswer } from './hub'
import { HubError } from './hub'

export interface Uploads {
  uploadChunk(c: Chunk): Promise<ChunkAnswer>
  endSession(sessionId: string): Promise<void>
}

export interface Mic {
  open(): Promise<boolean>
  close(): Promise<void>
}

export type RecState = 'idle' | 'recording' | 'finishing'

export interface RecStatus {
  state: RecState
  kind: 'conversation' | 'note'
  sessionId: string | null
  seconds: number
  sent: number
  queued: number
  levelDb: number
  /** Why the recording stopped, or the last upload problem while it runs. */
  message: string | null
  /** The last recording reached Athena completely (all chunks and the end). */
  done: boolean
}

export interface RecorderOptions {
  device?: string
  chunkSeconds?: number
  maxQueued?: number
  /** Shortest tail worth sending on Stop. */
  minTailSeconds?: number
  now?: () => Date
  sleep?: (ms: number) => Promise<void>
  onStatus?: (s: RecStatus) => void
}

export class Recorder {
  private st: RecStatus = blank()
  private buf: Uint8Array[] = []
  private bufBytes = 0
  private sampleBytes = 0 // bytes of audio taken in this session
  private chunkStartBytes = 0
  private sequence = 0
  private startedAt = new Date(0)
  private queue: Chunk[] = []
  private pumping: Promise<void> | null = null
  private reason: string | null = null // why this recording stopped, when it was not Stop
  private readonly o: Required<Omit<RecorderOptions, 'onStatus'>> & Pick<RecorderOptions, 'onStatus'>

  constructor(
    private readonly hub: Uploads,
    private readonly mic: Mic,
    opts: RecorderOptions = {},
  ) {
    this.o = {
      device: opts.device ?? 'g2',
      chunkSeconds: opts.chunkSeconds ?? 30,
      maxQueued: opts.maxQueued ?? 40,
      minTailSeconds: opts.minTailSeconds ?? 0.5,
      now: opts.now ?? (() => new Date()),
      sleep: opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
      onStatus: opts.onStatus,
    }
  }

  get status(): RecStatus {
    return { ...this.st }
  }

  async start(kind: 'conversation' | 'note' = 'conversation'): Promise<boolean> {
    if (this.st.state !== 'idle') return false
    this.startedAt = this.o.now()
    this.st = { ...blank(), state: 'recording', kind, sessionId: sessionId(this.o.device, this.startedAt) }
    this.buf = []
    this.bufBytes = this.sampleBytes = this.chunkStartBytes = this.sequence = 0
    this.reason = null
    this.emit()
    let ok = false
    try {
      ok = await this.mic.open()
    } catch (e) {
      console.warn('mic open failed', e)
    }
    if (!ok) {
      this.st = { ...blank(), kind, message: "couldn't open the microphone" }
      this.emit()
      return false
    }
    return true
  }

  /** One frame of PCM16 LE mono 16 kHz from the bridge's audioEvent. */
  feed(pcm: Uint8Array): void {
    if (this.st.state !== 'recording' || pcm.length === 0) return
    const copy = pcm.slice() // the bridge may reuse its buffer
    this.buf.push(copy)
    this.bufBytes += copy.length
    this.sampleBytes += copy.length
    this.st.seconds = Math.floor(this.sampleBytes / BYTES_PER_SECOND)
    this.st.levelDb = levelDb(copy)
    if (this.bufBytes >= this.o.chunkSeconds * BYTES_PER_SECOND) this.cut()
    this.emit()
  }

  /** Stop: close the mic, send what's left, then end the session. Resolves when done. */
  async stop(reason: string | null = null): Promise<void> {
    if (this.st.state !== 'recording') return this.pumping ?? undefined
    this.st.state = 'finishing'
    if (reason) this.st.message = this.reason = reason
    this.emit()
    try {
      await this.mic.close()
    } catch (e) {
      console.warn('mic close failed', e)
    }
    if (this.bufBytes >= this.o.minTailSeconds * BYTES_PER_SECOND || (this.sequence === 0 && this.bufBytes > 0)) this.cut()
    this.buf = []
    this.bufBytes = 0
    this.kick()
    await this.pumping
    const id = this.st.sessionId
    let ended = this.sequence > 0 && this.queue.length === 0
    if (id && this.sequence > 0) {
      ended = (await this.withRetry(() => this.hub.endSession(id), 'saving')) && ended
    }
    this.st = { ...this.st, state: 'idle', queued: 0, done: ended && this.st.sent === this.sequence }
    if (this.sequence === 0 && !this.st.message) this.st.message = 'nothing recorded'
    this.emit()
  }

  // ---------------------------------------------------------------- internals
  private cut(): void {
    const pcm = new Uint8Array(this.bufBytes)
    let at = 0
    for (const b of this.buf) {
      pcm.set(b, at)
      at += b.length
    }
    const startMs = this.startedAt.getTime() + (this.chunkStartBytes / BYTES_PER_SECOND) * 1000
    this.queue.push({
      wav: wav(pcm),
      sessionId: this.st.sessionId!,
      sequence: this.sequence++,
      timestamp: new Date(startMs).toISOString(),
      device: this.o.device,
      kind: this.st.kind,
    })
    this.chunkStartBytes += pcm.length
    this.buf = []
    this.bufBytes = 0
    this.st.queued = this.queue.length
    if (this.queue.length > this.o.maxQueued && this.st.state === 'recording') {
      void this.stop("the hub isn't taking the audio: stopped to keep what's recorded")
    }
    this.kick()
  }

  private kick(): void {
    if (!this.pumping) {
      this.pumping = this.pump().finally(() => {
        this.pumping = null
      })
    }
  }

  private async pump(): Promise<void> {
    while (this.queue.length) {
      const c = this.queue[0]
      let answer: ChunkAnswer | null = null
      const ok = await this.withRetry(async () => {
        answer = await this.hub.uploadChunk(c)
      }, `part ${c.sequence + 1}`)
      this.queue.shift()
      if (ok) this.st.sent++
      this.st.queued = this.queue.length
      this.emit()
      const a = answer as ChunkAnswer | null
      if (a?.stop && this.st.state === 'recording') {
        void this.stop(a.reason ? `Athena stopped: ${humanReason(a.reason)}` : 'Athena stopped the recording')
      }
    }
  }

  /** True when `fn` succeeded; retries for as long as the error is worth retrying (backoff
   * up to 30 s), false on a final refusal. */
  private async withRetry(fn: () => Promise<void>, what: string): Promise<boolean> {
    let wait = 2000
    // Once it works, this call's own problem is forgotten; a stop reason stays.
    const before = this.st.message
    let mine: string | null = null
    for (let attempt = 0; ; attempt++) {
      try {
        await fn()
        if (mine !== null && this.st.message === mine) {
          this.st.message = this.reason ?? before
          this.emit()
        }
        return true
      } catch (e) {
        const err = e instanceof HubError ? e : new HubError(0, String(e))
        this.st.message = mine = `${what}: ${err.message}${err.retryable ? ', trying again' : ''}`
        this.emit()
        if (!err.retryable) return false
        await this.o.sleep(wait)
        wait = Math.min(wait * 2, 30000)
      }
    }
  }

  private emit(): void {
    this.o.onStatus?.(this.status)
  }
}

function blank(): RecStatus {
  return { state: 'idle', kind: 'conversation', sessionId: null, seconds: 0, sent: 0, queued: 0, levelDb: -90, message: null, done: false }
}

export function sessionId(device: string, at: Date): string {
  const stamp = at.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')
  const rand = Math.random().toString(36).slice(2, 8)
  return `${device}-${stamp}-${rand}` // [A-Za-z0-9._:-]{1,128}, the hub's SAFE_ID
}

function humanReason(r: string): string {
  if (r.includes('silence')) return 'silence'
  if (r.includes('max')) return 'longest recording reached'
  return r.replace(/_/g, ' ')
}

import { describe, expect, it } from 'vitest'
import { HubError, type Chunk, type ChunkAnswer } from '../src/hub'
import { Recorder, sessionId } from '../src/recorder'
import { BYTES_PER_SECOND, levelDb, wav } from '../src/wav'

class FakeHub {
  chunks: Chunk[] = []
  ended: string[] = []
  fail: (HubError | null)[] = []
  answer: ChunkAnswer = { ok: true, stop: false }
  async uploadChunk(c: Chunk): Promise<ChunkAnswer> {
    const f = this.fail.shift()
    if (f) throw f
    this.chunks.push(c)
    return this.answer
  }
  async endSession(id: string): Promise<void> {
    this.ended.push(id)
  }
}

class FakeMic {
  opened = 0
  closed = 0
  ok = true
  async open() {
    this.opened++
    return this.ok
  }
  async close() {
    this.closed++
  }
}

const T0 = new Date('2026-12-03T10:00:00Z')
const frame = (ms = 100, value = 1000) => {
  const n = (ms / 1000) * 16000
  const b = new Uint8Array(n * 2)
  const v = new DataView(b.buffer)
  for (let i = 0; i < n; i++) v.setInt16(i * 2, value, true)
  return b
}

function make(opts: Partial<ConstructorParameters<typeof Recorder>[2]> = {}) {
  const hub = new FakeHub()
  const mic = new FakeMic()
  const rec = new Recorder(hub, mic, { chunkSeconds: 1, now: () => T0, sleep: async () => {}, ...opts })
  return { hub, mic, rec }
}

const settle = () => new Promise((r) => setTimeout(r, 0))

describe('wav', () => {
  it('writes a 16 kHz mono PCM16 header the hub accepts', () => {
    const w = wav(new Uint8Array([1, 2, 3, 4]))
    const v = new DataView(w.buffer)
    expect(new TextDecoder().decode(w.slice(0, 4))).toBe('RIFF')
    expect(new TextDecoder().decode(w.slice(8, 16))).toBe('WAVEfmt ')
    expect(v.getUint16(20, true)).toBe(1)
    expect(v.getUint16(22, true)).toBe(1)
    expect(v.getUint32(24, true)).toBe(16000)
    expect(v.getUint16(32, true)).toBe(2)
    expect(v.getUint16(34, true)).toBe(16)
    expect(new TextDecoder().decode(w.slice(36, 40))).toBe('data')
    expect(v.getUint32(40, true)).toBe(4)
    expect(w.length).toBe(48)
  })

  it('measures level', () => {
    expect(levelDb(new Uint8Array(320))).toBe(-90)
    expect(levelDb(frame(100, 32767))).toBeGreaterThan(-1)
    expect(levelDb(frame(100, 328))).toBeCloseTo(-40, 0)
  })
})

describe('Recorder', () => {
  it('cuts chunks, numbers them from 0, times them from the start, ends the session', async () => {
    const { hub, mic, rec } = make()
    expect(await rec.start('conversation')).toBe(true)
    for (let i = 0; i < 25; i++) rec.feed(frame()) // 2.5 s
    await rec.stop()
    expect(mic.opened).toBe(1)
    expect(mic.closed).toBe(1)
    expect(hub.chunks.map((c) => c.sequence)).toEqual([0, 1, 2])
    expect(hub.chunks.map((c) => c.timestamp)).toEqual(['2026-12-03T10:00:00.000Z', '2026-12-03T10:00:01.000Z', '2026-12-03T10:00:02.000Z'])
    expect(hub.chunks[0].wav.length).toBe(44 + BYTES_PER_SECOND)
    expect(hub.chunks[2].wav.length).toBe(44 + BYTES_PER_SECOND / 2)
    expect(new Set(hub.chunks.map((c) => c.sessionId)).size).toBe(1)
    expect(hub.chunks[0].device).toBe('g2')
    expect(hub.chunks[0].kind).toBe('conversation')
    expect(hub.ended).toEqual([hub.chunks[0].sessionId])
    const st = rec.status
    expect(st.state).toBe('idle')
    expect(st.done).toBe(true)
    expect(st.sent).toBe(3)
    expect(st.seconds).toBe(2)
  })

  it('drops a tail shorter than half a second but keeps a short whole recording', async () => {
    const { hub, rec } = make()
    await rec.start()
    for (let i = 0; i < 12; i++) rec.feed(frame()) // 1.2 s
    await rec.stop()
    expect(hub.chunks.length).toBe(1)

    const b = make()
    await b.rec.start('note')
    b.rec.feed(frame())
    await b.rec.stop()
    expect(b.hub.chunks.length).toBe(1)
    expect(b.hub.chunks[0].kind).toBe('note')
  })

  it('retries a chunk the hub could not take, then succeeds', async () => {
    const { hub, rec } = make()
    hub.fail = [new HubError(503, 'Athena down'), new HubError(0, 'offline')]
    await rec.start()
    for (let i = 0; i < 10; i++) rec.feed(frame())
    await rec.stop()
    expect(hub.chunks.map((c) => c.sequence)).toEqual([0])
    expect(rec.status.done).toBe(true)
  })

  it('says why saving waits, and forgets it once the upload goes through', async () => {
    const seen: (string | null)[] = []
    const { hub, rec } = make({ chunkSeconds: 30, sleep: async () => void seen.push(rec.status.message) })
    hub.fail = [new HubError(0, "can't reach the hub")]
    await rec.start()
    for (let i = 0; i < 10; i++) rec.feed(frame())
    await rec.stop()
    expect(seen).toEqual(["part 1: can't reach the hub, trying again"])
    expect(rec.status.done).toBe(true)
    expect(rec.status.message).toBeNull()
  })

  it('keeps the stop reason after a retried upload', async () => {
    const { hub, rec } = make()
    hub.fail = [new HubError(503, 'Athena down')]
    await rec.start()
    for (let i = 0; i < 10; i++) rec.feed(frame())
    await rec.stop('the app was closed')
    expect(rec.status.message).toBe('the app was closed')
  })

  it('drops a chunk the hub refuses for good and says so', async () => {
    const { hub, rec } = make()
    hub.fail = [new HubError(400, 'WAV audio must be 16-bit PCM, mono, 16 kHz')]
    await rec.start()
    for (let i = 0; i < 10; i++) rec.feed(frame())
    await rec.stop()
    expect(hub.chunks.length).toBe(0)
    expect(rec.status.done).toBe(false)
    expect(rec.status.message).toContain('16 kHz')
  })

  it('stops when Athena answers stop', async () => {
    const { hub, mic, rec } = make()
    hub.answer = { ok: true, stop: true, reason: 'silence' }
    await rec.start()
    for (let i = 0; i < 10; i++) rec.feed(frame())
    await settle()
    await settle()
    await rec.stop() // waits for the stop already under way
    await settle()
    expect(mic.closed).toBe(1)
    expect(rec.status.state).toBe('idle')
    expect(rec.status.message).toContain('silence')
    expect(hub.ended.length).toBe(1)
  })

  it('reports a microphone that will not open', async () => {
    const { mic, rec } = make()
    mic.ok = false
    expect(await rec.start()).toBe(false)
    expect(rec.status.state).toBe('idle')
    expect(rec.status.message).toContain('microphone')
  })

  it('ignores audio when not recording', async () => {
    const { hub, rec } = make()
    rec.feed(frame())
    await rec.stop()
    expect(hub.chunks.length).toBe(0)
  })

  it('makes session ids the hub accepts', () => {
    const id = sessionId('g2', T0)
    expect(id).toMatch(/^[A-Za-z0-9._:-]{1,128}$/)
    expect(id.startsWith('g2-20261203T100000Z-')).toBe(true)
  })
})

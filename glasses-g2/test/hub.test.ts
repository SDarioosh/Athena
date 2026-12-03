import { describe, expect, it } from 'vitest'
import { HubClient, HubError, normalizeBase, redeemPairing } from '../src/hub'
import { parsePairingLink } from '../src/settings'

type Call = { url: string; init: RequestInit }

function fakeFetch(routes: Record<string, (init: RequestInit) => { status: number; body?: unknown }>) {
  const calls: Call[] = []
  const fn = (async (url: string | URL | Request, init: RequestInit = {}) => {
    const u = String(url)
    calls.push({ url: u, init })
    const path = new URL(u).pathname
    const key = `${init.method ?? 'GET'} ${path}`
    const h = routes[key]
    const r = h ? h(init) : { status: 404, body: { detail: 'Not Found' } }
    return new Response(r.body === undefined ? '' : JSON.stringify(r.body), { status: r.status })
  }) as typeof fetch
  return { fn, calls }
}

describe('HubClient', () => {
  it('sends the token only in the Authorization header', async () => {
    const { fn, calls } = fakeFetch({ 'GET /api/codex/athena/conversations': () => ({ status: 200, body: { conversations: [{ id: 'c1', title: 'A' }] } }) })
    const hub = new HubClient('https://hub.example/', 'ody_secret', fn)
    const convs = await hub.conversations({ limit: 5 })
    expect(convs).toEqual([{ id: 'c1', title: 'A' }])
    expect(calls[0].url).toBe('https://hub.example/api/codex/athena/conversations?limit=5')
    expect(calls[0].url).not.toContain('ody_secret')
    expect((calls[0].init.headers as Record<string, string>).Authorization).toBe('Bearer ody_secret')
    expect(calls[0].init.redirect).toBe('error')
    expect(String(hub)).not.toContain('ody_secret')
  })

  it('falls back to the old /api/codex/sound routes once and remembers it', async () => {
    const { fn, calls } = fakeFetch({
      'GET /api/codex/sound/action-items': () => ({ status: 200, body: [{ id: 1, text: 'x' }] }),
      'GET /api/codex/sound/conversations': () => ({ status: 200, body: [] }),
    })
    const hub = new HubClient('https://hub.example', 't', fn)
    expect((await hub.actionItems()).length).toBe(1)
    await hub.conversations()
    expect(calls.map((c) => new URL(c.url).pathname)).toEqual([
      '/api/codex/athena/action-items',
      '/api/codex/sound/action-items',
      '/api/codex/sound/conversations',
    ])
  })

  it('does not fall back once the Athena routes are known', async () => {
    const { fn } = fakeFetch({ 'GET /api/codex/athena/health': () => ({ status: 200, body: { ok: true } }) })
    const hub = new HubClient('https://hub.example', 't', fn)
    await hub.health()
    await expect(hub.conversation('nope')).rejects.toMatchObject({ status: 404 })
  })

  it('uploads a chunk as the relay expects', async () => {
    let form: FormData | null = null
    const { fn } = fakeFetch({
      'POST /api/codex/athena/chunk': (init) => {
        form = init.body as FormData
        return { status: 200, body: { ok: true, stop: false } }
      },
    })
    const hub = new HubClient('https://hub.example', 't', fn)
    const ans = await hub.uploadChunk({ wav: new Uint8Array(48), sessionId: 's1', sequence: 3, timestamp: '2026-12-03T10:00:00.000Z', device: 'g2', kind: 'note' })
    expect(ans.ok).toBe(true)
    const f = form as unknown as FormData
    expect(f.get('codec')).toBe('wav')
    expect(f.get('session_id')).toBe('s1')
    expect(f.get('sequence')).toBe('3')
    expect(f.get('device')).toBe('g2')
    expect(f.get('kind')).toBe('note')
    expect(f.get('audio')).toBeInstanceOf(Blob)
  })

  it('treats a missing todos scope as no todos, and a missing insight as none', async () => {
    const { fn } = fakeFetch({
      'GET /api/codex/todos': () => ({ status: 403, body: { detail: 'scope' } }),
      'GET /api/codex/insight/today': () => ({ status: 404, body: { error: 'no insight yet' } }),
    })
    const hub = new HubClient('https://hub.example', 't', fn)
    expect(await hub.todos()).toEqual([])
    expect(await hub.insight()).toBeNull()
  })

  it('says what went wrong, and which errors are worth retrying', async () => {
    const { fn } = fakeFetch({ 'GET /api/codex/athena/health': () => ({ status: 502, body: { detail: 'Athena is down' } }) })
    const hub = new HubClient('https://hub.example', 't', fn)
    const err = (await hub.health().catch((e) => e)) as HubError
    expect(err.message).toBe('Athena is down')
    expect(err.retryable).toBe(true)
    expect(new HubError(401, 'x').retryable).toBe(false)
    const offline = new HubClient('https://hub.example', 't', (async () => {
      throw new TypeError('Failed to fetch')
    }) as typeof fetch)
    const e2 = (await offline.health().catch((e) => e)) as HubError
    expect(e2.status).toBe(0)
    expect(e2.retryable).toBe(true)
  })

  it('normalizes the hub address', () => {
    expect(normalizeBase('https://hub.example.ts.net/')).toBe('https://hub.example.ts.net')
    expect(() => normalizeBase('ftp://x')).toThrow()
    expect(() => normalizeBase('https://u:p@x')).toThrow()
  })
})

describe('pairing', () => {
  it('parses the hub link and redeems the code', async () => {
    const link = 'odysseus-pair:v1?url=https%3A%2F%2Fhub.example.ts.net&code=abc-123'
    expect(parsePairingLink(link)).toEqual({ url: 'https://hub.example.ts.net', code: 'abc-123' })
    expect(parsePairingLink('https://hub')).toBeNull()
    const { fn, calls } = fakeFetch({ 'POST /api/pair/redeem': () => ({ status: 200, body: { token: 'ody_new', url: 'x' } }) })
    expect(await redeemPairing('https://hub.example.ts.net', 'abc-123', fn)).toBe('ody_new')
    expect(JSON.parse(String(calls[0].init.body))).toEqual({ code: 'abc-123' })
  })

  it('reports a used or expired code', async () => {
    const { fn } = fakeFetch({ 'POST /api/pair/redeem': () => ({ status: 404, body: { detail: 'This code was used or has expired.' } }) })
    await expect(redeemPairing('https://hub', 'x', fn)).rejects.toThrow('expired')
  })
})

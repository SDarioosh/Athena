// The hub client: everything goes through Odysseus' token routes with one paired token,
// the same routes the phone and PC relays and the PDAs use (no new server code):
//
// - Athena (through the hub's relay, `fork/athena/relay_routes.py`):
//   GET  /api/codex/athena/health                        athena:ingest | athena:read
//   GET  /api/codex/athena/conversations?since&until&limit
//   GET  /api/codex/athena/conversations/{id}[/transcript]
//   GET  /api/codex/athena/action-items?status=open      athena:read
//   PATCH /api/codex/athena/action-items/{id}            athena:write
//   POST /api/codex/athena/chunk (multipart, codec=wav)  athena:ingest
//   POST /api/codex/athena/sessions/{id}/end             athena:ingest
// - the hub's own data: GET /api/codex/calendar/events?start&end (calendar:read),
//   GET /api/codex/todos?format=json (todos:read), POST /api/codex/todos toggle_item
//   (todos:write), GET /api/codex/insight/today (insight:read).
// - pairing: POST /api/pair/redeem {code} -> {token, scopes} (no auth; the hub's
//   "Pair a phone" code, the same as the Android relay's).
//
// A hub from before the Athena names has only /api/codex/sound/*: as in the Android relay
// (`HubRoutes`), a 404 there falls back to the old path once and the hub is remembered.
//
// The token goes only in the Authorization header: never in a URL, never logged.

export const RELAY = '/api/codex/athena'
export const OLD_RELAY = '/api/codex/sound'

export type Fetch = typeof fetch

export class HubError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
    this.name = 'HubError'
  }

  /** Worth trying again later: no network, the hub or the module down, rate limits. */
  get retryable(): boolean {
    return this.status === 0 || this.status === 408 || this.status === 429 || this.status >= 500
  }
}

export interface Conversation {
  id: string
  title: string
  started_at?: string
  ended_at?: string
  summary?: string
  kind?: string
  device?: string
  key_points?: string[]
  action_items?: ActionItem[]
  people?: string[]
  [k: string]: unknown
}

export interface Segment {
  offset?: number
  speaker?: string | null
  is_owner?: boolean
  text: string
  kind?: string
}

export interface ActionItem {
  id: number
  text: string
  title?: string
  status?: string
  due?: string | null
  due_at?: string | null
  conversation_id?: string
  [k: string]: unknown
}

export interface CalendarEvent {
  uid?: string
  summary?: string
  dtstart?: string
  dtend?: string
  start?: string
  end?: string
  all_day?: boolean
  location?: string
  [k: string]: unknown
}

export interface TodoNote {
  id: string
  title?: string
  type?: string
  label?: string
  pinned?: boolean
  due_date?: string | null
  items?: { text: string; done: boolean }[]
  content?: string
}

export interface ChunkAnswer {
  ok: boolean
  stop?: boolean
  reason?: string | null
  [k: string]: unknown
}

export interface Chunk {
  wav: Uint8Array
  sessionId: string
  sequence: number
  /** ISO-8601 UTC, the chunk's first sample. */
  timestamp: string
  device: string
  kind: 'conversation' | 'note'
}

export class HubClient {
  private relay = RELAY
  private relayKnown = false

  constructor(
    readonly baseUrl: string,
    private readonly token: string,
    private readonly fetchFn: Fetch = (...a) => fetch(...a),
  ) {
    this.baseUrl = normalizeBase(baseUrl)
  }

  toString(): string {
    return `HubClient(${this.baseUrl})` // never the token
  }

  // ------------------------------------------------------------------ Athena
  health(): Promise<unknown> {
    return this.relayJson('GET', '/health')
  }

  async conversations(opts: { since?: string; until?: string; limit?: number } = {}): Promise<Conversation[]> {
    const body = await this.relayJson('GET', '/conversations' + query({ ...opts }))
    return listOf<Conversation>(body, 'conversations')
  }

  conversation(id: string): Promise<Conversation> {
    return this.relayJson('GET', `/conversations/${encodeURIComponent(id)}`) as Promise<Conversation>
  }

  async transcript(id: string): Promise<Segment[]> {
    const body = await this.relayJson('GET', `/conversations/${encodeURIComponent(id)}/transcript`)
    return listOf<Segment>(body, 'segments')
  }

  async actionItems(status = 'open'): Promise<ActionItem[]> {
    const body = await this.relayJson('GET', '/action-items' + query({ status }))
    return listOf<ActionItem>(body, 'action_items', 'items')
  }

  completeActionItem(id: number): Promise<unknown> {
    return this.relayJson('PATCH', `/action-items/${id}`, { status: 'done' })
  }

  async uploadChunk(c: Chunk): Promise<ChunkAnswer> {
    const form = new FormData()
    form.append('audio', new Blob([c.wav as BlobPart], { type: 'audio/wav' }), `${c.sequence}.wav`)
    form.append('device', c.device)
    form.append('session_id', c.sessionId)
    form.append('sequence', String(c.sequence))
    form.append('timestamp', c.timestamp)
    form.append('codec', 'wav')
    form.append('kind', c.kind)
    return (await this.relayRaw('POST', '/chunk', form)) as ChunkAnswer
  }

  async endSession(sessionId: string): Promise<void> {
    try {
      await this.relayRaw('POST', `/sessions/${encodeURIComponent(sessionId)}/end`)
    } catch (e) {
      // the hub says 404 when no chunk of it ever arrived: nothing to end
      if (!(e instanceof HubError && e.status === 404 && this.relayKnown)) throw e
    }
  }

  // ------------------------------------------------------------ hub's own data
  async calendarEvents(start: Date, end: Date): Promise<CalendarEvent[]> {
    const body = await this.json('GET', '/api/codex/calendar/events' + query({ start: start.toISOString(), end: end.toISOString() }))
    return listOf<CalendarEvent>(body, 'events')
  }

  /** The owner's checklists, or [] when the hub or the token has none (403, text answer). */
  async todos(): Promise<TodoNote[]> {
    try {
      const body = await this.json('GET', '/api/codex/todos?format=json')
      return listOf<TodoNote>(body, 'notes')
    } catch (e) {
      if (e instanceof HubError && (e.status === 403 || e.status === 415)) return []
      throw e
    }
  }

  async toggleTodo(noteId: string, index: number, done: boolean): Promise<boolean> {
    const body = (await this.json('POST', '/api/codex/todos', { action: 'toggle_item', note_id: noteId, index, done })) as {
      exit_code?: number
    }
    return (body?.exit_code ?? 0) === 0
  }

  /** The Today insight, or null when there is none yet (404) or the token can't read it. */
  async insight(): Promise<Record<string, unknown> | null> {
    try {
      return (await this.json('GET', '/api/codex/insight/today')) as Record<string, unknown>
    } catch (e) {
      if (e instanceof HubError && [403, 404, 405].includes(e.status)) return null
      throw e
    }
  }

  // ------------------------------------------------------------------ helpers
  private async relayJson(method: string, path: string, body?: unknown): Promise<unknown> {
    return this.relayRaw(method, path, body === undefined ? undefined : JSON.stringify(body), body !== undefined)
  }

  private async relayRaw(method: string, path: string, body?: BodyInit, isJson = false): Promise<unknown> {
    try {
      const out = await this.json(method, this.relay + path, body, isJson)
      this.relayKnown = true
      return out
    } catch (e) {
      if (e instanceof HubError && e.status === 404 && !this.relayKnown && this.relay === RELAY) {
        // An older hub: try the old name once and keep it if it answers.
        try {
          const out = await this.json(method, OLD_RELAY + path, body, isJson)
          this.relay = OLD_RELAY
          this.relayKnown = true
          return out
        } catch {
          throw e
        }
      }
      throw e
    }
  }

  private async json(method: string, path: string, body?: BodyInit | object, isJson?: boolean): Promise<unknown> {
    const headers: Record<string, string> = { Authorization: `Bearer ${this.token}`, Accept: 'application/json' }
    let payload: BodyInit | undefined
    if (body !== undefined && typeof body === 'object' && !(body instanceof FormData) && !(body instanceof Blob)) {
      payload = JSON.stringify(body)
      headers['Content-Type'] = 'application/json'
    } else {
      payload = body as BodyInit | undefined
      if (isJson) headers['Content-Type'] = 'application/json'
    }
    let res: Response
    try {
      res = await this.fetchFn(this.baseUrl + path, { method, headers, body: payload, redirect: 'error' })
    } catch (e) {
      throw new HubError(0, `can't reach the hub (${(e as Error).message})`)
    }
    const text = await res.text()
    let data: unknown = null
    try {
      data = text ? JSON.parse(text) : null
    } catch {
      if (res.ok) throw new HubError(415, 'the hub answered something other than JSON')
    }
    if (!res.ok) throw new HubError(res.status, errorText(res.status, data))
    return data
  }
}

/** Redeem a "Pair a phone" code from the hub for this device's own token. */
export async function redeemPairing(baseUrl: string, code: string, fetchFn: Fetch = (...a) => fetch(...a)): Promise<string> {
  let res: Response
  try {
    res = await fetchFn(normalizeBase(baseUrl) + '/api/pair/redeem', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ code: code.trim() }),
      redirect: 'error',
    })
  } catch (e) {
    throw new HubError(0, `can't reach the hub (${(e as Error).message})`)
  }
  const data = (await res.json().catch(() => null)) as { token?: string } | null
  if (!res.ok || !data?.token) throw new HubError(res.status, errorText(res.status, data) || 'no token in the answer')
  return data.token
}

export function normalizeBase(url: string): string {
  const u = new URL(url.trim())
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('the hub URL must be http(s)')
  if (u.username || u.password) throw new Error('no user or password in the hub URL')
  return (u.origin + u.pathname).replace(/\/+$/, '')
}

function errorText(status: number, data: unknown): string {
  const d = data as { detail?: unknown; error?: unknown; message?: unknown } | null
  const detail = d?.detail ?? d?.error ?? d?.message
  if (typeof detail === 'string' && detail) return detail
  if (status === 401) return 'the hub refused the token: pair again'
  if (status === 403) return "the token can't do this"
  return `hub HTTP ${status}`
}

function query(params: Record<string, string | number | undefined | null>): string {
  const q = Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
  return q.length ? `?${q.join('&')}` : ''
}

function listOf<T>(body: unknown, ...keys: string[]): T[] {
  if (Array.isArray(body)) return body as T[]
  for (const k of keys) {
    const v = (body as Record<string, unknown> | null)?.[k]
    if (Array.isArray(v)) return v as T[]
  }
  return []
}

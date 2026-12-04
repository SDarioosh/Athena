import { describe, expect, it } from 'vitest'
import { GlassesApp, type Hub } from '../src/app'
import type { Display } from '../src/glasses'
import type { View } from '../src/screens'
import { Recorder } from '../src/recorder'
import type { Chunk } from '../src/hub'

const NOW = new Date(2026, 11, 3, 14, 5)

class FakeDisplay implements Display {
  views: View[] = []
  async show(v: View) {
    this.views.push(v)
  }
  get last(): View {
    return this.views[this.views.length - 1]
  }
}

function fakeHub(over: Partial<Hub> = {}) {
  const calls: string[] = []
  const hub: Hub = {
    conversations: async (o) => {
      calls.push(`conversations ${JSON.stringify(o)}`)
      return [
        { id: 'c1', title: 'Coffee with Ana', started_at: NOW.toISOString() },
        { id: 'c2', title: 'Standup', started_at: NOW.toISOString(), kind: 'conversation' },
      ]
    },
    conversation: async (id) => ({ id, title: 'Coffee with Ana', summary: 'Talked about the trip. '.repeat(40), started_at: NOW.toISOString() }),
    transcript: async () => [{ text: 'Pick up the dry cleaning on Friday.', speaker: 'Me' }],
    actionItems: async () => [{ id: 9, text: 'Call Ana', status: 'open' }],
    completeActionItem: async (id) => {
      calls.push(`done ${id}`)
      return {}
    },
    calendarEvents: async () => [{ summary: 'Dentist', dtstart: new Date(2026, 11, 3, 16, 0).toISOString() }],
    todos: async () => [{ id: 'n1', title: 'Groceries', items: [{ text: 'Milk', done: false }] }],
    toggleTodo: async (n, i, d) => {
      calls.push(`toggle ${n} ${i} ${d}`)
      return true
    },
    insight: async () => ({ headline: 'A calm day.' }),
    ...over,
  }
  return { hub, calls }
}

function make(over: Partial<Hub> = {}) {
  const display = new FakeDisplay()
  const { hub, calls } = fakeHub(over)
  let exits = 0
  const chunks: Chunk[] = []
  const ended: string[] = []
  const recorder = new Recorder(
    { uploadChunk: async (c) => (chunks.push(c), { ok: true }), endSession: async (id) => void ended.push(id) },
    { open: async () => true, close: async () => {} },
    { chunkSeconds: 1, now: () => NOW, sleep: async () => {} },
  )
  const app = new GlassesApp({ display, hub, recorder, now: () => NOW, exit: () => exits++, log: () => {} })
  return { app, display, calls, chunks, ended, recorder, exits: () => exits }
}

describe('GlassesApp', () => {
  it('asks to pair when there is no hub', async () => {
    const display = new FakeDisplay()
    let exits = 0
    const app = new GlassesApp({ display, hub: null, recorder: null, exit: () => exits++, origin: 'https://app.example', log: () => {} })
    await app.start()
    expect(display.last.type).toBe('text')
    expect((display.last as { body: string }).body).toContain('Not paired')
    await app.handle({ kind: 'double' })
    expect(exits).toBe(1)
  })

  it('opens Today, pages are reachable, double tap goes back, home double tap exits', async () => {
    const { app, display, exits } = make()
    await app.start()
    expect(display.last.type).toBe('list')
    await app.handle({ kind: 'select', index: 0 })
    expect(app.current).toBe('pages')
    const body = (display.last as { body: string }).body
    expect(body).toContain('A calm day.')
    expect(body).toContain('16:00  Dentist')
    expect(body).toContain('□ Milk')
    await app.handle({ kind: 'double' })
    expect(app.current).toBe('home')
    await app.handle({ kind: 'double' })
    expect(exits()).toBe(1)
  })

  it('reads a long conversation page by page and comes back to the list', async () => {
    const { app, display } = make()
    await app.start()
    await app.handle({ kind: 'select', index: 3 })
    expect(app.current).toBe('conversations')
    expect((display.last as { items: string[] }).items[0]).toBe('14:05 · Coffee with Ana')
    await app.handle({ kind: 'select', index: 0 })
    expect(app.current).toBe('pages')
    const first = (display.last as { body: string; footer: string })
    expect(first.footer.startsWith('1/')).toBe(true)
    await app.handle({ kind: 'down' })
    expect((display.last as { footer: string }).footer.startsWith('2/')).toBe(true)
    await app.handle({ kind: 'up' })
    await app.handle({ kind: 'up' }) // already on the first page: nothing
    expect((display.last as { footer: string }).footer.startsWith('1/')).toBe(true)
    await app.handle({ kind: 'double' })
    expect(app.current).toBe('conversations')
  })

  it('ticks a hub to-do off after a confirming tap', async () => {
    const { app, display, calls } = make()
    await app.start()
    await app.handle({ kind: 'select', index: 2 })
    expect((display.last as { items: string[] }).items).toEqual(['□ Milk'])
    await app.handle({ kind: 'select', index: 0 })
    expect(app.current).toBe('todo-confirm')
    await app.handle({ kind: 'click' })
    expect(calls).toContain('toggle n1 0 true')
    expect(app.current).toBe('todos')
    expect((display.last as { items: string[] }).items).toEqual(['■ Milk'])
  })

  it('shows what was said in a conversation Athena has not summarized yet', async () => {
    const { app, display } = make({ conversation: async (id) => ({ id, title: '', started_at: NOW.toISOString() }) })
    await app.start()
    await app.handle({ kind: 'select', index: 3 })
    await app.handle({ kind: 'select', index: 0 })
    const body = (display.last as { body: string }).body
    expect(body).toContain('Not summarized yet. What was said:')
    expect(body).toContain('Pick up the dry cleaning on Friday.')
  })

  it("ticks Athena's action item off when the hub has no lists", async () => {
    const { app, calls } = make({ todos: async () => [] })
    await app.start()
    await app.handle({ kind: 'select', index: 2 })
    await app.handle({ kind: 'select', index: 0 })
    await app.handle({ kind: 'click' })
    expect(calls).toContain('done 9')
  })

  it('records from the glasses into Athena and keeps recording off-screen', async () => {
    const { app, display, chunks, ended, recorder } = make()
    await app.start()
    await app.handle({ kind: 'select', index: 4 })
    expect(app.current).toBe('record')
    await app.handle({ kind: 'click' })
    expect(recorder.status.state).toBe('recording')
    const pcm = new Uint8Array(3200)
    for (let i = 0; i < 15; i++) await app.handle({ kind: 'audio', pcm })
    await app.handle({ kind: 'double' }) // back home, still recording
    expect(app.current).toBe('home')
    expect(recorder.status.state).toBe('recording')
    expect((display.last as { header: string }).header).toContain('● REC')
    expect((display.last as { items: string[] }).items[4]).toBe('● Recording conversation')
    await app.handle({ kind: 'select', index: 4 })
    await app.handle({ kind: 'click' }) // stop
    expect(recorder.status.state).toBe('idle')
    expect(chunks.map((c) => c.sequence)).toEqual([0, 1]) // 1 s chunks: 1.5 s of audio
    expect(chunks[0].kind).toBe('conversation')
    expect(ended.length).toBe(1)
  })

  it('records a voice note as kind note', async () => {
    const { app, chunks } = make()
    await app.start()
    await app.handle({ kind: 'select', index: 5 })
    await app.handle({ kind: 'click' })
    for (let i = 0; i < 12; i++) await app.handle({ kind: 'audio', pcm: new Uint8Array(3200) })
    await app.handle({ kind: 'click' })
    expect(chunks[0].kind).toBe('note')
  })

  it('shows why a screen could not load, and a tap tries again', async () => {
    let fail = true
    const { app, display } = make({
      calendarEvents: async () => {
        if (fail) throw new Error('the hub refused the token: pair again')
        return []
      },
    })
    await app.start()
    await app.handle({ kind: 'select', index: 1 })
    expect(app.current).toBe('message')
    expect((display.last as { body: string }).body).toContain('pair again')
    expect((display.last as { footer: string }).footer).toContain('tap try again')
    await app.handle({ kind: 'click' }) // still failing: the same screen again
    expect(app.current).toBe('message')
    fail = false
    await app.handle({ kind: 'click' })
    expect(app.current).toBe('pages')
    expect((display.last as { body: string }).body).toContain('Nothing on the calendar')
    await app.handle({ kind: 'double' })
    expect(app.current).toBe('home')
    expect((display.last as { footer: string }).footer).toBe('tap open · double-tap exit')
  })

  it("says Today couldn't load when the hub can't be reached, not an empty day", async () => {
    const down = async () => {
      throw new Error("can't reach the hub (Failed to fetch)")
    }
    const { app, display } = make({ calendarEvents: down, todos: down, actionItems: down, insight: down, conversations: down })
    await app.start()
    await app.handle({ kind: 'select', index: 0 })
    expect(app.current).toBe('message')
    expect((display.last as { body: string }).body).toContain("Couldn't load today")
    expect((display.last as { body: string }).body).toContain("can't reach the hub")
  })

  it('pages through conversations with Older and Newer rows', async () => {
    const all = Array.from({ length: 40 }, (_, i) => ({ id: `c${i}`, title: `T${i}`, started_at: new Date(NOW.getTime() - i * 3600_000).toISOString() }))
    const asked: unknown[] = []
    const opened: string[] = []
    const { app, display } = make({
      conversation: async (id) => (opened.push(id), { id, title: id, summary: 'x' }),
      conversations: async (o) => {
        asked.push(o)
        const until = o?.until
        return all.filter((c) => !until || c.started_at <= until).slice(0, o?.limit ?? 20) // the hub's until is inclusive
      },
    })
    await app.start()
    await app.handle({ kind: 'select', index: 3 })
    let items = (display.last as { items: string[] }).items
    expect(items.length).toBe(19)
    expect(items[18]).toBe('Older ›')
    await app.handle({ kind: 'select', index: 18 })
    items = (display.last as { items: string[] }).items
    expect(items[0]).toBe('‹ Newer')
    expect(items[1]).toContain('T18')
    await app.handle({ kind: 'select', index: 0 }) // newer: from memory, no hub call
    const calls = asked.length
    expect((display.last as { items: string[] }).items[0]).toContain('T0')
    await app.handle({ kind: 'select', index: 18 }) // older again: from memory too
    expect(asked.length).toBe(calls)
    await app.handle({ kind: 'select', index: 2 }) // opens T19
    expect(app.current).toBe('pages')
    expect(opened).toEqual(['c19'])
    await app.handle({ kind: 'double' })
    expect((display.last as { items: string[] }).items[0]).toBe('‹ Newer') // back on the same page
  })

  it('shows no Older row when the last page is exactly full', async () => {
    // 36 conversations = two full pages; the hub's `until` includes the oldest one shown.
    const all = Array.from({ length: 36 }, (_, i) => ({ id: `c${i}`, title: `T${i}`, started_at: new Date(NOW.getTime() - i * 3600_000).toISOString() }))
    const { app, display } = make({
      conversations: async (o) => all.filter((c) => !o?.until || c.started_at <= o.until).slice(0, o?.limit ?? 20),
    })
    await app.start()
    await app.handle({ kind: 'select', index: 3 })
    await app.handle({ kind: 'select', index: 18 })
    const items = (display.last as { items: string[] }).items
    expect(items[0]).toBe('‹ Newer')
    expect(items[18]).toContain('T35')
    expect(items).not.toContain('Older ›')
  })

  it("doesn't mark a to-do done when the hub refuses to tick it off", async () => {
    let ok = false
    const { app, display } = make({ toggleTodo: async () => ok })
    await app.start()
    await app.handle({ kind: 'select', index: 2 })
    await app.handle({ kind: 'select', index: 0 })
    await app.handle({ kind: 'click' })
    expect(app.current).toBe('message')
    expect((display.last as { body: string }).body).toContain("Couldn't tick it off")
    await app.handle({ kind: 'double' })
    expect((display.last as { items: string[] }).items).toEqual(['□ Milk'])
    await app.handle({ kind: 'select', index: 0 })
    ok = true
    await app.handle({ kind: 'click' })
    expect((display.last as { items: string[] }).items).toEqual(['■ Milk'])
  })

  it('names an untitled conversation once, in the header', async () => {
    const { app, display } = make({ conversation: async (id) => ({ id, title: '', summary: 'We talked.', started_at: NOW.toISOString() }) })
    await app.start()
    await app.handle({ kind: 'select', index: 3 })
    await app.handle({ kind: 'select', index: 0 })
    const v = display.last as { header: string; body: string }
    expect(v.header.startsWith('Untitled ')).toBe(true)
    expect(v.body).not.toContain('Untitled')
  })

  it('pages a long to-do list and ticks off on the second page', async () => {
    const items = Array.from({ length: 25 }, (_, i) => ({ text: `Task ${i}`, done: false }))
    const { app, display, calls } = make({ todos: async () => [{ id: 'n1', title: 'Work', items }] })
    await app.start()
    await app.handle({ kind: 'select', index: 2 })
    expect((display.last as { items: string[] }).items[18]).toBe('Next ›')
    await app.handle({ kind: 'select', index: 18 })
    expect((display.last as { items: string[] }).items[0]).toBe('‹ Previous')
    await app.handle({ kind: 'select', index: 1 }) // Task 18
    expect((display.last as { body: string }).body).toContain('Task 18')
    await app.handle({ kind: 'click' })
    expect(calls).toContain('toggle n1 18 true')
    expect((display.last as { items: string[] }).items[1]).toBe('■ Task 18') // still on page 2
  })

  it('a tap on a saved recording goes back instead of starting another', async () => {
    const { app, recorder } = make()
    await app.start()
    await app.handle({ kind: 'select', index: 5 })
    await app.handle({ kind: 'click' })
    for (let i = 0; i < 12; i++) await app.handle({ kind: 'audio', pcm: new Uint8Array(3200) })
    await app.handle({ kind: 'click' }) // stop
    expect(recorder.status.done).toBe(true)
    await app.handle({ kind: 'click' })
    expect(app.current).toBe('home')
    expect(recorder.status.state).toBe('idle')
    await app.handle({ kind: 'select', index: 5 }) // a fresh screen records again
    expect((app.view() as { body: string }).body).toContain('Tap to start')
    await app.handle({ kind: 'click' })
    expect(recorder.status.state).toBe('recording')
  })

  it('home shows the next event and open to-dos once fetched', async () => {
    const { app, display } = make()
    await app.start()
    await new Promise((r) => setTimeout(r, 0))
    const items = (display.last as { items: string[] }).items
    expect(items[0]).toBe('Today · next 16:00 Dentist')
    expect(items[2]).toBe('To-dos (1)')
  })

  it('refreshes an open Today page after a few minutes', async () => {
    let now = NOW
    let headline = 'A calm day.'
    const display = new FakeDisplay()
    const { hub } = fakeHub({ insight: async () => ({ headline }) })
    const app = new GlassesApp({ display, hub, recorder: null, now: () => now, exit: () => {}, log: () => {} })
    await app.start()
    await app.handle({ kind: 'select', index: 0 })
    headline = 'Busy afternoon.'
    await app.tick()
    expect((display.last as { body: string }).body).toContain('A calm day.')
    now = new Date(NOW.getTime() + 6 * 60_000)
    await app.tick()
    expect((display.last as { body: string }).body).toContain('Busy afternoon.')
  })
})

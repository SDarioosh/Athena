// The glasses app: which screen is up, what each gesture does there, and fetching what it
// shows from the hub. No SDK here (Display and Input from glasses.ts), so it runs in tests
// with a fake display, a fake hub and a fake clock.
//
// Gestures (G2 temples or the R1 ring):
//   swipe up/down  move in a list, or turn a page of text
//   tap            open / do (start or stop recording, tick a to-do off)
//   double tap     back; on Home it asks the system's "exit?" dialog

import type { Conversation, HubClient, TodoNote, ActionItem, CalendarEvent } from './hub'
import { HubError } from './hub'
import type { Display, Input } from './glasses'
import type { Recorder, RecStatus } from './recorder'
import * as S from './screens'
import { addDays, startOfDay } from './format'

export type Hub = Pick<
  HubClient,
  'conversations' | 'conversation' | 'transcript' | 'actionItems' | 'completeActionItem' | 'calendarEvents' | 'todos' | 'toggleTodo' | 'insight'
>

type Screen =
  | { name: 'home' }
  | {
      name: 'pages'
      title: string
      pages: string[]
      page: number
      back: Screen
      /** Fetches the text again (Today, Calendar): done quietly every few minutes. */
      refresh?: () => Promise<string>
      fetchedAt: number
    }
  | { name: 'todos'; lines: S.TodoLine[]; page: number }
  | { name: 'todo-confirm'; line: S.TodoLine; lines: S.TodoLine[]; page: number }
  /** `pages[i]`: the conversations of list page i, as fetched; `more[i]`: the hub has older ones. */
  | { name: 'conversations'; pages: Conversation[][]; more: boolean[]; page: number }
  /** `started`: a recording was started from this visit, so its result is shown. */
  | { name: 'record'; kind: 'conversation' | 'note'; started: boolean }
  | { name: 'loading'; title: string }
  | { name: 'message'; title: string; text: string; back: Screen; retry?: () => Promise<void> }

/** How often Home's glance rows and an open Today or Calendar are fetched again. */
const REFRESH_MS = 5 * 60_000

export interface AppDeps {
  display: Display
  hub: Hub | null
  recorder: Recorder | null
  now?: () => Date
  /** The system's exit dialog (shutDownPageContainer(1)). */
  exit: () => void
  /** Shown on the glasses when not paired: the origin the hub must allow (CORS). */
  origin?: string
  log?: (msg: string) => void
}

export class GlassesApp {
  private screen: Screen = { name: 'home' }
  private busy = 0 // bumps on every navigation, so a slow fetch can't replace a newer screen
  private info: S.HomeInfo = {}
  private infoAt = -Infinity
  private recTimer: ReturnType<typeof setTimeout> | null = null
  private readonly now: () => Date
  private readonly log: (m: string) => void

  constructor(private readonly d: AppDeps) {
    this.now = d.now ?? (() => new Date())
    this.log = d.log ?? ((m) => console.log(m))
  }

  get current(): string {
    return this.screen.name
  }

  async start(): Promise<void> {
    if (!this.d.hub) {
      await this.d.display.show(S.notPaired(this.d.origin ?? ''))
      return
    }
    await this.render()
    this.log('ATHENA_G2_READY')
    void this.refreshHome()
  }

  /** The recorder's status changed (every 100 ms audio frame): redraw at most twice a
   * second, and only containers whose text changed (the display diffs), to spare the BLE link. */
  onRecStatus(): void {
    if (this.recTimer !== null) return
    this.recTimer = setTimeout(() => {
      this.recTimer = null
      void this.render()
    }, 500)
  }

  /** The header clock: call once a minute or so. Also fetches Home's glance rows and an
   * open Today or Calendar again when they are older than REFRESH_MS. */
  async tick(): Promise<void> {
    const t = this.now().getTime()
    if (t - this.infoAt >= REFRESH_MS) void this.refreshHome()
    const s = this.screen
    if (s.name === 'pages' && s.refresh && t - s.fetchedAt >= REFRESH_MS) return this.refreshPages(s)
    return this.render()
  }

  /** Home's glance rows (the next event today, open to-dos). Failures keep the old values. */
  private async refreshHome(): Promise<void> {
    const hub = this.d.hub
    if (!hub) return
    this.infoAt = this.now().getTime()
    const from = startOfDay(this.now())
    const [events, lines] = await Promise.all([
      hub.calendarEvents(from, addDays(from, 1)).catch(() => null),
      this.todoLines().catch(() => null),
    ])
    const next = { ...this.info }
    if (events) next.next = S.nextEventLabel(events, this.now())
    if (lines) next.open = lines.filter((l) => !l.done).length
    this.setInfo(next)
  }

  private setInfo(next: S.HomeInfo): void {
    const changed = next.next !== this.info.next || next.open !== this.info.open
    this.info = next
    if (changed && this.screen.name === 'home') void this.render()
  }

  /** Fetches an open page screen's text again, keeping the page you're on. */
  private async refreshPages(s: Screen & { name: 'pages' }): Promise<void> {
    s.fetchedAt = this.now().getTime()
    try {
      const text = await s.refresh!()
      if (this.screen !== s) return
      s.pages = S.pages(s.title, text, this.now(), null).pages
      s.page = Math.min(s.page, s.pages.length - 1)
    } catch (e) {
      this.log(`refresh ${s.title} failed: ${(e as Error)?.message ?? e}`)
    }
    return this.render()
  }

  async handle(input: Input): Promise<void> {
    if (input.kind === 'audio') {
      this.d.recorder?.feed(input.pcm)
      return
    }
    if (input.kind === 'exit') {
      if (this.d.recorder?.status.state === 'recording') await this.d.recorder.stop('the app was closed')
      return
    }
    if (input.kind === 'background') return
    if (input.kind === 'foreground') {
      // Back from the background: anything shown may be old.
      this.infoAt = -Infinity
      const s = this.screen
      if (s.name === 'pages') s.fetchedAt = -Infinity
      return this.tick()
    }
    if (!this.d.hub) {
      if (input.kind === 'double') this.d.exit()
      return
    }
    const s = this.screen
    if (input.kind === 'double') return this.back()
    switch (s.name) {
      case 'home':
        if (input.kind === 'select') {
          const key = S.homeEntries(this.recStatus(), this.info).keys[input.index]
          if (key) return this.openHome(key)
        }
        return
      case 'pages':
        if (input.kind === 'down' && s.page < s.pages.length - 1) s.page++
        else if (input.kind === 'up' && s.page > 0) s.page--
        else return
        return this.render()
      case 'todos':
        if (input.kind === 'select') {
          const slot = S.todoSlots(s.lines, s.page)[input.index]
          if (slot === 'prev') return this.go({ ...s, page: s.page - 1 })
          if (slot === 'next') return this.go({ ...s, page: s.page + 1 })
          const line = slot === undefined ? undefined : s.lines[slot]
          if (line && !line.done) return this.go({ name: 'todo-confirm', line, lines: s.lines, page: s.page })
        }
        return
      case 'todo-confirm':
        if (input.kind === 'click') return this.tickOff(s.line, s.lines, s.page)
        return
      case 'conversations':
        if (input.kind === 'select') {
          const items = s.pages[s.page] ?? []
          const slot = S.conversationSlots(items, s.page, s.more[s.page] ?? false)[input.index]
          if (slot === 'prev') return this.go({ ...s, page: s.page - 1 })
          if (slot === 'next') {
            if (s.pages[s.page + 1]) return this.go({ ...s, page: s.page + 1 })
            return this.loadConversations(s)
          }
          const c = slot === undefined ? undefined : items[slot]
          if (c) return this.openConversation(c.id)
        }
        return
      case 'record':
        if (input.kind === 'click') {
          const st = this.recStatus()
          // A finished recording's screen: a tap goes back, so it can't start another by accident.
          if (s.started && st && st.state === 'idle' && st.done) return this.back()
          return this.toggleRecording(s)
        }
        return
      case 'message':
        if (input.kind === 'click') return s.retry ? s.retry() : this.back()
        return
      default:
        return
    }
  }

  // ------------------------------------------------------------- navigation
  private async back(): Promise<void> {
    const s = this.screen
    if (s.name === 'home') {
      this.d.exit()
      return
    }
    if (s.name === 'pages' || s.name === 'message') return this.go(s.back)
    if (s.name === 'todo-confirm') return this.go({ name: 'todos', lines: s.lines, page: s.page })
    return this.go({ name: 'home' })
  }

  private go(s: Screen): Promise<void> {
    this.busy++
    this.screen = s
    return this.render()
  }

  private async openHome(item: S.HomeItem): Promise<void> {
    switch (item) {
      case 'Today': {
        const refresh = () => this.todayText()
        return this.load('Today', async () => this.pagesScreen('Today', await refresh(), refresh))
      }
      case 'Calendar': {
        const refresh = async () => {
          const from = startOfDay(this.now())
          return S.calendarText(await this.d.hub!.calendarEvents(from, addDays(from, 7)), this.now())
        }
        return this.load('Calendar', async () => this.pagesScreen('Calendar', await refresh(), refresh))
      }
      case 'To-dos':
        return this.load('To-dos', async () => {
          const lines = await this.todoLines()
          this.setInfo({ ...this.info, open: lines.filter((l) => !l.done).length })
          return { name: 'todos', lines, page: 0 }
        })
      case 'Conversations':
        return this.loadConversations(null)
      case 'Record conversation':
      case 'Voice note': {
        const st = this.recStatus()
        const running = st !== null && st.state !== 'idle'
        return this.go({ name: 'record', kind: this.recKind(item === 'Voice note' ? 'note' : 'conversation'), started: running })
      }
    }
  }

  /** The kind already recording wins: the Record screen always shows the running one. */
  private recKind(k: 'conversation' | 'note'): 'conversation' | 'note' {
    const st = this.d.recorder?.status
    return st && st.state !== 'idle' ? st.kind : k
  }

  /** Today's text. A part that fails says so; when nothing loads (the hub can't be
   * reached), it fails, so Today never looks like an empty day while offline. */
  private async todayText(): Promise<string> {
    const hub = this.d.hub!
    const now = this.now()
    const from = startOfDay(now)
    const errors: unknown[] = []
    const failed = <T>(e: unknown): T | null => (errors.push(e), null)
    const [insight, events, lines, latest] = await Promise.all([
      hub.insight().catch((e) => failed<Record<string, unknown>>(e)),
      hub.calendarEvents(from, addDays(from, 1)).catch((e) => failed<CalendarEvent[]>(e)),
      this.todoLines().catch((e) => failed<S.TodoLine[]>(e)),
      hub.conversations({ limit: 1 }).then((c) => c[0] ?? null).catch((e) => failed<Conversation>(e)),
    ])
    if (events === null && lines === null) throw errors[0]
    const info = { ...this.info }
    if (events) info.next = S.nextEventLabel(events, now)
    if (lines) info.open = lines.filter((l) => !l.done).length
    this.setInfo(info)
    return S.todayText({ now, insight, events, todos: lines, latest })
  }

  private async todoLines(): Promise<S.TodoLine[]> {
    const hub = this.d.hub!
    const notes: TodoNote[] = await hub.todos()
    const hubLines = S.todoLines(notes, [])
    if (hubLines.length) return hubLines
    const items: ActionItem[] = await hub.actionItems('open')
    return S.todoLines([], items)
  }

  private async tickOff(line: S.TodoLine, lines: S.TodoLine[], page: number): Promise<void> {
    const todos: Screen = { name: 'todos', lines, page }
    await this.load(
      'To-dos',
      async () => {
        if (line.source === 'hub') {
          if (!(await this.d.hub!.toggleTodo(line.noteId!, line.index!, true))) throw new Error('the hub refused the change')
        } else await this.d.hub!.completeActionItem(line.itemId!)
        line.done = true
        this.setInfo({ ...this.info, open: lines.filter((l) => !l.done).length })
        return todos
      },
      todos,
      "Couldn't tick it off",
    )
  }

  /** The first page of conversations (`list` null), or the page after `list`'s current one.
   * Pages go by the oldest start time shown, so each is one hub call of PAGE_ROWS + 1. */
  private async loadConversations(list: (Screen & { name: 'conversations' }) | null): Promise<void> {
    const have = list ? list.pages.slice(0, list.page + 1) : []
    const more = list ? list.more.slice(0, list.page + 1) : []
    const shown = have[have.length - 1] ?? []
    const oldest = shown[shown.length - 1]?.started_at
    // `until` includes its own time, so the ones shown that started then come back too.
    const again = oldest ? shown.filter((c) => c.started_at === oldest).length : 0
    await this.load(
      'Conversations',
      async () => {
        const got = await this.d.hub!.conversations({ limit: S.PAGE_ROWS + 1 + again, until: oldest ?? undefined })
        const seen = new Set(have.flat().map((c) => c.id))
        const fresh = got.filter((c) => !seen.has(c.id))
        return {
          name: 'conversations',
          pages: [...have, fresh.slice(0, S.PAGE_ROWS)],
          more: [...more, fresh.length > S.PAGE_ROWS],
          page: have.length,
        }
      },
      list ?? { name: 'home' },
    )
  }

  private async openConversation(id: string): Promise<void> {
    const back = this.screen
    await this.load(
      'Conversation',
      async () => {
        const c = await this.d.hub!.conversation(id)
        // Not summarized yet (a fresh recording): show what was said instead.
        const said = c.summary ? [] : await this.d.hub!.transcript(id).catch(() => [])
        const title = c.title || 'Untitled'
        const text = S.conversationText(c, this.now(), said.slice(0, 60), S.headerShowsAll(title, this.now()))
        return { ...this.pagesScreen(title, text), back }
      },
      back,
    )
  }

  private pagesScreen(title: string, text: string, refresh?: () => Promise<string>): Screen & { name: 'pages' } {
    return {
      name: 'pages',
      title,
      pages: S.pages(title, text, this.now(), null).pages,
      page: 0,
      back: { name: 'home' },
      refresh,
      fetchedAt: this.now().getTime(),
    }
  }

  /** Shows "Loading…", runs `fetch`, then shows its screen (unless the user moved on). On
   * failure it says why (`failed`: what didn't work, else "Couldn't load …"), and a tap
   * tries again; double tap goes back to `from`. */
  private async load(title: string, fetch: () => Promise<Screen>, from: Screen = this.screen, failed?: string): Promise<void> {
    if (from.name === 'loading' || from.name === 'message') from = { name: 'home' }
    await this.go({ name: 'loading', title })
    const ticket = this.busy
    try {
      const next = await fetch()
      if (ticket !== this.busy) return
      if (next.name === 'pages' && next.back.name === 'home') next.back = from
      await this.go(next)
    } catch (e) {
      if (ticket !== this.busy) return
      const msg = e instanceof HubError ? e.message : String((e as Error)?.message ?? e)
      this.log(`load ${title} failed: ${msg}`)
      await this.go({
        name: 'message',
        title,
        text: `${failed ?? `Couldn't load ${title.toLowerCase()}`}:\n${msg}`,
        back: from,
        retry: () => this.load(title, fetch, from, failed),
      })
    }
  }

  // --------------------------------------------------------------- recording
  private async toggleRecording(s: Screen & { name: 'record' }): Promise<void> {
    const rec = this.d.recorder
    if (!rec) return
    const st = rec.status
    if (st.state === 'recording') {
      await rec.stop()
      return
    }
    if (st.state === 'finishing') return
    s.started = true
    await rec.start(s.kind)
    await this.render()
  }

  // ---------------------------------------------------------------- drawing
  private recStatus(): RecStatus | null {
    return this.d.recorder?.status ?? null
  }

  private render(): Promise<void> {
    return this.d.display.show(this.view()).catch((e) => this.log(`render failed: ${(e as Error).message}`))
  }

  view(): S.View {
    const s = this.screen
    const now = this.now()
    const rec = this.recStatus()
    switch (s.name) {
      case 'home':
        return S.home(now, rec, this.info)
      case 'pages':
        return { type: 'text', header: S.header(s.title, now, rec), body: s.pages[s.page] ?? '', footer: S.pageFooter(s.page, s.pages.length) }
      case 'todos':
        return S.todoList(s.lines, s.page, now, rec)
      case 'todo-confirm':
        return S.todoConfirm(s.line, now, rec)
      case 'conversations':
        return S.conversationList(s.pages[s.page] ?? [], s.page, s.more[s.page] ?? false, now, rec)
      case 'record': {
        const st = rec ?? { state: 'idle', kind: s.kind, sessionId: null, seconds: 0, sent: 0, queued: 0, levelDb: -90, message: 'no recorder', done: false }
        const started = s.started || !rec
        return {
          type: 'text',
          header: S.header(s.kind === 'note' ? 'Voice note' : 'Record', now, rec),
          body: S.recordText(st, s.kind, started),
          footer: S.recordFooter(st, started),
        }
      }
      case 'loading':
        return { type: 'text', header: S.header(s.title, now, rec), body: 'Loading…', footer: 'double-tap back' }
      case 'message':
        return S.message(s.title, s.text, now, rec, Boolean(s.retry))
    }
  }
}

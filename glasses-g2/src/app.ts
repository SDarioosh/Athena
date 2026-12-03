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
  | { name: 'pages'; title: string; pages: string[]; page: number; back: Screen }
  | { name: 'todos'; lines: S.TodoLine[] }
  | { name: 'todo-confirm'; line: S.TodoLine; lines: S.TodoLine[] }
  | { name: 'conversations'; items: Conversation[]; more: boolean }
  | { name: 'record'; kind: 'conversation' | 'note' }
  | { name: 'loading'; title: string }
  | { name: 'message'; title: string; text: string; back: Screen }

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
  private problem: string | null = null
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

  /** The header clock: call once a minute or so. */
  tick(): Promise<void> {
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
    if (input.kind === 'foreground') return this.render()
    if (!this.d.hub) {
      if (input.kind === 'double') this.d.exit()
      return
    }
    const s = this.screen
    if (input.kind === 'double') return this.back()
    switch (s.name) {
      case 'home':
        if (input.kind === 'select') return this.openHome(S.HOME_ITEMS[input.index] ?? 'Today')
        return
      case 'pages':
        if (input.kind === 'down' && s.page < s.pages.length - 1) s.page++
        else if (input.kind === 'up' && s.page > 0) s.page--
        else return
        return this.render()
      case 'todos':
        if (input.kind === 'select') {
          const line = s.lines[input.index]
          if (line && !line.done) return this.go({ name: 'todo-confirm', line, lines: s.lines })
        }
        return
      case 'todo-confirm':
        if (input.kind === 'click') return this.tickOff(s.line, s.lines)
        return
      case 'conversations':
        if (input.kind === 'select') {
          if (s.more && input.index === S.MAX_LIST - 1) return this.loadConversations(s.items)
          const c = s.items[input.index]
          if (c) return this.openConversation(c.id)
        }
        return
      case 'record':
        if (input.kind === 'click') return this.toggleRecording(s.kind)
        return
      case 'message':
        if (input.kind === 'click') return this.back()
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
    if (s.name === 'todo-confirm') return this.go({ name: 'todos', lines: s.lines })
    return this.go({ name: 'home' })
  }

  private go(s: Screen): Promise<void> {
    this.busy++
    this.screen = s
    return this.render()
  }

  private async openHome(item: S.HomeItem): Promise<void> {
    switch (item) {
      case 'Today':
        return this.load('Today', async () => this.todayPages())
      case 'Calendar':
        return this.load('Calendar', async () => {
          const from = startOfDay(this.now())
          const events = await this.d.hub!.calendarEvents(from, addDays(from, 7))
          return this.pagesScreen('Calendar', S.calendarText(events, this.now()))
        })
      case 'To-dos':
        return this.load('To-dos', async () => ({ name: 'todos', lines: await this.todoLines() }))
      case 'Conversations':
        return this.loadConversations([])
      case 'Record conversation':
        return this.go({ name: 'record', kind: this.recKind('conversation') })
      case 'Voice note':
        return this.go({ name: 'record', kind: this.recKind('note') })
    }
  }

  /** The kind already recording wins: the Record screen always shows the running one. */
  private recKind(k: 'conversation' | 'note'): 'conversation' | 'note' {
    const st = this.d.recorder?.status
    return st && st.state !== 'idle' ? st.kind : k
  }

  private async todayPages(): Promise<Screen> {
    const hub = this.d.hub!
    const now = this.now()
    const from = startOfDay(now)
    const [insight, events, lines, latest] = await Promise.all([
      hub.insight().catch(() => null),
      hub.calendarEvents(from, addDays(from, 1)).catch(() => [] as CalendarEvent[]),
      this.todoLines().catch(() => [] as S.TodoLine[]),
      hub.conversations({ limit: 1 }).then((c) => c[0] ?? null).catch(() => null),
    ])
    return this.pagesScreen('Today', S.todayText({ now, insight, events, todos: lines, latest }))
  }

  private async todoLines(): Promise<S.TodoLine[]> {
    const hub = this.d.hub!
    const notes: TodoNote[] = await hub.todos()
    const hubLines = S.todoLines(notes, [])
    if (hubLines.length) return hubLines
    const items: ActionItem[] = await hub.actionItems('open')
    return S.todoLines([], items)
  }

  private async tickOff(line: S.TodoLine, lines: S.TodoLine[]): Promise<void> {
    await this.load('To-dos', async () => {
      if (line.source === 'hub') await this.d.hub!.toggleTodo(line.noteId!, line.index!, true)
      else await this.d.hub!.completeActionItem(line.itemId!)
      line.done = true
      return { name: 'todos', lines }
    })
  }

  private async loadConversations(have: Conversation[]): Promise<void> {
    await this.load('Conversations', async () => {
      const oldest = have[have.length - 1]?.started_at
      const page = await this.d.hub!.conversations({ limit: S.MAX_LIST, until: oldest ?? undefined })
      const fresh = page.filter((c) => !have.some((h) => h.id === c.id))
      // Older…: the list shows the next page in place of the one before (the firmware's
      // list is at most 20 rows).
      const items = have.length ? fresh : page
      return { name: 'conversations', items: items.slice(0, S.MAX_LIST - 1), more: items.length >= S.MAX_LIST - 1 }
    })
  }

  private async openConversation(id: string): Promise<void> {
    const back = this.screen
    await this.load('Conversation', async () => {
      const c = await this.d.hub!.conversation(id)
      // Not summarized yet (a fresh recording): show what was said instead.
      const said = c.summary ? [] : await this.d.hub!.transcript(id).catch(() => [])
      return { ...this.pagesScreen(c.title || 'Conversation', S.conversationText(c, this.now(), said.slice(0, 60))), back }
    })
  }

  private pagesScreen(title: string, text: string): Screen & { name: 'pages' } {
    const back = this.screen.name === 'loading' ? { name: 'home' as const } : this.screen
    return { name: 'pages', title, pages: S.pages(title, text, this.now(), null).pages, page: 0, back }
  }

  /** Shows "Loading…", runs `fetch`, then shows its screen (unless the user moved on). */
  private async load(title: string, fetch: () => Promise<Screen>): Promise<void> {
    const from = this.screen
    await this.go({ name: 'loading', title })
    const ticket = this.busy
    try {
      const next = await fetch()
      if (ticket !== this.busy) return
      if (next.name === 'pages' && next.back.name === 'loading') next.back = from.name === 'loading' ? { name: 'home' } : from
      this.problem = null
      await this.go(next)
    } catch (e) {
      if (ticket !== this.busy) return
      const msg = e instanceof HubError ? e.message : String((e as Error)?.message ?? e)
      this.log(`load ${title} failed: ${msg}`)
      this.problem = msg
      await this.go({ name: 'message', title, text: `Couldn't load ${title.toLowerCase()}:\n${msg}`, back: { name: 'home' } })
    }
  }

  // --------------------------------------------------------------- recording
  private async toggleRecording(kind: 'conversation' | 'note'): Promise<void> {
    const rec = this.d.recorder
    if (!rec) return
    const st = rec.status
    if (st.state === 'recording') {
      await rec.stop()
      return
    }
    if (st.state === 'finishing') return
    await rec.start(kind)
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
        return S.home(now, rec, this.problem)
      case 'pages':
        return { type: 'text', header: S.header(s.title, now, rec), body: s.pages[s.page] ?? '', footer: S.pageFooter(s.page, s.pages.length) }
      case 'todos':
        return S.todoList(s.lines, now, rec)
      case 'todo-confirm':
        return {
          type: 'text',
          header: S.header('To-dos', now, rec),
          body: `Tick off?\n\n□ ${s.line.text}${s.line.list ? `\n\n(${s.line.list})` : ''}`,
          footer: 'tap done · double-tap cancel',
        }
      case 'conversations':
        return S.conversationList(s.items, now, rec, s.more)
      case 'record': {
        const st = rec ?? { state: 'idle', kind: s.kind, sessionId: null, seconds: 0, sent: 0, queued: 0, levelDb: -90, message: 'no recorder', done: false }
        return { type: 'text', header: S.header(s.kind === 'note' ? 'Voice note' : 'Record', now, rec), body: S.recordText(st, s.kind), footer: S.recordFooter(st) }
      }
      case 'loading':
        return { type: 'text', header: S.header(s.title, now, rec), body: 'Loading…', footer: 'double-tap back' }
      case 'message':
        return { type: 'text', header: S.header(s.title, now, rec), body: s.text, footer: 'tap or double-tap back' }
    }
  }
}

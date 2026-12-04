// What each glasses screen says: pure functions from hub data to a View, so they're tested
// without glasses. The renderer (glasses.ts) turns a View into SDK containers.
//
// Layout on the 576 x 288 canvas (one LVGL font, 27 px lines):
//   header  y 0..32    one line: the screen's name, the clock, "● REC 01:23" while recording
//   body    y 32..256  a list (40 px rows, the firmware scrolls it) or 8 lines of text
//   footer  y 256..288 one line: what the gestures do here

import type { ActionItem, CalendarEvent, Conversation, Segment, TodoNote } from './hub'
import type { RecStatus } from './recorder'
import { clock, dayKey, dayLabel, duration, hhmm, parseTime, when } from './format'
import { getTextWidth } from '@evenrealities/pretext'
import { clampLines, fit, fitLine, oneLine, paginate } from './text'

export const W = 576
export const HEADER_H = 32
export const FOOTER_H = 32
export const BODY_Y = HEADER_H
export const BODY_H = 288 - HEADER_H - FOOTER_H
export const BODY_PAD = 4
export const BODY_TEXT_W = W - 2 * BODY_PAD
export const BODY_LINES = Math.floor((BODY_H - 2 * BODY_PAD) / 27) // 8
export const LIST_TEXT_W = W - 2 * 12 - 8 // list rows pad 12 px a side, keep a margin
export const MAX_LIST = 20 // the firmware's limit
/** A list row longer than this (UTF-8 bytes) makes the firmware reject the whole list. */
export const MAX_ROW_BYTES = 63
/** Rows of one page of a long list, leaving room for "‹ Previous" and "Next ›". */
export const PAGE_ROWS = MAX_LIST - 2

export interface ListView {
  type: 'list'
  header: string
  items: string[]
  footer: string
}

export interface TextView {
  type: 'text'
  header: string
  body: string
  footer: string
}

export type View = ListView | TextView

// ------------------------------------------------------------------- header
/** The screen's name on the left, the clock (and REC) on the right. The font isn't
 * monospaced and has no right alignment, so the gap is spaces measured in pixels. */
export function header(title: string, now: Date, rec?: RecStatus | null): string {
  let right = hhmm(now)
  if (rec && rec.state !== 'idle') right = `${rec.state === 'finishing' ? '■ SAVING' : '● REC'} ${clock(rec.seconds)}   ${right}`
  const room = W - 2 * BODY_PAD - 4
  const rw = getTextWidth(right)
  const left = fit(title, room - rw - 24)
  const space = getTextWidth(' ') || 6
  return left + ' '.repeat(Math.max(2, Math.floor((room - getTextWidth(left) - rw) / space))) + right
}

// -------------------------------------------------------------------- lists
const utf8 = new TextEncoder()

/** `text` cut to `maxBytes` of UTF-8 (whole characters), with "..." when cut. */
export function capBytes(text: string, maxBytes = MAX_ROW_BYTES): string {
  if (utf8.encode(text).length <= maxBytes) return text
  const chars = Array.from(text.replace(/\.\.\.$/, ''))
  while (chars.length && utf8.encode(chars.join('') + '...').length > maxBytes) chars.pop()
  return chars.join('').trimEnd() + '...'
}

/** One list row: one line that fits the row's width and the firmware's byte limit. */
export function row(text: string): string {
  return capBytes(fit(text, LIST_TEXT_W))
}

/** What each row of a list stands for: an item's index, or the page turners. */
export type Slot = number | 'prev' | 'next'

export function listSlots(count: number, prev: boolean, next: boolean): Slot[] {
  const slots: Slot[] = prev ? ['prev'] : []
  for (let i = 0; i < count; i++) slots.push(i)
  if (next) slots.push('next')
  return slots
}

/** The part of a list held in memory that one page shows: all of it when it fits in one
 * list, else PAGE_ROWS rows a page with "‹ Previous" / "Next ›" rows. */
export function listWindow(total: number, page: number): { start: number; end: number; prev: boolean; next: boolean; pages: number } {
  if (total <= MAX_LIST) return { start: 0, end: total, prev: false, next: false, pages: 1 }
  const pages = Math.ceil(total / PAGE_ROWS)
  const p = Math.max(0, Math.min(page, pages - 1))
  const start = p * PAGE_ROWS
  const end = Math.min(total, start + PAGE_ROWS)
  return { start, end, prev: p > 0, next: end < total, pages }
}

function rowsOf(slots: Slot[], item: (i: number) => string, prev: string, next: string): string[] {
  return slots.map((s) => (s === 'prev' ? prev : s === 'next' ? next : row(item(s))))
}

// --------------------------------------------------------------------- home
export const HOME_ITEMS = ['Today', 'Calendar', 'To-dos', 'Conversations', 'Record conversation', 'Voice note'] as const
export type HomeItem = (typeof HOME_ITEMS)[number]

/** What Home's rows say at a glance, from the last fetch (each part unknown until then). */
export interface HomeInfo {
  /** The next event today, "14:30 Standup". */
  next?: string | null
  /** Open to-dos. */
  open?: number | null
}

/** Home's rows and what each one opens. While recording, one row stands for the running
 * recording instead of the two "start" rows. */
export function homeEntries(rec: RecStatus | null, info: HomeInfo = {}): { items: string[]; keys: HomeItem[] } {
  const keys: HomeItem[] = [...HOME_ITEMS]
  const items: string[] = keys.map((k) => {
    if (k === 'Today' && info.next) return `Today · next ${info.next}`
    if (k === 'To-dos' && typeof info.open === 'number') return `To-dos (${info.open})`
    return k
  })
  if (rec && rec.state !== 'idle') {
    keys.splice(4, 2, rec.kind === 'note' ? 'Voice note' : 'Record conversation')
    items.splice(4, 2, `● Recording ${rec.kind === 'note' ? 'voice note' : 'conversation'}`)
  }
  return { items: items.map(row), keys }
}

export function home(now: Date, rec: RecStatus | null, info: HomeInfo = {}): ListView {
  return {
    type: 'list',
    header: header('Athena', now, rec),
    items: homeEntries(rec, info).items,
    footer: 'tap open · double-tap exit',
  }
}

/** The next event still to start today, for Home's Today row. */
export function nextEventLabel(events: CalendarEvent[], now: Date): string | null {
  const next = events
    .map((e) => ({ e, s: eventStart(e) }))
    .filter((x): x is { e: CalendarEvent; s: Date } => x.s !== null && !isAllDay(x.e) && dayKey(x.s) === dayKey(now) && x.s >= now)
    .sort((a, b) => a.s.getTime() - b.s.getTime())[0]
  return next ? `${hhmm(next.s)} ${oneLine(str(next.e.summary) || '(no title)')}` : null
}

export function notPaired(origin: string): TextView {
  return {
    type: 'text',
    header: 'Athena',
    body: paginate(
      'Not paired with Odysseus yet.\n\nOn the phone: open Athena in Even Hub, paste the pairing link from Odysseus (Settings → Integrations → Pair a phone) and tap Pair.' +
        (origin ? `\n\nThe hub must allow ${origin}` : ''),
      BODY_TEXT_W,
      BODY_LINES,
    )[0],
    footer: 'double-tap exit',
  }
}

// ------------------------------------------------------------- text pages
export function pages(title: string, text: string, now: Date, rec: RecStatus | null): { header: string; pages: string[] } {
  return { header: header(title, now, rec), pages: paginate(text, BODY_TEXT_W, BODY_LINES) }
}

export function pageFooter(page: number, total: number, extra = 'double-tap back'): string {
  if (total <= 1) return extra
  const arrows = `${page > 0 ? '▲' : ' '}${page < total - 1 ? '▼' : ' '}`
  return `${page + 1}/${total} ${arrows}  swipe pages · ${extra}`
}

// -------------------------------------------------------------------- today
export function todayText(opts: {
  now: Date
  insight: Record<string, unknown> | null
  /** null: the calendar couldn't be loaded (not the same as an empty day). */
  events: CalendarEvent[] | null
  /** null: the to-dos couldn't be loaded. */
  todos: TodoLine[] | null
  latest: Conversation | null
}): string {
  const { now } = opts
  const out: string[] = []
  const headline = str(opts.insight?.headline)
  if (headline) out.push(headline, '')
  const focus = Array.isArray(opts.insight?.focus) ? (opts.insight!.focus as Record<string, unknown>[]) : []
  for (const f of focus.slice(0, 3)) {
    const t = str(f.title) || str(f.why)
    if (t) out.push(fitLine(`• ${oneLine(t)}`, BODY_TEXT_W))
  }
  if (focus.length) out.push('')
  if (opts.events === null) {
    out.push("Couldn't load the calendar.")
  } else {
    const today = sortedEvents(opts.events).filter(({ e, s }) => (isAllDay(e) ? allDayOn(e, s, now) : dayKey(s) === dayKey(now) && (eventEnd(e) ?? s) >= now))
    out.push(today.length ? 'Next today:' : 'Nothing more on the calendar today.')
    for (const { e } of today.slice(0, TODAY_ROWS)) out.push(fitLine(`  ${eventLine(e)}`, BODY_TEXT_W))
    if (today.length > TODAY_ROWS) out.push(`  + ${today.length - TODAY_ROWS} more under Calendar`)
  }
  if (opts.todos === null) {
    out.push('', "Couldn't load the to-dos.")
  } else {
    const open = opts.todos.filter((t) => !t.done)
    out.push('', open.length ? `${open.length} open to-do${open.length === 1 ? '' : 's'}:` : 'No open to-dos.')
    for (const t of open.slice(0, 3)) out.push(fitLine(`  □ ${oneLine(t.text)}`, BODY_TEXT_W))
  }
  if (opts.latest) {
    const at = parseTime(opts.latest.started_at)
    out.push('', fitLine(`Last recorded: ${at ? `${when(at, now)} · ` : ''}${opts.latest.title || 'Untitled'}`, BODY_TEXT_W))
  }
  return out.join('\n')
}

// ----------------------------------------------------------------- calendar
/** Events of Today's "Next today" (the rest are under Calendar). */
const TODAY_ROWS = 4

/** Events with a start, earliest first; all-day events first on their day. */
function sortedEvents(events: CalendarEvent[]): { e: CalendarEvent; s: Date }[] {
  return events
    .map((e) => ({ e, s: eventStart(e) }))
    .filter((x): x is { e: CalendarEvent; s: Date } => x.s !== null)
    .sort((a, b) => a.s.getTime() - b.s.getTime() || Number(isAllDay(b.e)) - Number(isAllDay(a.e)))
}

/** An all-day event covers `now`'s day: it starts that day, or it started before and its
 * (exclusive) end date is later. */
function allDayOn(e: CalendarEvent, s: Date, now: Date): boolean {
  if (dayKey(s) === dayKey(now)) return true
  const end = eventEnd(e)
  return s < now && end !== null && end > now
}

export function eventStart(e: CalendarEvent): Date | null {
  return parseTime(e.dtstart ?? e.start)
}
function eventEnd(e: CalendarEvent): Date | null {
  return parseTime(e.dtend ?? e.end)
}
function isAllDay(e: CalendarEvent): boolean {
  return Boolean(e.all_day) || /^\d{4}-\d{2}-\d{2}$/.test(String(e.dtstart ?? e.start ?? ''))
}
function eventLine(e: CalendarEvent): string {
  const s = eventStart(e)
  const time = isAllDay(e) || !s ? 'all day' : hhmm(s)
  const loc = str(e.location) ? ` · ${oneLine(str(e.location))}` : ''
  return `${time}  ${oneLine(str(e.summary) || '(no title)')}${loc}`
}

export function calendarText(events: CalendarEvent[], now: Date): string {
  const sorted = sortedEvents(events)
  if (!sorted.length) return 'Nothing on the calendar this week.'
  const out: string[] = []
  let day = ''
  for (const { e, s } of sorted) {
    if (dayKey(s) !== day) {
      if (day) out.push('')
      day = dayKey(s)
      out.push(`${dayLabel(s, now)}`)
    }
    out.push(`  ${eventLine(e)}`)
  }
  return out.join('\n')
}

// ------------------------------------------------------------------- to-dos
/** One open (or just ticked) line on the To-dos screen, from the hub or from Athena. */
export interface TodoLine {
  text: string
  done: boolean
  source: 'hub' | 'athena'
  noteId?: string
  index?: number
  itemId?: number
  list?: string
}

/** The hub's checklists (what the owner sees in Odysseus) first; Athena's open action
 * items only when the hub has no checklist items (the hub files Athena's explicit items
 * into its own lists, so showing both would repeat them). */
export function todoLines(notes: TodoNote[], items: ActionItem[]): TodoLine[] {
  const hub: TodoLine[] = []
  const ordered = [...notes].sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)))
  for (const n of ordered) {
    ;(n.items ?? []).forEach((it, index) => {
      if (!it.done && it.text?.trim()) hub.push({ text: it.text, done: false, source: 'hub', noteId: n.id, index, list: n.title })
    })
  }
  if (hub.length) return hub
  return items
    .filter((i) => (i.status ?? 'open') === 'open')
    .map((i) => ({ text: str(i.title) || i.text, done: false, source: 'athena' as const, itemId: i.id }))
}

/** The rows of one page of to-dos and what each stands for (an index into `lines`). */
export function todoSlots(lines: TodoLine[], page: number): Slot[] {
  const w = listWindow(lines.length, page)
  return listSlots(w.end - w.start, w.prev, w.next).map((s) => (typeof s === 'number' ? s + w.start : s))
}

export function todoList(lines: TodoLine[], page: number, now: Date, rec: RecStatus | null): ListView {
  const w = listWindow(lines.length, page)
  const open = lines.filter((l) => !l.done).length
  const where = w.pages > 1 ? ` · ${Math.floor(w.start / PAGE_ROWS) + 1}/${w.pages}` : ''
  return {
    type: 'list',
    header: header(`To-dos (${open})${where}`, now, rec),
    items: lines.length
      ? rowsOf(todoSlots(lines, page), (i) => `${lines[i].done ? '■' : '□'} ${lines[i].text}`, '‹ Previous', 'Next ›')
      : ['Nothing to do'],
    footer: lines.length ? 'tap tick off · double-tap back' : 'double-tap back',
  }
}

// ------------------------------------------------------------ conversations
export function conversationRow(c: Conversation, now: Date): string {
  const at = parseTime(c.started_at)
  const mark = c.kind === 'note' ? '♪ ' : ''
  return row(`${at ? `${when(at, now)} · ` : ''}${mark}${c.title || 'Untitled'}`)
}

/** One page of conversations (at most PAGE_ROWS), "‹ Newer" on every page but the first,
 * "Older ›" when the hub has more. */
export function conversationSlots(convs: Conversation[], page: number, more: boolean): Slot[] {
  return listSlots(Math.min(convs.length, PAGE_ROWS), page > 0, more)
}

export function conversationList(convs: Conversation[], page: number, more: boolean, now: Date, rec: RecStatus | null): ListView {
  const slots = conversationSlots(convs, page, more)
  return {
    type: 'list',
    header: header(page > 0 ? `Conversations  p. ${page + 1}` : 'Conversations', now, rec),
    items: slots.length ? rowsOf(slots, (i) => conversationRow(convs[i], now), '‹ Newer', 'Older ›') : ['No conversations yet'],
    footer: 'tap read · double-tap back',
  }
}

/** Whether the header shows `title` whole (then a page needn't repeat it). */
export function headerShowsAll(title: string, now: Date): boolean {
  return header(title, now).startsWith(oneLine(title) + ' ')
}

/** A conversation: its summary, key points and to-dos; before Athena has summarized it
 * (a fresh recording), what was said (`transcript`), so it can be read right away. */
export function conversationText(c: Conversation, now: Date, transcript: Segment[] = [], titleInHeader = false): string {
  const out: string[] = titleInHeader ? [] : [oneLine(c.title || 'Untitled')]
  const s = parseTime(c.started_at)
  const e = parseTime(c.ended_at)
  if (s) out.push(`${dayLabel(s, now)} ${hhmm(s)}${e ? ` · ${duration((e.getTime() - s.getTime()) / 1000)}` : ''}`)
  const people = peopleOf(c)
  if (people.length) out.push(`With ${people.join(', ')}`)
  const summary = str(c.summary)
  if (summary) out.push('', summary)
  const points = listOfStrings(c.key_points)
  if (points.length) {
    out.push('', 'Key points:')
    for (const p of points) out.push(`• ${p}`)
  }
  const items = (Array.isArray(c.action_items) ? c.action_items : []) as ActionItem[]
  if (items.length) {
    out.push('', 'To-dos:')
    for (const i of items) out.push(`${(i.status ?? 'open') === 'open' ? '□' : '■'} ${oneLine(str(i.title) || i.text)}`)
  }
  if (!summary && !points.length) {
    const said = transcript.filter((t) => t.text?.trim())
    if (said.length) {
      out.push('', 'Not summarized yet. What was said:')
      const speakers = new Set(said.map((t) => t.speaker ?? ''))
      for (const t of said) out.push(speakers.size > 1 && t.speaker ? `${t.speaker}: ${oneLine(t.text)}` : oneLine(t.text))
    } else {
      out.push('', 'Not summarized yet.')
    }
  }
  return out.join('\n')
}

function peopleOf(c: Conversation): string[] {
  const p = c.people as unknown
  const names = listOfStrings(p).length
    ? listOfStrings(p)
    : Array.isArray(p)
      ? (p as { name?: string }[]).map((x) => str(x?.name)).filter(Boolean)
      : []
  return names.slice(0, 5)
}

// ---------------------------------------------------------------- recording
/** The Record screen. `started`: a recording was started from this visit of the screen,
 * so its result (saved, or why it stopped) is shown; otherwise an idle screen is fresh. */
export function recordText(st: RecStatus, kind: 'conversation' | 'note', started = true): string {
  const what = kind === 'note' ? 'Voice note' : 'Conversation'
  if (st.state === 'idle' && !started) return [`${what}`, '', 'Tap to start recording.'].join('\n')
  if (st.state === 'recording') {
    return [
      `● Recording ${what.toLowerCase()}`,
      '',
      `${clock(st.seconds)}`,
      level(st.levelDb),
      '',
      `${st.sent} part${st.sent === 1 ? '' : 's'} sent${st.queued ? ` · ${st.queued} waiting` : ''}`,
      st.message ? fit(st.message, BODY_TEXT_W) : '',
    ].join('\n')
  }
  if (st.state === 'finishing') {
    return [`■ Saving ${what.toLowerCase()}…`, '', clock(st.seconds), '', `${st.sent} sent · ${st.queued} waiting`, st.message ? fit(st.message, BODY_TEXT_W) : ''].join('\n')
  }
  if (st.done) {
    return [`${what} saved: ${clock(st.seconds)}`, '', 'Athena is transcribing and summarizing it; it shows under Conversations in a few minutes.', st.message ? `\n${fit(st.message, BODY_TEXT_W)}` : ''].join('\n')
  }
  return [`${what}`, '', st.message ? clampLines(st.message, BODY_TEXT_W, 4) : 'Tap to start recording.'].join('\n')
}

export function recordFooter(st: RecStatus, started = true): string {
  if (st.state === 'recording') return 'tap stop & save · double-tap back'
  if (st.state === 'finishing') return 'saving… · double-tap back'
  if (started && st.done) return 'tap or double-tap back'
  if (started && st.message) return 'tap try again · double-tap back'
  return 'tap record · double-tap back'
}

// ------------------------------------------------------------ small screens
/** "Tick off?" with the to-do (cut to fit the screen) and its list. */
export function todoConfirm(line: TodoLine, now: Date, rec: RecStatus | null): TextView {
  const list = line.list ? `\n\n(${fit(line.list, BODY_TEXT_W - 20)})` : ''
  return {
    type: 'text',
    header: header('To-dos', now, rec),
    body: `Tick off?\n\n${clampLines(`□ ${oneLine(line.text)}`, BODY_TEXT_W, BODY_LINES - (list ? 4 : 2))}${list}`,
    footer: 'tap done · double-tap cancel',
  }
}

/** A screen that says something (why a screen couldn't load), cut to fit one page. */
export function message(title: string, text: string, now: Date, rec: RecStatus | null, retry: boolean): TextView {
  return {
    type: 'text',
    header: header(title, now, rec),
    body: clampLines(text, BODY_TEXT_W, BODY_LINES),
    footer: retry ? 'tap try again · double-tap back' : 'tap or double-tap back',
  }
}

/** A 20-step level meter, -60..0 dBFS. */
export function level(db: number): string {
  const n = Math.max(0, Math.min(20, Math.round(((db + 60) / 60) * 20)))
  return '█'.repeat(n) + '─'.repeat(20 - n)
}

// ------------------------------------------------------------------- utils
function str(v: unknown): string {
  return typeof v === 'string' ? v : ''
}

function listOfStrings(v: unknown): string[] {
  if (typeof v === 'string') {
    try {
      return listOfStrings(JSON.parse(v))
    } catch {
      return v ? [v] : []
    }
  }
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.trim() !== '') : []
}

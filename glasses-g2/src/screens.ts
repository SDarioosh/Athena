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
import { fit, oneLine, paginate } from './text'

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

// --------------------------------------------------------------------- home
export const HOME_ITEMS = ['Today', 'Calendar', 'To-dos', 'Conversations', 'Record conversation', 'Voice note'] as const
export type HomeItem = (typeof HOME_ITEMS)[number]

export function home(now: Date, rec: RecStatus | null, problem?: string | null): ListView {
  const items: string[] = [...HOME_ITEMS]
  if (rec && rec.state !== 'idle') items[4] = rec.kind === 'note' ? 'Recording voice note…' : 'Recording…'
  return {
    type: 'list',
    header: header('Athena', now, rec),
    items,
    footer: fit(problem ? `! ${problem}` : 'tap open · double-tap exit', W - 16),
  }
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
  events: CalendarEvent[]
  todos: TodoLine[]
  latest: Conversation | null
}): string {
  const { now } = opts
  const out: string[] = []
  const headline = str(opts.insight?.headline)
  if (headline) out.push(headline, '')
  const focus = Array.isArray(opts.insight?.focus) ? (opts.insight!.focus as Record<string, unknown>[]) : []
  for (const f of focus.slice(0, 3)) {
    const t = str(f.title) || str(f.why)
    if (t) out.push(`• ${oneLine(t)}`)
  }
  if (focus.length) out.push('')
  const today = opts.events.filter((e) => {
    const s = eventStart(e)
    return s && dayKey(s) === dayKey(now) && (eventEnd(e) ?? s) >= now
  })
  out.push(today.length ? 'Next today:' : 'Nothing more on the calendar today.')
  for (const e of today.slice(0, 4)) out.push(`  ${eventLine(e)}`)
  const open = opts.todos.filter((t) => !t.done)
  out.push('', open.length ? `${open.length} open to-do${open.length === 1 ? '' : 's'}:` : 'No open to-dos.')
  for (const t of open.slice(0, 3)) out.push(`  □ ${oneLine(t.text)}`)
  if (opts.latest) out.push('', `Last recorded: ${oneLine(opts.latest.title || 'untitled')} (${when(parseTime(opts.latest.started_at) ?? now, now)})`)
  return out.join('\n')
}

// ----------------------------------------------------------------- calendar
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
  const sorted = events
    .map((e) => ({ e, s: eventStart(e) }))
    .filter((x): x is { e: CalendarEvent; s: Date } => x.s !== null)
    .sort((a, b) => a.s.getTime() - b.s.getTime())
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

export function todoList(lines: TodoLine[], now: Date, rec: RecStatus | null): ListView {
  const shown = lines.slice(0, MAX_LIST)
  return {
    type: 'list',
    header: header(`To-dos (${lines.filter((l) => !l.done).length})`, now, rec),
    items: shown.length ? shown.map((l) => fit(`${l.done ? '■' : '□'} ${l.text}`, LIST_TEXT_W)) : ['Nothing to do'],
    footer: shown.length ? 'tap tick off · double-tap back' : 'double-tap back',
  }
}

// ------------------------------------------------------------ conversations
export function conversationRow(c: Conversation, now: Date): string {
  const at = parseTime(c.started_at)
  const mark = c.kind === 'note' ? '♪ ' : ''
  return fit(`${at ? `${when(at, now)} · ` : ''}${mark}${c.title || 'Untitled'}`, LIST_TEXT_W)
}

export function conversationList(convs: Conversation[], now: Date, rec: RecStatus | null, more: boolean): ListView {
  const rows = convs.slice(0, more ? MAX_LIST - 1 : MAX_LIST).map((c) => conversationRow(c, now))
  if (more) rows.push('Older…')
  return {
    type: 'list',
    header: header('Conversations', now, rec),
    items: rows.length ? rows : ['No conversations yet'],
    footer: 'tap read · double-tap back',
  }
}

/** A conversation: its summary, key points and to-dos; before Athena has summarized it
 * (a fresh recording), what was said (`transcript`), so it can be read right away. */
export function conversationText(c: Conversation, now: Date, transcript: Segment[] = []): string {
  const out: string[] = [oneLine(c.title || 'Untitled')]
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
export function recordText(st: RecStatus, kind: 'conversation' | 'note'): string {
  const what = kind === 'note' ? 'Voice note' : 'Conversation'
  if (st.state === 'recording') {
    return [
      `● Recording ${what.toLowerCase()}`,
      '',
      `${clock(st.seconds)}`,
      level(st.levelDb),
      '',
      `${st.sent} part${st.sent === 1 ? '' : 's'} sent${st.queued ? ` · ${st.queued} waiting` : ''}`,
      st.message ? oneLine(st.message) : '',
    ].join('\n')
  }
  if (st.state === 'finishing') return [`■ Saving ${what.toLowerCase()}…`, '', clock(st.seconds), '', `${st.sent} sent · ${st.queued} waiting`].join('\n')
  if (st.done) return [`${what} saved: ${clock(st.seconds)}`, '', 'Athena is transcribing and summarizing it; it shows under Conversations in a few minutes.', st.message ? `\n${oneLine(st.message)}` : ''].join('\n')
  return [`${what}`, '', st.message ? oneLine(st.message) : 'Tap to start recording.'].join('\n')
}

export function recordFooter(st: RecStatus): string {
  if (st.state === 'recording') return 'tap stop & save · double-tap back'
  if (st.state === 'finishing') return 'saving… · double-tap back'
  return 'tap record · double-tap back'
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

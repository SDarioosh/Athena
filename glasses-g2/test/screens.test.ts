import { describe, expect, it } from 'vitest'
import { getTextWidth, measureTextWrap } from '@evenrealities/pretext'
import { OsEventTypeList, type EvenHubEvent } from '@evenrealities/even_hub_sdk'
import * as S from '../src/screens'
import { clampLines, paginate, wrap } from '../src/text'
import { needsRebuild, page, toInput } from '../src/glasses'
import type { RecStatus } from '../src/recorder'

const NOW = new Date(2026, 11, 3, 14, 5)
const ev = (x: object) => x as EvenHubEvent
const rec = (o: Partial<RecStatus> = {}): RecStatus => ({ state: 'idle', kind: 'conversation', sessionId: null, seconds: 0, sent: 0, queued: 0, levelDb: -90, message: null, done: false, ...o })

describe('text', () => {
  it('wraps to the box and paginates to 8 lines', () => {
    const long = Array.from({ length: 60 }, (_, i) => `word${i}`).join(' ') + '\n\nSecond paragraph ' + 'x'.repeat(200)
    for (const line of wrap(long, S.BODY_TEXT_W)) expect(measureTextWrap(line, S.BODY_TEXT_W).lineCount).toBeLessThanOrEqual(1)
    const pages = paginate(long, S.BODY_TEXT_W, S.BODY_LINES)
    expect(pages.length).toBeGreaterThan(1)
    for (const p of pages) {
      expect(p.split('\n').length).toBeLessThanOrEqual(S.BODY_LINES)
      expect(measureTextWrap(p, S.BODY_TEXT_W).height).toBeLessThanOrEqual(S.BODY_H - 2 * S.BODY_PAD)
      expect(p.length).toBeLessThanOrEqual(1000) // rebuildPageContainer's limit
    }
  })

  it('never makes zero pages', () => {
    expect(paginate('', 500, 8)).toEqual([''])
  })
  it("doesn't end a page with a heading whose lines are on the next page", () => {
    const text = ['one', 'two', 'three', 'four', 'five', 'six', '', 'Key points:', '• a', '• b'].join('\n')
    const pages = paginate(text, S.BODY_TEXT_W, 8)
    expect(pages[0].split('\n').pop()).toBe('six')
    expect(pages[1].startsWith('Key points:')).toBe(true)
  })

  it('clamps text to a number of lines, marking the cut', () => {
    const t = clampLines('word '.repeat(200), S.BODY_TEXT_W, 3)
    expect(t.split('\n').length).toBe(3)
    expect(t.endsWith('...')).toBe(true)
    expect(clampLines('short', S.BODY_TEXT_W, 3)).toBe('short')
  })
})

describe('screens', () => {
  it('fits the header on one line with the clock and REC', () => {
    const h = S.header('A very long conversation title that goes on and on and on', NOW, rec({ state: 'recording', seconds: 83 }))
    expect(h).toContain('● REC 01:23')
    expect(h.endsWith('14:05')).toBe(true)
    expect(getTextWidth(h)).toBeLessThanOrEqual(S.W - 2 * 2)
  })

  it('home lists the six entries and shows a running recording as one row', () => {
    expect(S.home(NOW, null).items).toEqual([...S.HOME_ITEMS])
    const v = S.home(NOW, rec({ state: 'recording', kind: 'note' }))
    expect(v.items).toEqual(['Today', 'Calendar', 'To-dos', 'Conversations', '● Recording voice note'])
    expect(S.homeEntries(rec({ state: 'recording', kind: 'note' })).keys[4]).toBe('Voice note')
    expect(v.footer).toBe('tap open · double-tap exit')
  })

  it('home rows show the next event and open to-dos', () => {
    expect(S.home(NOW, null, { next: '15:00 Standup', open: 3 }).items.slice(0, 3)).toEqual(['Today · next 15:00 Standup', 'Calendar', 'To-dos (3)'])
    const events = [
      { summary: 'Past', dtstart: new Date(2026, 11, 3, 9, 0).toISOString() },
      { summary: 'Later', dtstart: new Date(2026, 11, 3, 17, 0).toISOString() },
      { summary: 'Soon', dtstart: new Date(2026, 11, 3, 15, 0).toISOString() },
      { summary: 'Holiday', dtstart: '2026-12-03', all_day: true },
    ]
    expect(S.nextEventLabel(events, NOW)).toBe('15:00 Soon')
    expect(S.nextEventLabel([], NOW)).toBeNull()
  })

  it('Today lists the day in time order, all-day events too, one line each', () => {
    const at = (h: number) => new Date(2026, 11, 3, h, 0).toISOString()
    const events = [
      { summary: 'Late', dtstart: at(20) },
      { summary: 'Soon', dtstart: at(15) },
      { summary: 'Birthday', dtstart: '2026-12-03', all_day: true },
      { summary: 'Trip', dtstart: '2026-12-02', dtend: '2026-12-05', all_day: true },
      { summary: 'A very long dinner with friends at the restaurant down by the harbour wall', dtstart: at(18), location: 'Harbour' },
      { summary: 'Later still', dtstart: at(21) },
      { summary: 'Last', dtstart: at(22) },
    ]
    const t = S.todayText({ now: NOW, insight: null, events, todos: [], latest: null })
    const lines = t.split('\n')
    const i = lines.indexOf('Next today:')
    expect(lines.slice(i + 1, i + 4)).toEqual(['  all day  Trip', '  all day  Birthday', '  15:00  Soon'])
    expect(lines[i + 4]).toMatch(/^ {2}18:00 {2}A very long dinner.*\.\.\.$/)
    expect(lines[i + 5]).toBe('  + 3 more under Calendar')
    for (const l of lines) expect(measureTextWrap(l || ' ', S.BODY_TEXT_W).lineCount).toBe(1)
  })

  it('cuts a long to-do on the confirm screen to fit', () => {
    const line: S.TodoLine = { text: 'Send the planning deck '.repeat(30), done: false, source: 'hub', noteId: 'n', index: 0, list: 'Work' }
    const v = S.todoConfirm(line, NOW, null)
    expect(v.body.split('\n').length).toBeLessThanOrEqual(S.BODY_LINES)
    expect(v.body.endsWith('(Work)')).toBe(true)
    expect(S.message('To-dos', 'x '.repeat(2000), NOW, null, true).body.split('\n').length).toBe(S.BODY_LINES)
  })

  it('keeps every list row within the firmware limit of 63 bytes', () => {
    const long = '□ Work task 1: follow up on the vendor contract renewal and send notes'
    expect(new TextEncoder().encode(S.row(long)).length).toBeLessThanOrEqual(63)
    expect(S.row(long).endsWith('...')).toBe(true)
    expect(S.capBytes('ééééé', 7)).toBe('éé...')
    expect(S.row('Milk')).toBe('Milk')
    const lines = [{ text: 'ü'.repeat(80), done: false, source: 'hub' as const }]
    for (const i of S.todoList(lines, 0, NOW, null).items) expect(new TextEncoder().encode(i).length).toBeLessThanOrEqual(63)
  })

  it('says when Today could not load a part, instead of an empty day', () => {
    const t = S.todayText({ now: NOW, insight: null, events: null, todos: [], latest: null })
    expect(t).toContain("Couldn't load the calendar.")
    expect(t).not.toContain('Nothing more on the calendar')
    expect(S.todayText({ now: NOW, insight: null, events: [], todos: null, latest: null })).toContain("Couldn't load the to-dos.")
  })

  it('calendar groups by day with times and all-day events', () => {
    const t = S.calendarText(
      [
        { summary: 'Dentist', dtstart: new Date(2026, 11, 4, 9, 30).toISOString(), location: 'Main St' },
        { summary: 'Standup', dtstart: new Date(2026, 11, 3, 15, 0).toISOString() },
        { summary: 'Holiday', dtstart: '2026-12-05', all_day: true },
      ],
      NOW,
    )
    expect(t).toBe('Today\n  15:00  Standup\n\nTomorrow\n  09:30  Dentist · Main St\n\nSat 5 Dec\n  all day  Holiday')
    expect(S.calendarText([], NOW)).toContain('Nothing')
  })

  it('to-dos come from the hub lists, Athena items only when the hub has none', () => {
    const notes = [
      { id: 'n1', title: 'Groceries', items: [{ text: 'Milk', done: false }, { text: 'Eggs', done: true }] },
      { id: 'n2', title: 'Work', pinned: true, items: [{ text: 'Send report', done: false }] },
    ]
    const items = [{ id: 7, text: 'Call Ana back', title: 'Call Ana', status: 'open' }]
    const lines = S.todoLines(notes, items)
    expect(lines.map((l) => l.text)).toEqual(['Send report', 'Milk'])
    expect(lines[1]).toMatchObject({ source: 'hub', noteId: 'n1', index: 0 })
    const fallback = S.todoLines([], items)
    expect(fallback).toEqual([{ text: 'Call Ana', done: false, source: 'athena', itemId: 7 }])
    const v = S.todoList(lines, 0, NOW, null)
    expect(v.items[0]).toBe('□ Send report')
  })

  it('pages a long to-do list with Previous and Next rows', () => {
    const lines = Array.from({ length: 40 }, (_, i) => ({ text: `T${i}`, done: false, source: 'hub' as const }))
    const p0 = S.todoList(lines, 0, NOW, null)
    expect(p0.items.length).toBe(S.PAGE_ROWS + 1)
    expect(p0.items[S.PAGE_ROWS]).toBe('Next ›')
    expect(p0.header).toContain('To-dos (40) · 1/3')
    const p1 = S.todoList(lines, 1, NOW, null)
    expect(p1.items[0]).toBe('‹ Previous')
    expect(p1.items[1]).toBe('□ T18')
    expect(S.todoSlots(lines, 1)[1]).toBe(18)
    const last = S.todoList(lines, 2, NOW, null)
    expect(last.items).toEqual(['‹ Previous', '□ T36', '□ T37', '□ T38', '□ T39'])
    // 20 fit in one list: no page rows
    expect(S.todoList(lines.slice(0, 20), 0, NOW, null).items.length).toBe(20)
  })

  it('shows a conversation with its summary, key points and to-dos', () => {
    const t = S.conversationText(
      {
        id: 'c1',
        title: 'Coffee with Ana',
        started_at: new Date(2026, 11, 2, 9, 0).toISOString(),
        ended_at: new Date(2026, 11, 2, 9, 42).toISOString(),
        summary: 'Talked about the trip.',
        key_points: ['Flights booked', 'Hotel next week'],
        people: ['Ana'],
        action_items: [{ id: 1, text: 'Book hotel', status: 'open' }],
      },
      NOW,
    )
    expect(t).toBe('Coffee with Ana\nYesterday 09:00 · 42 min\nWith Ana\n\nTalked about the trip.\n\nKey points:\n• Flights booked\n• Hotel next week\n\nTo-dos:\n□ Book hotel')
  })

  it('leaves the title out of a conversation page when the header shows it whole', () => {
    const c = { id: 'c1', title: 'Coffee with Ana', started_at: new Date(2026, 11, 2, 9, 0).toISOString(), summary: 'Trip.' }
    expect(S.conversationText(c, NOW, [], true).startsWith('Yesterday 09:00')).toBe(true)
    expect(S.headerShowsAll('Coffee with Ana', NOW)).toBe(true)
    expect(S.headerShowsAll('A very long conversation title that goes on and on and on and on and on and on', NOW)).toBe(false)
  })

  it('shows the transcript of an unsummarized conversation, with speakers when several', () => {
    const c = { id: 'c', title: '', started_at: NOW.toISOString() }
    expect(S.conversationText(c, NOW)).toContain('Not summarized yet.')
    const t = S.conversationText(c, NOW, [{ text: 'Hi there', speaker: 'Me' }, { text: 'Hello', speaker: 'Ana' }])
    expect(t).toContain('Me: Hi there\nAna: Hello')
    expect(S.conversationText(c, NOW, [{ text: 'Note to self', speaker: 'Me' }])).toContain('What was said:\nNote to self')
  })

  it('lists conversations with Newer and Older rows', () => {
    const convs = Array.from({ length: 18 }, (_, i) => ({ id: `c${i}`, title: `T${i} ${'é'.repeat(40)}`, started_at: NOW.toISOString() }))
    const v = S.conversationList(convs, 0, true, NOW, null)
    expect(v.items.length).toBe(19)
    expect(v.items[18]).toBe('Older ›')
    expect(v.items[0].startsWith('14:05 · T0')).toBe(true)
    for (const i of v.items) expect(new TextEncoder().encode(i).length).toBeLessThanOrEqual(63)
    const p2 = S.conversationList(convs.slice(0, 3), 1, false, NOW, null)
    expect(p2.items[0]).toBe('‹ Newer')
    expect(p2.items.length).toBe(4)
    expect(p2.header).toContain('p. 2')
  })

  it('record screen follows the recorder', () => {
    expect(S.recordText(rec(), 'note')).toContain('Tap to start')
    const r = S.recordText(rec({ state: 'recording', seconds: 75, sent: 2, levelDb: -30 }), 'conversation')
    expect(r).toContain('01:15')
    expect(r).toContain('2 parts sent')
    expect(S.level(-30)).toBe('██████████──────────')
    expect(S.recordText(rec({ done: true, seconds: 61 }), 'conversation')).toContain('saved: 01:01')
    expect(S.recordFooter(rec({ state: 'recording' }))).toContain('tap stop')
    // a saved recording: tap goes back instead of starting another
    expect(S.recordFooter(rec({ done: true }))).toBe('tap or double-tap back')
    // opened fresh after an earlier recording: a clean screen
    expect(S.recordText(rec({ done: true, seconds: 61 }), 'note', false)).toContain('Tap to start')
    expect(S.recordFooter(rec({ done: true }), false)).toBe('tap record · double-tap back')
    expect(S.recordFooter(rec({ message: "couldn't open the microphone" }))).toContain('try again')
  })

  it('page footer shows where you are', () => {
    expect(S.pageFooter(0, 1)).toBe('double-tap back')
    expect(S.pageFooter(1, 3)).toBe('2/3 ▲▼  swipe pages · double-tap back')
  })
})

describe('glasses', () => {
  it('maps bridge events to inputs, double tap first', () => {
    expect(toInput(ev({ sysEvent: {} }))).toEqual({ kind: 'click' })
    expect(toInput(ev({ sysEvent: { eventType: OsEventTypeList.DOUBLE_CLICK_EVENT } }))).toEqual({ kind: 'double' })
    expect(toInput(ev({ textEvent: { eventType: OsEventTypeList.SCROLL_BOTTOM_EVENT } }))).toEqual({ kind: 'down' })
    expect(toInput(ev({ textEvent: { eventType: OsEventTypeList.SCROLL_TOP_EVENT } }))).toEqual({ kind: 'up' })
    expect(toInput(ev({ listEvent: { currentSelectItemIndex: 3 } }))).toEqual({ kind: 'select', index: 3 })
    expect(toInput(ev({ listEvent: {} }))).toEqual({ kind: 'select', index: 0 })
    expect(toInput(ev({ sysEvent: { eventType: OsEventTypeList.SYSTEM_EXIT_EVENT } }))).toEqual({ kind: 'exit' })
    expect(toInput(ev({ sysEvent: { eventType: OsEventTypeList.FOREGROUND_ENTER_EVENT } }))).toEqual({ kind: 'foreground' })
    const a = toInput(ev({ audioEvent: { source: 'glasses', audioPcm: new Uint8Array([1, 2]) } }))
    expect(a).toEqual({ kind: 'audio', pcm: new Uint8Array([1, 2]) })
    expect(toInput(ev({}))).toBeNull()
  })

  it('rebuilds only for a new layout or new list items', () => {
    const t = { type: 'text' as const, header: 'a', body: 'b', footer: 'c' }
    const l = { type: 'list' as const, header: 'a', items: ['x'], footer: 'c' }
    expect(needsRebuild(t, { ...t, body: 'z' })).toBe(false)
    expect(needsRebuild(t, l)).toBe(true)
    expect(needsRebuild(l, { ...l, header: 'new' })).toBe(false)
    expect(needsRebuild(l, { ...l, items: ['y'] })).toBe(true)
  })

  it('never sends a list the firmware rejects', () => {
    const v = { type: 'list' as const, header: 'h', items: Array.from({ length: 25 }, () => 'x'.repeat(100)), footer: 'f' }
    const list = (page(v) as { listObject: { itemContainer: { itemName: string[]; itemCount: number } }[] }).listObject[0].itemContainer
    expect(list.itemCount).toBe(20)
    for (const n of list.itemName) expect(new TextEncoder().encode(n).length).toBeLessThanOrEqual(63)
  })

  it('builds a page within the SDK limits, one container capturing input', () => {
    for (const v of [S.home(NOW, null), { type: 'text' as const, header: 'h', body: 'b', footer: 'f' }]) {
      const p = page(v)
      const all = [...(p.textObject ?? []), ...((p as { listObject?: unknown[] }).listObject ?? [])] as { isEventCapture?: number; containerName?: string; yPosition?: number; height?: number }[]
      expect(all.length).toBe(p.containerTotalNum)
      expect(all.filter((c) => c.isEventCapture === 1).length).toBe(1)
      for (const c of all) {
        expect((c.containerName ?? '').length).toBeLessThanOrEqual(16)
        expect((c.yPosition ?? 0) + (c.height ?? 0)).toBeLessThanOrEqual(288)
      }
    }
  })
})

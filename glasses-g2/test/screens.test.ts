import { describe, expect, it } from 'vitest'
import { getTextWidth, measureTextWrap } from '@evenrealities/pretext'
import { OsEventTypeList, type EvenHubEvent } from '@evenrealities/even_hub_sdk'
import * as S from '../src/screens'
import { paginate, wrap } from '../src/text'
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
})

describe('screens', () => {
  it('fits the header on one line with the clock and REC', () => {
    const h = S.header('A very long conversation title that goes on and on and on', NOW, rec({ state: 'recording', seconds: 83 }))
    expect(h).toContain('● REC 01:23')
    expect(h.endsWith('14:05')).toBe(true)
    expect(getTextWidth(h)).toBeLessThanOrEqual(S.W - 2 * 2)
  })

  it('home lists the six entries and shows a running recording', () => {
    expect(S.home(NOW, null).items).toEqual([...S.HOME_ITEMS])
    const v = S.home(NOW, rec({ state: 'recording', kind: 'note' }))
    expect(v.items[4]).toBe('Recording voice note…')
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
    const v = S.todoList(lines, NOW, null)
    expect(v.items[0]).toBe('□ Send report')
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

  it('shows the transcript of an unsummarized conversation, with speakers when several', () => {
    const c = { id: 'c', title: '', started_at: NOW.toISOString() }
    expect(S.conversationText(c, NOW)).toContain('Not summarized yet.')
    const t = S.conversationText(c, NOW, [{ text: 'Hi there', speaker: 'Me' }, { text: 'Hello', speaker: 'Ana' }])
    expect(t).toContain('Me: Hi there\nAna: Hello')
    expect(S.conversationText(c, NOW, [{ text: 'Note to self', speaker: 'Me' }])).toContain('What was said:\nNote to self')
  })

  it('lists conversations with an Older… row when there are more', () => {
    const convs = Array.from({ length: 19 }, (_, i) => ({ id: `c${i}`, title: `T${i}`, started_at: NOW.toISOString() }))
    const v = S.conversationList(convs, NOW, null, true)
    expect(v.items.length).toBe(20)
    expect(v.items[19]).toBe('Older…')
    expect(v.items[0]).toBe('14:05 · T0')
    for (const i of v.items) expect(i.length).toBeLessThanOrEqual(64)
  })

  it('record screen follows the recorder', () => {
    expect(S.recordText(rec(), 'note')).toContain('Tap to start')
    const r = S.recordText(rec({ state: 'recording', seconds: 75, sent: 2, levelDb: -30 }), 'conversation')
    expect(r).toContain('01:15')
    expect(r).toContain('2 parts sent')
    expect(S.level(-30)).toBe('██████████──────────')
    expect(S.recordText(rec({ done: true, seconds: 61 }), 'conversation')).toContain('saved: 01:01')
    expect(S.recordFooter(rec({ state: 'recording' }))).toContain('tap stop')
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

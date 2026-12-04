// The glasses side of the SDK: a View becomes three containers (header, body, footer), and
// the bridge's events become a few plain inputs. Every bridge call is serialized (Even's
// guidance: concurrent render and storage calls can drop the connection).
//
// - createStartUpPageContainer is called exactly once, for the first View.
// - The same layout with new text: textContainerUpgrade (no flicker) on the containers
//   whose text changed. A list whose items changed, or a different layout: a full
//   rebuildPageContainer (lists can't be updated in place).

import {
  CreateStartUpPageContainer,
  ListContainerProperty,
  ListItemContainerProperty,
  OsEventTypeList,
  RebuildPageContainer,
  TextContainerProperty,
  TextContainerUpgrade,
  type EvenAppBridge,
  type EvenHubEvent,
} from '@evenrealities/even_hub_sdk'
import { BODY_H, BODY_PAD, BODY_Y, FOOTER_H, HEADER_H, MAX_LIST, W, capBytes, type View } from './screens'

export type Input =
  | { kind: 'up' }
  | { kind: 'down' }
  | { kind: 'click' }
  | { kind: 'double' }
  | { kind: 'select'; index: number }
  | { kind: 'foreground' }
  | { kind: 'background' }
  | { kind: 'exit' }
  | { kind: 'audio'; pcm: Uint8Array }

export interface Display {
  show(view: View): Promise<void>
}

const HDR = { id: 1, name: 'hdr' }
const BODY = { id: 2, name: 'body' }
const FTR = { id: 3, name: 'ftr' }

export class GlassesDisplay implements Display {
  private started = false
  private shown: View | null = null
  private chain: Promise<unknown> = Promise.resolve()

  constructor(private readonly bridge: EvenAppBridge) {}

  /** Runs `fn` after every earlier bridge call has finished. */
  serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(fn, fn)
    this.chain = next.catch(() => undefined)
    return next
  }

  show(view: View): Promise<void> {
    return this.serial(() => this.render(view))
  }

  private async render(view: View): Promise<void> {
    const prev = this.shown
    if (!this.started) {
      const res = await this.bridge.createStartUpPageContainer(new CreateStartUpPageContainer(page(view)))
      if (res !== 0) throw new Error(`createStartUpPageContainer failed (${res})`)
      this.started = true
    } else if (!prev || needsRebuild(prev, view)) {
      if (!(await this.bridge.rebuildPageContainer(new RebuildPageContainer(page(view))))) throw new Error('rebuildPageContainer failed')
    } else {
      if (prev.header !== view.header) await this.upgrade(HDR, view.header)
      if (view.type === 'text' && prev.type === 'text' && prev.body !== view.body) await this.upgrade(BODY, view.body)
      if (prev.footer !== view.footer) await this.upgrade(FTR, view.footer)
    }
    this.shown = view
  }

  private async upgrade(c: { id: number; name: string }, content: string): Promise<void> {
    const ok = await this.bridge.textContainerUpgrade(
      new TextContainerUpgrade({ containerID: c.id, containerName: c.name, contentOffset: 0, contentLength: 0, content }),
    )
    if (!ok) throw new Error(`textContainerUpgrade ${c.name} failed`)
  }
}

export function needsRebuild(prev: View, next: View): boolean {
  if (prev.type !== next.type) return true
  if (prev.type === 'list' && next.type === 'list') return prev.items.join('\u0000') !== next.items.join('\u0000')
  return false
}

/** The containers of one View (same shape for createStartUp and rebuild). */
export function page(view: View) {
  const text = (c: { id: number; name: string }, y: number, h: number, content: string, capture: number, pad: number) =>
    new TextContainerProperty({
      xPosition: 0,
      yPosition: y,
      width: W,
      height: h,
      borderWidth: 0,
      borderColor: 0,
      paddingLength: pad,
      containerID: c.id,
      containerName: c.name,
      isEventCapture: capture,
      content,
    })
  const hdr = text(HDR, 0, HEADER_H, view.header, 0, 2)
  const ftr = text(FTR, BODY_Y + BODY_H, FOOTER_H, view.footer, 0, 2)
  if (view.type === 'text') {
    return { containerTotalNum: 3, textObject: [hdr, text(BODY, BODY_Y, BODY_H, view.body, 1, BODY_PAD), ftr] }
  }
  // The firmware rejects the whole list for one row too many or too long: never send one.
  const items = view.items.slice(0, MAX_LIST).map((i) => capBytes(i))
  const list = new ListContainerProperty({
    xPosition: 0,
    yPosition: BODY_Y,
    width: W,
    height: BODY_H,
    borderWidth: 1,
    borderColor: 5,
    borderRadius: 4,
    paddingLength: 0,
    containerID: BODY.id,
    containerName: BODY.name,
    isEventCapture: 1,
    itemContainer: new ListItemContainerProperty({
      itemCount: items.length,
      itemWidth: 0,
      isItemSelectBorderEn: 1,
      itemName: items,
    }),
  })
  return { containerTotalNum: 3, textObject: [hdr, ftr], listObject: [list] }
}

/**
 * One bridge event as an Input (or null). Single taps arrive with eventType undefined
 * (protobuf drops zeros), so the default is resolved inside each envelope; double tap is
 * checked first in every envelope so "back" always works.
 */
export function toInput(ev: EvenHubEvent): Input | null {
  if (ev.audioEvent?.audioPcm) return { kind: 'audio', pcm: toBytes(ev.audioEvent.audioPcm) }
  const sys = ev.sysEvent ? (ev.sysEvent.eventType ?? OsEventTypeList.CLICK_EVENT) : null
  const txt = ev.textEvent ? (ev.textEvent.eventType ?? OsEventTypeList.CLICK_EVENT) : null
  const lst = ev.listEvent ? (ev.listEvent.eventType ?? OsEventTypeList.CLICK_EVENT) : null
  const any = [sys, txt, lst]
  if (any.includes(OsEventTypeList.DOUBLE_CLICK_EVENT)) return { kind: 'double' }
  if (sys === OsEventTypeList.SYSTEM_EXIT_EVENT || sys === OsEventTypeList.ABNORMAL_EXIT_EVENT) return { kind: 'exit' }
  if (sys === OsEventTypeList.FOREGROUND_ENTER_EVENT) return { kind: 'foreground' }
  if (sys === OsEventTypeList.FOREGROUND_EXIT_EVENT) return { kind: 'background' }
  if (sys === OsEventTypeList.IMU_DATA_REPORT) return null
  if (ev.listEvent && lst === OsEventTypeList.CLICK_EVENT) return { kind: 'select', index: ev.listEvent.currentSelectItemIndex ?? 0 }
  if (any.includes(OsEventTypeList.SCROLL_TOP_EVENT)) return { kind: 'up' }
  if (any.includes(OsEventTypeList.SCROLL_BOTTOM_EVENT)) return { kind: 'down' }
  if (sys === OsEventTypeList.CLICK_EVENT || txt === OsEventTypeList.CLICK_EVENT) return { kind: 'click' }
  return null
}

function toBytes(v: unknown): Uint8Array {
  if (v instanceof Uint8Array) return v
  if (v instanceof ArrayBuffer) return new Uint8Array(v)
  if (Array.isArray(v)) return Uint8Array.from(v as number[])
  return new Uint8Array(0)
}

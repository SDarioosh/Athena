// Text that fits the G2's firmware font: pixel-accurate wrapping with Even's own measuring
// library (the LVGL font in the glasses, 27 px lines), so a page never overflows its box.

import { getTextWidth, measureTextWrap, pxTruncate } from '@evenrealities/pretext'

export const LINE_HEIGHT = 27

/** One line cut to `maxPx` with "...". */
export function fit(text: string, maxPx: number): string {
  return pxTruncate(oneLine(text), maxPx)
}

/** Like `fit`, but keeps the line's indent and inner spacing when it already fits. */
export function fitLine(text: string, maxPx: number): string {
  const line = text.replace(/\s*\n\s*/g, ' ').trimEnd()
  if (getTextWidth(line) <= maxPx) return line
  const chars = Array.from(line)
  while (chars.length && getTextWidth(chars.join('').trimEnd() + '...') > maxPx) chars.pop()
  return chars.join('').trimEnd() + '...'
}

export function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

/** Wrapped lines of `text` (explicit "\n" kept) for a box `maxPx` wide. */
export function wrap(text: string, maxPx: number): string[] {
  const out: string[] = []
  for (const para of text.split('\n')) {
    if (!para.trim()) {
      out.push('')
      continue
    }
    const words = para.split(/(\s+)/).filter((w) => w.length)
    let line = ''
    for (const w of words) {
      const cand = line + w
      if (fits(cand, maxPx)) {
        line = cand
        continue
      }
      if (line.trim()) out.push(line.trimEnd())
      line = w.trimStart()
      // A word wider than the whole box is cut so it can't break the page.
      if (!fits(line, maxPx)) line = hardCut(line, maxPx, out)
    }
    out.push(line.trimEnd())
  }
  return out
}

function fits(text: string, maxPx: number): boolean {
  return measureTextWrap(text, maxPx).lineCount <= 1
}

function hardCut(text: string, maxPx: number, out: string[]): string {
  let rest = text
  while (!fits(rest, maxPx)) {
    let n = rest.length
    while (n > 1 && !fits(rest.slice(0, n), maxPx)) n--
    out.push(rest.slice(0, n))
    rest = rest.slice(n)
  }
  return rest
}

/** Pages of at most `lines` wrapped lines each; never empty (one blank page). */
export function paginate(text: string, maxPx: number, lines: number): string[] {
  const all = wrap(text, maxPx)
  while (all.length && !all[all.length - 1]) all.pop()
  const pages: string[] = []
  for (let i = 0; i < all.length; ) {
    let page = all.slice(i, i + lines)
    // A heading ("Key points:") never ends a page with what it heads on the next one.
    let k = page.length - 1
    while (k >= 0 && !page[k]) k--
    if (i + page.length < all.length && k > 0 && isHeading(page[k])) page = page.slice(0, k)
    i += page.length
    while (page.length && !page[0]) page.shift() // no blank line at a page's top
    while (page.length && !page[page.length - 1]) page.pop()
    pages.push(page.join('\n'))
  }
  return pages.length ? pages : ['']
}

function isHeading(line: string): boolean {
  return /\S:$/.test(line.trim())
}

/** `text` wrapped to at most `lines` lines of `maxPx`; the last one ends in "..." when cut. */
export function clampLines(text: string, maxPx: number, lines: number): string {
  const all = wrap(text, maxPx)
  while (all.length && !all[all.length - 1]) all.pop()
  if (all.length <= lines) return all.join('\n')
  const kept = all.slice(0, lines)
  kept[lines - 1] = pxTruncate(kept[lines - 1] + ' ...', maxPx).replace(/\s*\.\.\.$/, '') + '...'
  return kept.join('\n')
}

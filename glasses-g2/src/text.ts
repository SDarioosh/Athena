// Text that fits the G2's firmware font: pixel-accurate wrapping with Even's own measuring
// library (the LVGL font in the glasses, 27 px lines), so a page never overflows its box.

import { measureTextWrap, pxTruncate } from '@evenrealities/pretext'

export const LINE_HEIGHT = 27

/** One line cut to `maxPx` with "...". */
export function fit(text: string, maxPx: number): string {
  return pxTruncate(oneLine(text), maxPx)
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
  for (let i = 0; i < all.length; i += lines) {
    const page = all.slice(i, i + lines)
    while (page.length && !page[0]) page.shift() // no blank line at a page's top
    pages.push(page.join('\n'))
  }
  return pages.length ? pages : ['']
}

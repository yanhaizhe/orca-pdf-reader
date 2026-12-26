// Page-level full-text search indexing that supports matches spanning multiple PDF.js TextItems
// (e.g., kerned words, CJK character runs, and multi-word phrases) with per-page caching.
import type { PageViewport, TextContent } from '../vendor/pdfjs/pdf.mjs'
import type { NormalizedRect } from '../src/types'
import { clamp } from './coords'

export interface IndexedTextSegment {
  start: number
  end: number
  textLen: number
  left: number
  top: number
  width: number
  height: number
}

export interface PageTextIndex {
  page: number
  fullTextLower: string
  segments: IndexedTextSegment[]
}

export interface SearchMatch {
  page: number
  rects: NormalizedRect[]
}

function isWordChar(ch: string): boolean {
  return /[A-Za-z0-9_]/.test(ch)
}

/** Builds a searchable index for one PDF page from its unrotated-extra viewport and TextContent. */
export function buildPageTextIndex(
  pageNumber: number,
  viewport: Pick<PageViewport, 'width' | 'height' | 'convertToViewportPoint'>,
  textContent: TextContent
): PageTextIndex {
  const parts: string[] = []
  const segments: IndexedTextSegment[] = []
  let cursor = 0
  let prevLastChar = ''
  let prevBottom = -1
  let prevRight = -1

  const vpW = Math.max(1, viewport.width)
  const vpH = Math.max(1, viewport.height)

  for (const item of textContent.items) {
    if (!('str' in item) || !item.str) {
      continue
    }
    const rawStr = item.str
    const tx = item.transform[4]
    const ty = item.transform[5]
    const fontH = Math.max(
      8,
      item.height || Math.hypot(item.transform[2], item.transform[3]) || 12
    )
    const itemW = Math.max(4, item.width || fontH * rawStr.length * 0.5)
    const [vx1, vy1] = viewport.convertToViewportPoint(tx, ty)
    const [vx2, vy2] = viewport.convertToViewportPoint(tx + itemW, ty + fontH)

    const boxLeft = Math.min(vx1, vx2)
    const boxTop = Math.min(vy1, vy2)
    const boxW = Math.max(4, Math.abs(vx2 - vx1))
    const boxH = Math.max(6, Math.abs(vy2 - vy1))

    // Insert a synthetic space when transitioning across lines or large word gaps between ASCII words.
    if (cursor > 0 && prevLastChar && !/\s/.test(prevLastChar) && !/^\s/.test(rawStr)) {
      const sameLine = Math.abs(boxTop + boxH - prevBottom) <= Math.max(6, boxH * 0.65)
      const gap = boxLeft - prevRight
      const needsSpace =
        (!sameLine && isWordChar(prevLastChar) && isWordChar(rawStr[0])) ||
        (sameLine && gap > Math.max(2.5, boxH * 0.18) && isWordChar(prevLastChar) && isWordChar(rawStr[0]))
      if (needsSpace) {
        parts.push(' ')
        cursor += 1
      }
    }

    const start = cursor
    const lower = rawStr.toLowerCase()
    parts.push(lower)
    cursor += lower.length

    segments.push({
      start,
      end: cursor,
      textLen: Math.max(1, lower.length),
      left: clamp(boxLeft / vpW, 0, 1),
      top: clamp(boxTop / vpH, 0, 1),
      width: clamp(boxW / vpW, 0.004, 1),
      height: clamp(boxH / vpH, 0.008, 1)
    })

    prevLastChar = rawStr[rawStr.length - 1]
    prevBottom = boxTop + boxH
    prevRight = boxLeft + boxW

    if (item.hasEOL) {
      parts.push(' ')
      cursor += 1
      prevLastChar = ' '
    }
  }

  return {
    page: pageNumber,
    fullTextLower: parts.join(''),
    segments
  }
}

/** Searches a pre-indexed page and merges contiguous matched segment boxes into per-match rects. */
export function searchPageTextIndex(index: PageTextIndex, rawQuery: string): SearchMatch[] {
  const query = rawQuery.trim().replace(/\s+/g, ' ').toLowerCase()
  if (!query || !index.fullTextLower) {
    return []
  }

  const matches: SearchMatch[] = []
  const hay = index.fullTextLower
  const segs = index.segments
  let segHint = 0
  let pos = hay.indexOf(query)

  while (pos !== -1) {
    const matchStart = pos
    const matchEnd = pos + query.length

    while (segHint < segs.length && segs[segHint].end <= matchStart) {
      segHint += 1
    }

    const rects: NormalizedRect[] = []
    for (let i = segHint; i < segs.length && segs[i].start < matchEnd; i += 1) {
      const seg = segs[i]
      const overlapStart = Math.max(seg.start, matchStart)
      const overlapEnd = Math.min(seg.end, matchEnd)
      if (overlapEnd <= overlapStart) {
        continue
      }
      const startFrac = (overlapStart - seg.start) / seg.textLen
      const lenFrac = (overlapEnd - overlapStart) / seg.textLen
      const rect: NormalizedRect = {
        x: clamp(seg.left + seg.width * startFrac, 0, 1),
        y: seg.top,
        w: clamp(Math.max(0.006, seg.width * lenFrac), 0.004, 1),
        h: seg.height
      }

      const prev = rects[rects.length - 1]
      if (
        prev &&
        Math.abs(prev.y - rect.y) <= Math.max(0.008, prev.h * 0.55) &&
        rect.x <= prev.x + prev.w + 0.025
      ) {
        const right = Math.max(prev.x + prev.w, rect.x + rect.w)
        const bottom = Math.max(prev.y + prev.h, rect.y + rect.h)
        prev.x = Math.min(prev.x, rect.x)
        prev.y = Math.min(prev.y, rect.y)
        prev.w = clamp(right - prev.x, 0.004, 1)
        prev.h = clamp(bottom - prev.y, 0.008, 1)
      } else {
        rects.push(rect)
      }
    }

    if (rects.length > 0) {
      matches.push({ page: index.page, rects })
    }

    pos = hay.indexOf(query, pos + Math.max(1, query.length))
  }

  return matches
}

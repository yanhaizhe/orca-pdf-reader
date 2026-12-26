// Pure coordinate-transform, selection-rect merging, zoom math, and binary scan helpers.
import type { NormalizedPoint, NormalizedRect } from '../src/types'

export type PageRotation = 0 | 90 | 180 | 270

export function clamp(val: number, min: number, max: number): number {
  if (!Number.isFinite(val)) {
    return min
  }
  return Math.max(min, Math.min(max, val))
}

export function normalizeRotation(deg: number): PageRotation {
  const mod = ((Math.round(deg) % 360) + 360) % 360
  if (mod === 90 || mod === 180 || mod === 270) {
    return mod
  }
  return 0
}

/** Transforms visual normalized point (at extraRotation) -> base [0,1] page coordinates. */
export function visualToUnrotatedPoint(pt: NormalizedPoint, rot: PageRotation): NormalizedPoint {
  const x = clamp(pt.x, 0, 1)
  const y = clamp(pt.y, 0, 1)
  switch (rot) {
    case 90:
      return { x: y, y: 1 - x }
    case 180:
      return { x: 1 - x, y: 1 - y }
    case 270:
      return { x: 1 - y, y: x }
    default:
      return { x, y }
  }
}

/** Transforms base [0,1] page point -> visual normalized point (at extraRotation). */
export function unrotatedToVisualPoint(pt: NormalizedPoint, rot: PageRotation): NormalizedPoint {
  const x = clamp(pt.x, 0, 1)
  const y = clamp(pt.y, 0, 1)
  switch (rot) {
    case 90:
      return { x: 1 - y, y: x }
    case 180:
      return { x: 1 - x, y: 1 - y }
    case 270:
      return { x: y, y: 1 - x }
    default:
      return { x, y }
  }
}

export function transformRect(
  rect: NormalizedRect,
  mapFn: (pt: NormalizedPoint, rot: PageRotation) => NormalizedPoint,
  rot: PageRotation
): NormalizedRect {
  const p1 = mapFn({ x: rect.x, y: rect.y }, rot)
  const p2 = mapFn({ x: rect.x + rect.w, y: rect.y + rect.h }, rot)
  const minX = Math.min(p1.x, p2.x)
  const minY = Math.min(p1.y, p2.y)
  const maxX = Math.max(p1.x, p2.x)
  const maxY = Math.max(p1.y, p2.y)
  return {
    x: Number(minX.toFixed(5)),
    y: Number(minY.toFixed(5)),
    w: Number(Math.max(0.002, maxX - minX).toFixed(5)),
    h: Number(Math.max(0.002, maxY - minY).toFixed(5))
  }
}

export interface RectLike {
  left: number
  top: number
  right: number
  bottom: number
  width: number
  height: number
}

/**
 * Converts client rects intersecting a page slot into merged per-line normalized rectangles.
 * Rects completely outside the target page slot (e.g. from cross-page selections) are skipped
 * instead of being squished onto the page edge.
 */
export function mergeClientRectsByLine(
  clientRects: ArrayLike<RectLike>,
  slotBounds: RectLike,
  extraRotation: PageRotation
): NormalizedRect[] {
  const raw: { left: number; top: number; right: number; bottom: number }[] = []
  for (let i = 0; i < clientRects.length; i += 1) {
    const r = clientRects[i]
    if (r.width < 1.5 || r.height < 1.5) {
      continue
    }
    // Skip rects that do not intersect this page slot at all (cross-page selection safety).
    if (
      r.right <= slotBounds.left + 0.5 ||
      r.left >= slotBounds.right - 0.5 ||
      r.bottom <= slotBounds.top + 0.5 ||
      r.top >= slotBounds.bottom - 0.5
    ) {
      continue
    }
    const left = clamp(r.left - slotBounds.left, 0, slotBounds.width)
    const top = clamp(r.top - slotBounds.top, 0, slotBounds.height)
    const right = clamp(r.right - slotBounds.left, 0, slotBounds.width)
    const bottom = clamp(r.bottom - slotBounds.top, 0, slotBounds.height)
    if (right - left >= 1.5 && bottom - top >= 1.5) {
      raw.push({ left, top, right, bottom })
    }
  }
  if (raw.length === 0) {
    return []
  }

  raw.sort((a, b) => (Math.abs(a.top - b.top) > 4 ? a.top - b.top : a.left - b.left))
  const merged: typeof raw = [raw[0]]
  for (let i = 1; i < raw.length; i += 1) {
    const prev = merged[merged.length - 1]
    const curr = raw[i]
    const prevH = prev.bottom - prev.top
    const sameLine = Math.abs(curr.top - prev.top) <= Math.max(4, prevH * 0.48)
    const horizontallyClose = curr.left <= prev.right + Math.max(8, prevH * 0.6)
    if (sameLine && horizontallyClose) {
      prev.left = Math.min(prev.left, curr.left)
      prev.top = Math.min(prev.top, curr.top)
      prev.right = Math.max(prev.right, curr.right)
      prev.bottom = Math.max(prev.bottom, curr.bottom)
    } else {
      merged.push(curr)
    }
  }

  const w = Math.max(1, slotBounds.width)
  const h = Math.max(1, slotBounds.height)
  return merged.map((m) =>
    transformRect(
      {
        x: m.left / w,
        y: m.top / h,
        w: (m.right - m.left) / w,
        h: (m.bottom - m.top) / h
      },
      visualToUnrotatedPoint,
      extraRotation
    )
  )
}

/**
 * Computes smooth zoom scale from wheel/trackpad pinch events.
 * Trackpad pinch fires small deltaY values at ~60Hz, while mouse wheel sends larger discrete deltas.
 */
export function computeWheelZoomScale(
  currentScale: number,
  deltaY: number,
  deltaMode = 0
): number {
  const normalizedDelta =
    deltaMode === 1 ? deltaY * 16 : deltaMode === 2 ? deltaY * 120 : deltaY
  const clampedDelta = clamp(normalizedDelta, -120, 120)
  const factor = Math.exp(-clampedDelta * 0.0055)
  return clamp(Number((currentScale * factor).toFixed(3)), 0.35, 3.5)
}

/** Fast ASCII substring scan on raw PDF bytes (avoids copying or decoding full buffers). */
export function containsAsciiSequence(bytes: Uint8Array, ascii: string): boolean {
  const len = ascii.length
  if (len === 0 || bytes.byteLength < len) {
    return false
  }
  const needle = new Uint8Array(len)
  for (let i = 0; i < len; i += 1) {
    needle[i] = ascii.charCodeAt(i) & 0xff
  }
  const first = needle[0]
  const limit = bytes.byteLength - len
  outer: for (let i = 0; i <= limit; i += 1) {
    if (bytes[i] !== first) {
      continue
    }
    for (let j = 1; j < len; j += 1) {
      if (bytes[i + j] !== needle[j]) {
        continue outer
      }
    }
    return true
  }
  return false
}

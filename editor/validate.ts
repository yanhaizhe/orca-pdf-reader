import { t } from './locale'
// Strict runtime validation & sanitization for imported `.annotations.json` payloads.
import {
  ANNOTATION_COLORS,
  type AnnotationColor,
  type DocSummary,
  type MdLinkRef,
  type NormalizedPoint,
  type NormalizedRect,
  type PdfAnnotation,
  type PdfBookmark
} from '../src/types'
import { clamp } from './coords'

const VALID_COLORS = new Set<string>(Object.keys(ANNOTATION_COLORS))

function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v)
}

function sanitizeColor(raw: unknown): AnnotationColor {
  return typeof raw === 'string' && VALID_COLORS.has(raw) ? (raw as AnnotationColor) : 'yellow'
}

function sanitizeRect(raw: unknown): NormalizedRect | null {
  if (!raw || typeof raw !== 'object') {
    return null
  }
  const r = raw as Record<string, unknown>
  if (!isFiniteNumber(r.x) || !isFiniteNumber(r.y) || !isFiniteNumber(r.w) || !isFiniteNumber(r.h)) {
    return null
  }
  const x = clamp(r.x, 0, 1)
  const y = clamp(r.y, 0, 1)
  const w = clamp(r.w, 0.002, Math.max(0.002, 1 - x))
  const h = clamp(r.h, 0.002, Math.max(0.002, 1 - y))
  return { x, y, w, h }
}

function sanitizePoint(raw: unknown): NormalizedPoint | null {
  if (!raw || typeof raw !== 'object') {
    return null
  }
  const p = raw as Record<string, unknown>
  if (!isFiniteNumber(p.x) || !isFiniteNumber(p.y)) {
    return null
  }
  return { x: clamp(p.x, 0, 1), y: clamp(p.y, 0, 1) }
}

function sanitizeMdLink(raw: unknown): MdLinkRef | undefined {
  if (!raw || typeof raw !== 'object') {
    return undefined
  }
  const obj = raw as Record<string, unknown>
  if (typeof obj.relativePath !== 'string') {
    return undefined
  }
  const rel = obj.relativePath.trim().replace(/\\/g, '/')
  if (!rel || rel.startsWith('/') || rel.includes('..') || !/\.md$/i.test(rel)) {
    return undefined
  }
  const result: MdLinkRef = { relativePath: rel.slice(0, 300) }
  if (typeof obj.workspaceId === 'string' && obj.workspaceId.trim()) {
    result.workspaceId = obj.workspaceId.trim().slice(0, 128)
  }
  if (typeof obj.heading === 'string' && obj.heading.trim()) {
    result.heading = obj.heading.trim().slice(0, 200)
  }
  if (isFiniteNumber(obj.syncedAt)) {
    result.syncedAt = obj.syncedAt
  }
  return result
}

export function sanitizeAnnotation(raw: unknown, maxPages: number): PdfAnnotation | null {
  if (!raw || typeof raw !== 'object') {
    return null
  }
  const obj = raw as Record<string, unknown>
  if (typeof obj.id !== 'string' || !/^[\w.:-]{1,128}$/.test(obj.id)) {
    return null
  }
  if (!isFiniteNumber(obj.page)) {
    return null
  }
  const page = Math.round(obj.page)
  if (page < 1 || (maxPages > 0 && page > maxPages)) {
    return null
  }

  const now = Date.now()
  const linkedMd = sanitizeMdLink(obj.linkedMd)
  const base = {
    id: obj.id.trim().slice(0, 128),
    page,
    color: sanitizeColor(obj.color),
    comment: typeof obj.comment === 'string' ? obj.comment : '',
    ...(linkedMd ? { linkedMd } : {}),
    createdAt: isFiniteNumber(obj.createdAt) ? obj.createdAt : now,
    updatedAt: isFiniteNumber(obj.updatedAt) ? obj.updatedAt : now
  }

  if (
    obj.kind === 'highlight' ||
    obj.kind === 'underline' ||
    obj.kind === 'strikethrough'
  ) {
    if (!Array.isArray(obj.rects)) {
      return null
    }
    const rects = obj.rects
      .map((item) => sanitizeRect(item))
      .filter((item): item is NormalizedRect => item !== null)
    if (rects.length === 0) {
      return null
    }
    return {
      ...base,
      kind: obj.kind,
      rects,
      quote: typeof obj.quote === 'string' ? obj.quote : ''
    }
  }

  if (obj.kind === 'note') {
    const point = sanitizePoint(obj.point)
    if (!point) {
      return null
    }
    return {
      ...base,
      kind: 'note',
      point
    }
  }

  if (obj.kind === 'area') {
    const rect = sanitizeRect(obj.rect)
    if (!rect) {
      return null
    }
    return {
      ...base,
      kind: 'area',
      rect
    }
  }

  if (obj.kind === 'ink') {
    if (!Array.isArray(obj.points)) {
      return null
    }
    const points = obj.points
      .map((item) => sanitizePoint(item))
      .filter((item): item is NormalizedPoint => item !== null)
    if (points.length < 2) {
      return null
    }
    const strokeWidth = isFiniteNumber(obj.strokeWidth) ? clamp(obj.strokeWidth, 1, 12) : 2
    return {
      ...base,
      kind: 'ink',
      strokeWidth,
      points
    }
  }

  return null
}

export function sanitizeBookmark(raw: unknown, maxPages: number): PdfBookmark | null {
  if (!raw || typeof raw !== 'object') {
    return null
  }
  const obj = raw as Record<string, unknown>
  if (!isFiniteNumber(obj.page)) {
    return null
  }
  const page = Math.round(obj.page)
  if (page < 1 || (maxPages > 0 && page > maxPages)) {
    return null
  }
  const id =
    typeof obj.id === 'string' && obj.id.trim()
      ? obj.id.trim().slice(0, 128)
      : `bm_imp_${page}_${Date.now().toString(36)}`
  const label = typeof obj.label === 'string' ? obj.label.trim() : ''
  return {
    id,
    page,
    label,
    createdAt: isFiniteNumber(obj.createdAt) ? obj.createdAt : Date.now()
  }
}

export function parseImportedAnnotationsJson(
  jsonText: string,
  maxPages: number,
  doc?: DocSummary
) {
  const parsed = JSON.parse(jsonText) as {
    summary?: Partial<DocSummary>
    version?: unknown
    annotations?: unknown
    bookmarks?: unknown
  }
  if (!parsed || typeof parsed !== 'object') {
    throw new Error(t('JSON 根结构必须为对象'))
  }

  if (parsed.version !== undefined && parsed.version !== 1) throw new Error(t('不支持的备份版本'))
  if (!Array.isArray(parsed.annotations) && !Array.isArray(parsed.bookmarks)) {
    throw new Error(t('缺少批注或书签列表'))
  }
  const source = parsed.summary
  let verified = false
  if (doc && source) {
    const hashes = new Set([doc.sha256, ...doc.knownHashes].filter(Boolean))
    const matchesHash = [source.sha256, ...(Array.isArray(source.knownHashes) ? source.knownHashes : [])]
      .some(hash => typeof hash === 'string' && hashes.has(hash))
    const matchesFp = Boolean(source.pdfFingerprint && source.pdfFingerprint === doc.pdfFingerprint)
    verified = matchesHash || matchesFp
    if ((source.totalPages !== undefined && source.totalPages !== maxPages) ||
        (!verified && (source.sha256 || source.pdfFingerprint || source.knownHashes?.length ||
          (source.docId && source.docId !== doc.docId)))) {
      throw new Error(t('备份的文档指纹或页数与当前 PDF 不符，已取消导入。'))
    }
  }
  const rawAnnots = Array.isArray(parsed.annotations) ? parsed.annotations : []
  const rawBookmarks = Array.isArray(parsed.bookmarks) ? parsed.bookmarks : []
  let skipped = 0

  const annotations: PdfAnnotation[] = []
  for (const item of rawAnnots) {
    const valid = sanitizeAnnotation(item, maxPages)
    if (valid) {
      annotations.push(valid)
    } else {
      skipped += 1
    }
  }

  const bookmarks: PdfBookmark[] = []
  for (const item of rawBookmarks) {
    const valid = sanitizeBookmark(item, maxPages)
    if (valid) {
      bookmarks.push(valid)
    } else {
      skipped += 1
    }
  }

  const byId = new Map(annotations.map(a => [a.id, a]))
  const byPage = new Map(bookmarks.map(b => [b.page, b]))
  skipped += annotations.length - byId.size + bookmarks.length - byPage.size
  return { annotations: [...byId.values()], bookmarks: [...byPage.values()], skipped, verified }
}

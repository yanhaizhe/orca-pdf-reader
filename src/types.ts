// Shared data structures and pure utilities for PDF Reader & Annotator (editor, panel, and worker).

export type AnnotationColor = 'yellow' | 'green' | 'blue' | 'pink' | 'purple'

export type ZoomMode = 'fit-width' | 'fit-page' | 'custom'

export type ReadingTheme = 'auto' | 'original' | 'sepia' | 'dark'

export type ReaderTool =
  | 'select'
  | 'highlight'
  | 'underline'
  | 'strikethrough'
  | 'note'
  | 'area'
  | 'ink'

/** Normalized page rectangle in [0, 1] relative to unrotated page width and height. */
export interface NormalizedRect {
  x: number
  y: number
  w: number
  h: number
}

/** Normalized point in [0, 1] relative to unrotated page width and height. */
export interface NormalizedPoint {
  x: number
  y: number
}

export interface MdLinkRef {
  workspaceId?: string
  relativePath: string
  heading?: string
  syncedAt?: number
}

export interface WorkspaceMdFile {
  workspaceId: string
  workspaceName: string
  relativePath: string
  fileName: string
  sizeBytes: number
  mtimeMs: number
}

export interface MdHeadingItem {
  level: number
  text: string
  line: number
}

export interface BaseAnnotation {
  id: string
  page: number
  color: AnnotationColor
  comment: string
  linkedMd?: MdLinkRef
  createdAt: number
  updatedAt: number
}

export interface TextMarkupAnnotation extends BaseAnnotation {
  kind: 'highlight' | 'underline' | 'strikethrough'
  rects: NormalizedRect[]
  quote: string
}

export interface PinNoteAnnotation extends BaseAnnotation {
  kind: 'note'
  point: NormalizedPoint
}

export interface AreaAnnotation extends BaseAnnotation {
  kind: 'area'
  rect: NormalizedRect
}

export interface InkAnnotation extends BaseAnnotation {
  kind: 'ink'
  strokeWidth: number
  points: NormalizedPoint[]
}

export type PdfAnnotation =
  | TextMarkupAnnotation
  | PinNoteAnnotation
  | AreaAnnotation
  | InkAnnotation

export interface PdfBookmark {
  id: string
  page: number
  label: string
  createdAt: number
}

export interface DocAnnotationsData {
  docId: string
  bookmarks: PdfBookmark[]
  annotations: PdfAnnotation[]
}

export interface DocSummary {
  docId: string
  sha256: string
  knownHashes: string[]
  pdfFingerprint?: string
  title: string
  customTitle?: string
  author?: string
  fileName?: string
  relativePath?: string
  workspaceId?: string
  totalPages: number
  currentPage: number
  furthestPage: number
  /** Vertical scroll offset within `currentPage` in [0, 1], so resuming restores exact position. */
  scrollRatio: number
  zoomMode: ZoomMode
  zoomScale: number
  rotation: 0 | 90 | 180 | 270
  readingTheme?: ReadingTheme
  annotationCount: number
  bookmarkCount: number
  totalReadingSeconds: number
  lastReadAt: number
  completed: boolean
}

export interface PendingJump {
  docId?: string
  sha256?: string
  page: number
  scrollRatio?: number
  annotationId?: string
  requestedAt: number
}

export interface LibraryIndex {
  version: 1
  docs: Record<string, DocSummary>
  lastActiveDocId: string | null
  pendingJump?: PendingJump | null
}

export interface WorkspacePdfFile {
  workspaceId: string
  workspaceName: string
  relativePath: string
  fileName: string
  sizeBytes: number
  mtimeMs: number
  sha256: string
  docId: string | null
}

export interface AnnotationSummaryItem {
  docId: string
  docTitle: string
  relativePath?: string
  workspaceId?: string
  annotation: PdfAnnotation
}

export const STORAGE_INDEX_KEY = 'pdfReader.index.v1'
export const docStorageKey = (docId: string): string => `pdfReader.doc.${docId}`

export const ANNOTATION_COLORS: Record<
  AnnotationColor,
  {
    label: string
    hex: string
    rgb: [number, number, number]
    fillRgba: string
    borderRgba: string
  }
> = {
  yellow: {
    label: '琥珀黄',
    hex: '#f59e0b',
    rgb: [0.98, 0.78, 0.15],
    fillRgba: 'rgba(250, 204, 21, 0.36)',
    borderRgba: 'rgba(217, 119, 6, 0.88)'
  },
  green: {
    label: '薄荷绿',
    hex: '#10b981',
    rgb: [0.16, 0.8, 0.48],
    fillRgba: 'rgba(52, 211, 153, 0.34)',
    borderRgba: 'rgba(5, 150, 105, 0.88)'
  },
  blue: {
    label: '天空蓝',
    hex: '#3b82f6',
    rgb: [0.23, 0.56, 0.98],
    fillRgba: 'rgba(96, 165, 250, 0.34)',
    borderRgba: 'rgba(37, 99, 235, 0.88)'
  },
  pink: {
    label: '珊瑚粉',
    hex: '#f43f5e',
    rgb: [0.96, 0.31, 0.46],
    fillRgba: 'rgba(251, 113, 133, 0.33)',
    borderRgba: 'rgba(225, 29, 72, 0.88)'
  },
  purple: {
    label: '薰衣草紫',
    hex: '#8b5cf6',
    rgb: [0.58, 0.38, 0.97],
    fillRgba: 'rgba(167, 139, 250, 0.34)',
    borderRgba: 'rgba(124, 58, 237, 0.88)'
  }
}

export function createEmptyLibraryIndex(): LibraryIndex {
  return {
    version: 1,
    docs: {},
    lastActiveDocId: null,
    pendingJump: null
  }
}

/**
 * Strips `undefined` object fields so payloads strictly satisfy Orca's `z.json()` validation
 * across Electron Structured Clone IPC (which otherwise preserves `{ key: undefined }` and rejects).
 */
export function cleanJson<T>(value: T): T {
  if (value === undefined) {
    return value
  }
  return JSON.parse(JSON.stringify(value)) as T
}

export function parseLibraryIndex(raw: unknown): LibraryIndex {
  if (!raw || typeof raw !== 'object') {
    return createEmptyLibraryIndex()
  }
  const obj = raw as Partial<LibraryIndex>
  const docs = obj.docs && typeof obj.docs === 'object' ? { ...obj.docs } : {}
  return {
    version: 1,
    docs,
    lastActiveDocId: typeof obj.lastActiveDocId === 'string' ? obj.lastActiveDocId : null,
    pendingJump: obj.pendingJump ?? null
  }
}

export function parseDocAnnotations(docId: string, raw: unknown): DocAnnotationsData {
  if (!raw || typeof raw !== 'object') {
    return { docId, bookmarks: [], annotations: [] }
  }
  const obj = raw as Partial<DocAnnotationsData>
  return {
    docId,
    bookmarks: Array.isArray(obj.bookmarks) ? obj.bookmarks : [],
    annotations: Array.isArray(obj.annotations) ? obj.annotations : []
  }
}

/** Finds an existing DocSummary matching sha256 (including prior hashes) or permanent PDF fingerprint. */
export function findMatchingDoc(
  index: LibraryIndex,
  sha256: string,
  pdfFingerprint?: string,
  totalPages?: number
): DocSummary | null {
  const entries = Object.values(index.docs)
  const byHash = entries.find(
    (doc) => doc.sha256 === sha256 || (Array.isArray(doc.knownHashes) && doc.knownHashes.includes(sha256))
  )
  if (byHash) {
    return byHash
  }
  if (pdfFingerprint && pdfFingerprint.length >= 8) {
    const byFp = entries.find(
      (doc) =>
        doc.pdfFingerprint === pdfFingerprint &&
        (totalPages === undefined || doc.totalPages === 0 || doc.totalPages === totalPages)
    )
    if (byFp) {
      return byFp
    }
  }
  return null
}

export function deriveDocId(sha256: string, pdfFingerprint?: string): string {
  const cleanFp = pdfFingerprint?.replace(/[^a-zA-Z0-9_-]/g, '') ?? ''
  if (cleanFp.length >= 12) {
    return `fp_${cleanFp.slice(0, 28)}`
  }
  return `sha_${sha256.slice(0, 24)}`
}

export function computeProgressPercent(doc: Pick<DocSummary, 'currentPage' | 'totalPages' | 'completed'>): number {
  if (doc.completed) {
    return 100
  }
  if (!doc.totalPages || doc.totalPages <= 0) {
    return 0
  }
  const clamped = Math.max(1, Math.min(doc.totalPages, doc.currentPage || 1))
  if (doc.totalPages === 1) {
    return 100
  }
  return Math.min(100, Math.max(1, Math.round((clamped / doc.totalPages) * 100)))
}

export function formatReadingDuration(totalSeconds: number): string {
  const sec = Math.max(0, Math.floor(totalSeconds || 0))
  if (sec < 60) {
    return `${sec}秒`
  }
  const mins = Math.floor(sec / 60)
  if (mins < 60) {
    return `${mins}分钟`
  }
  const hours = Math.floor(mins / 60)
  const remMins = mins % 60
  return remMins > 0 ? `${hours}小时${remMins}分` : `${hours}小时`
}

export function annotationKindLabel(kind: PdfAnnotation['kind']): string {
  switch (kind) {
    case 'highlight':
      return '高亮'
    case 'underline':
      return '下划线'
    case 'strikethrough':
      return '删除线'
    case 'note':
      return '便签'
    case 'area':
      return '区域框选'
    case 'ink':
      return '手绘批注'
  }
}

/** Generates clean, structured Markdown reading notes for one document or multiple documents. */
export function exportAnnotationsToMarkdown(
  doc: DocSummary,
  data: DocAnnotationsData
): string {
  const title = doc.customTitle || doc.fileName || doc.title || 'PDF 文档'
  const pct = computeProgressPercent(doc)
  const lines: string[] = [
    `# 📖 ${title} — 阅读笔记`,
    '',
    `- **阅读进度**：第 ${doc.currentPage} / ${doc.totalPages} 页（${pct}%，最远读至第 ${doc.furthestPage} 页）`,
    `- **累计阅读**：${formatReadingDuration(doc.totalReadingSeconds)}`,
    ...(doc.relativePath ? [`- **工作区路径**：\`${doc.relativePath}\``] : []),
    `- **批注数量**：${data.annotations.length} 条 · **书签**：${data.bookmarks.length} 个`,
    ''
  ]

  if (data.bookmarks.length > 0) {
    lines.push('## 🔖 书签', '')
    const sortedBookmarks = [...data.bookmarks].sort((a, b) => a.page - b.page)
    for (const bm of sortedBookmarks) {
      lines.push(`- **第 ${bm.page} 页**：${bm.label || `第 ${bm.page} 页`}`)
    }
    lines.push('')
  }

  lines.push('## ✍️ 批注与摘录', '')
  if (data.annotations.length === 0) {
    lines.push('_暂无批注。_', '')
    return lines.join('\n')
  }

  const sorted = [...data.annotations].sort(
    (a, b) => a.page - b.page || a.createdAt - b.createdAt
  )
  let currentPage = -1
  for (const ann of sorted) {
    if (ann.page !== currentPage) {
      currentPage = ann.page
      lines.push(`### 第 ${currentPage} 页`, '')
    }
    const colorName = ANNOTATION_COLORS[ann.color]?.label ?? ann.color
    const kindName = annotationKindLabel(ann.kind)
    if (
      ann.kind === 'highlight' ||
      ann.kind === 'underline' ||
      ann.kind === 'strikethrough'
    ) {
      if (ann.quote.trim()) {
        const quoted = ann.quote
          .trim()
          .split(/\r?\n/)
          .map((line) => `> ${line}`)
          .join('\n')
        lines.push(`${quoted}`)
      }
      lines.push(`- **[${kindName} · ${colorName}]**${ann.comment.trim() ? ` ${ann.comment.trim()}` : ''}`)
    } else {
      lines.push(
        `- **[${kindName} · ${colorName}]** ${ann.comment.trim() || '（无文字备注）'}`
      )
    }
    if (ann.linkedMd?.relativePath) {
      const headingPart = ann.linkedMd.heading ? ` (§ ${ann.linkedMd.heading})` : ''
      lines.push(`  - 🔗 关联笔记：\`${ann.linkedMd.relativePath}\`${headingPart}`)
    }
    lines.push('')
  }

  return lines.join('\n')
}

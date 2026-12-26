// Custom editor sync bridge: hashes PDF bytes, connects to Orca's bytes document API,
// and syncs reading progress & annotations through the worker (with direct orca.storage failsafe).
import type {
  ResolveDocumentInput,
  ResolveDocumentOutput,
  UpdateProgressInput
} from '../src/protocol'
import {
  cleanJson,
  deriveDocId,
  docStorageKey,
  findMatchingDoc,
  parseDocAnnotations,
  parseLibraryIndex,
  STORAGE_INDEX_KEY,
  type DocAnnotationsData,
  type DocSummary,
  type PdfAnnotation,
  type PdfBookmark
} from '../src/types'

export async function sha256HexFromBytes(bytes: Uint8Array | ArrayBuffer): Promise<string> {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  const copy = view.slice()
  const digest = await crypto.subtle.digest('SHA-256', copy.buffer)
  const arr = new Uint8Array(digest)
  let hex = ''
  for (let i = 0; i < arr.length; i += 1) {
    hex += arr[i].toString(16).padStart(2, '0')
  }
  return hex
}

function toStorageJson(value: unknown): import('orca/host').JsonValue {
  return cleanJson(value) as import('orca/host').JsonValue
}

/** Resolves a PDF document's saved reading progress and annotations, falling back to orca.storage. */
export async function resolveOpenedPdf(
  input: ResolveDocumentInput
): Promise<ResolveDocumentOutput> {
  const safeInput = cleanJson(input)
  try {
    if (orca.plugin && typeof orca.plugin.request === 'function') {
      return await orca.plugin.request('pdf.resolveDocument', safeInput)
    }
  } catch (err) {
    console.warn('[pdf-reader] worker resolveDocument failed, using direct storage fallback:', err)
  }

  if (!orca.storage) {
    throw new Error('orca.storage 不可用，请检查插件 storage:own 权限')
  }
  const rawIndex = await orca.storage.get(STORAGE_INDEX_KEY)
  const index = parseLibraryIndex(rawIndex)
  let summary = findMatchingDoc(index, safeInput.sha256, safeInput.pdfFingerprint, safeInput.totalPages)
  const now = Date.now()
  if (!summary) {
    const docId = deriveDocId(safeInput.sha256, safeInput.pdfFingerprint)
    summary = {
      docId,
      sha256: safeInput.sha256,
      knownHashes: [safeInput.sha256],
      pdfFingerprint: safeInput.pdfFingerprint,
      title: safeInput.metadataTitle?.trim() || `PDF ${safeInput.sha256.slice(0, 8)}`,
      author: safeInput.metadataAuthor?.trim() || undefined,
      totalPages: Math.max(1, safeInput.totalPages),
      currentPage: 1,
      furthestPage: 1,
      scrollRatio: 0,
      zoomMode: 'fit-width',
      zoomScale: 1,
      rotation: 0,
      readingTheme: 'original',
      annotationCount: 0,
      bookmarkCount: 0,
      totalReadingSeconds: 0,
      lastReadAt: now,
      completed: false
    }
    index.docs[docId] = summary
  }
  const rawData = await orca.storage.get(docStorageKey(summary.docId))
  const data = parseDocAnnotations(summary.docId, rawData)
  summary.annotationCount = data.annotations.length
  summary.bookmarkCount = data.bookmarks.length
  index.lastActiveDocId = summary.docId
  await orca.storage.set(STORAGE_INDEX_KEY, toStorageJson(index))
  return { summary: cleanJson(summary), data: cleanJson(data), pendingJump: null }
}

export async function persistReadingProgress(
  input: UpdateProgressInput
): Promise<DocSummary | null> {
  const safeInput = cleanJson(input)
  try {
    if (orca.plugin && typeof orca.plugin.request === 'function') {
      const res = await orca.plugin.request('pdf.updateProgress', safeInput)
      return res.summary
    }
  } catch (err) {
    console.warn('[pdf-reader] worker updateProgress failed, using direct storage fallback:', err)
  }

  if (!orca.storage) {
    return null
  }
  const rawIndex = await orca.storage.get(STORAGE_INDEX_KEY)
  const index = parseLibraryIndex(rawIndex)
  const doc = index.docs[safeInput.docId]
  if (!doc) {
    return null
  }
  doc.currentPage = Math.max(1, Math.min(doc.totalPages, safeInput.currentPage))
  doc.furthestPage = Math.max(doc.furthestPage, doc.currentPage)
  doc.scrollRatio = Math.max(0, Math.min(1, safeInput.scrollRatio))
  if (safeInput.zoomMode) {
    doc.zoomMode = safeInput.zoomMode
  }
  if (typeof safeInput.zoomScale === 'number') {
    doc.zoomScale = safeInput.zoomScale
  }
  if (safeInput.rotation !== undefined) {
    doc.rotation = safeInput.rotation
  }
  if (safeInput.readingTheme) {
    doc.readingTheme = safeInput.readingTheme
  }
  if (safeInput.readingDeltaSeconds) {
    doc.totalReadingSeconds += Math.max(0, safeInput.readingDeltaSeconds)
  }
  doc.lastReadAt = Date.now()
  index.lastActiveDocId = doc.docId
  await orca.storage.set(STORAGE_INDEX_KEY, toStorageJson(index))
  return cleanJson(doc)
}

export async function persistDocAnnotations(
  docId: string,
  annotations?: PdfAnnotation[],
  bookmarks?: PdfBookmark[]
): Promise<{ summary: DocSummary | null; data: DocAnnotationsData }> {
  const payload = cleanJson({
    docId,
    ...(annotations !== undefined ? { annotations } : {}),
    ...(bookmarks !== undefined ? { bookmarks } : {})
  })

  try {
    if (orca.plugin && typeof orca.plugin.request === 'function') {
      return await orca.plugin.request('pdf.saveDocData', payload)
    }
  } catch (err) {
    console.warn('[pdf-reader] worker saveDocData failed, falling back to direct orca.storage:', err)
  }

  // Direct storage failsafe so highlights, notes, and bookmarks NEVER fail to save
  if (!orca.storage) {
    throw new Error('无法访问插件存储 (orca.storage)')
  }
  const rawData = await orca.storage.get(docStorageKey(docId))
  const current = parseDocAnnotations(docId, rawData)
  const next: DocAnnotationsData = cleanJson({
    docId,
    annotations: annotations ?? current.annotations,
    bookmarks: bookmarks ?? current.bookmarks
  })
  await orca.storage.set(docStorageKey(docId), toStorageJson(next))

  const rawIndex = await orca.storage.get(STORAGE_INDEX_KEY)
  const index = parseLibraryIndex(rawIndex)
  const summary = index.docs[docId] ?? null
  if (summary) {
    summary.annotationCount = next.annotations.length
    summary.bookmarkCount = next.bookmarks.length
    summary.lastReadAt = Date.now()
    index.lastActiveDocId = docId
    await orca.storage.set(STORAGE_INDEX_KEY, toStorageJson(index))
  }
  return { summary: summary ? cleanJson(summary) : null, data: next }
}

export async function registerBakedPdfHash(docId: string, newSha256: string): Promise<void> {
  try {
    if (orca.plugin && typeof orca.plugin.request === 'function') {
      await orca.plugin.request('pdf.registerBakedHash', cleanJson({ docId, newSha256 }))
      return
    }
  } catch {
    // Fallback to direct storage index update
  }
  if (orca.storage) {
    const rawIndex = await orca.storage.get(STORAGE_INDEX_KEY).catch(() => null)
    const index = parseLibraryIndex(rawIndex)
    const summary = index.docs[docId]
    if (summary) {
      summary.sha256 = newSha256
      if (!summary.knownHashes.includes(newSha256)) {
        summary.knownHashes = [...summary.knownHashes.slice(-15), newSha256]
      }
      await orca.storage.set(STORAGE_INDEX_KEY, toStorageJson(index)).catch(() => undefined)
    }
  }
}

export interface BytesEditorController {
  readonly version: number
  readonly readOnly: boolean
  readonly bytes: Uint8Array
  applyPdfBytes(nextBytes: Uint8Array): Promise<void>
  onExternalBytes(listener: (bytes: Uint8Array, readOnly: boolean) => void): () => void
  dispose(): void
}

/** Connects to `orca.document` for a `contentKind: "bytes"` custom editor. */
export async function connectPdfBytesDocument(): Promise<BytesEditorController> {
  const docApi = orca.document
  if (!docApi) {
    throw new Error('orca.document is required for PDF custom editor')
  }

  const initial = await docApi.get()
  let currentVersion = initial.version
  let isReadOnly = initial.readOnly
  let currentBytes =
    initial.content.kind === 'bytes'
      ? new Uint8Array(initial.content.bytes).slice()
      : new TextEncoder().encode(initial.content.text)

  let pendingBytes: Uint8Array | null = null
  let inFlight: Promise<void> | null = null
  const listeners = new Set<(bytes: Uint8Array, readOnly: boolean) => void>()

  const sendEdit = async (bytesToSend: Uint8Array): Promise<void> => {
    if (isReadOnly) {
      throw Object.assign(new Error('当前 PDF 标签页为只读模式'), { code: 'not_permitted' })
    }
    const baseVersion = currentVersion
    const copy = bytesToSend.slice()
    await docApi.applyEdit({
      baseVersion,
      content: { kind: 'bytes', bytes: copy.buffer }
    })
    currentBytes = copy
  }

  const subChange = docApi.onDidChange((incoming) => {
    if (incoming.version <= currentVersion) {
      return
    }
    currentVersion = incoming.version
    isReadOnly = incoming.readOnly
    currentBytes =
      incoming.content.kind === 'bytes'
        ? new Uint8Array(incoming.content.bytes).slice()
        : new TextEncoder().encode(incoming.content.text)
    for (const listener of listeners) {
      listener(currentBytes, isReadOnly)
    }
  })

  const subFlush = orca.on('editor.flush', async () => {
    if (inFlight) {
      await inFlight
    }
    if (pendingBytes) {
      const next = pendingBytes
      pendingBytes = null
      await sendEdit(next)
    }
  })

  return {
    get version() {
      return currentVersion
    },
    get readOnly() {
      return isReadOnly
    },
    get bytes() {
      return currentBytes
    },
    async applyPdfBytes(nextBytes: Uint8Array): Promise<void> {
      pendingBytes = nextBytes
      const job = sendEdit(nextBytes).finally(() => {
        if (inFlight === job) {
          inFlight = null
        }
      })
      inFlight = job
      pendingBytes = null
      await job
    },
    onExternalBytes(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    dispose() {
      subChange.dispose()
      subFlush.dispose()
      listeners.clear()
    }
  }
}

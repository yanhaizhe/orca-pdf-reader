import { languageSetting, resolveLanguage, translator } from './i18n'
import { diffDoc, mergeDocChanges, restoreEmbedded } from './changes'
// Plugin background worker: scans workspace PDFs, manages atomic progress & annotation storage,
// serves custom editor & sidebar panel RPCs, handles palette commands, and updates the status bar.
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import { extractMarkdownHeadings, syncMarkdownExcerpt } from './md-utils'
import type {
  LibrarySnapshot,
  ResolveDocumentInput,
  ResolveDocumentOutput,
  UpdateProgressInput
} from './protocol'
import {
  cleanJson,
  computeProgressPercent,
  deriveDocId,
  docStorageKey,
  exportAnnotationsToMarkdown,
  findMatchingDoc,
  parseDocAnnotations,
  parseLibraryIndex,
  STORAGE_INDEX_KEY,
  type AnnotationSummaryItem,
  type DocAnnotationsData,
  type DocSummary,
  type LibraryIndex,
  type ReadingTheme,
  type WorkspaceMdFile,
  type WorkspacePdfFile,
  type ZoomMode
} from './types'

const MAX_PDF_SCAN_BYTES = 64 * 1024 * 1024
const MAX_MD_READ_BYTES = 512 * 1024
const MAX_SCAN_DEPTH = 6
const MAX_SCANNED_PDFS = 150
const MAX_SCANNED_MDS = 300
const MD_SCAN_TTL_MS = 15_000
const SKIPPED_SCAN_DIRS = new Set([
  'node_modules',
  '.git',
  '.orca',
  'dist',
  'build',
  'out',
  'target',
  'coverage',
  '.next',
  '.nuxt',
  '.venv',
  'venv'
])

const MAX_HASH_CACHE_ENTRIES = 500
const HASH_CONCURRENCY = 4

/** LRU cache `${absPath}:${size}:${mtimeMs}` -> sha256 to avoid rehashing unchanged workspace PDFs. */
const fileHashCache = new Map<string, string>()

function getCachedHash(key: string): string | undefined {
  const value = fileHashCache.get(key)
  if (value !== undefined) {
    // Refresh recency for LRU eviction
    fileHashCache.delete(key)
    fileHashCache.set(key, value)
  }
  return value
}

function setCachedHash(key: string, sha256: string): void {
  if (fileHashCache.has(key)) {
    fileHashCache.delete(key)
  } else if (fileHashCache.size >= MAX_HASH_CACHE_ENTRIES) {
    const oldest = fileHashCache.keys().next().value
    if (oldest !== undefined) {
      fileHashCache.delete(oldest)
    }
  }
  fileHashCache.set(key, sha256)
}

function isRemoteOrUnsupportedPath(hostId: string | null, wsPath: string): boolean {
  if (hostId !== null && hostId !== 'local') {
    return true
  }
  const lower = wsPath.toLowerCase()
  return (
    lower.startsWith('\\\\wsl.localhost\\') ||
    lower.startsWith('\\\\wsl$\\') ||
    lower.startsWith('//wsl.localhost/')
  )
}

function streamFileSha256(absPath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    const stream = createReadStream(absPath)
    stream.on('data', (chunk) => {
      hash.update(chunk)
    })
    stream.on('end', () => {
      resolve(hash.digest('hex'))
    })
    stream.on('error', (err) => {
      reject(err)
    })
  })
}

async function computeFileSha256(absPath: string, size: number, mtimeMs: number): Promise<string | null> {
  const cacheKey = `${absPath}:${size}:${Math.floor(mtimeMs)}`
  const cached = getCachedHash(cacheKey)
  if (cached) {
    return cached
  }
  try {
    const sha256 = await streamFileSha256(absPath)
    setCachedHash(cacheKey, sha256)
    return sha256
  } catch {
    return null
  }
}

async function scanDirectoryForPdfs(
  rootPath: string,
  workspaceId: string,
  workspaceName: string,
  index: LibraryIndex
): Promise<WorkspacePdfFile[]> {
  const candidates: Array<{
    fullPath: string
    relativePath: string
    fileName: string
    sizeBytes: number
    mtimeMs: number
  }> = []

  async function walk(currentDir: string, depth: number): Promise<void> {
    if (depth > MAX_SCAN_DEPTH || candidates.length >= MAX_SCANNED_PDFS) {
      return
    }
    let entries
    try {
      entries = await readdir(currentDir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (candidates.length >= MAX_SCANNED_PDFS) {
        return
      }
      if (entry.name.startsWith('.')) {
        continue
      }
      const fullPath = join(currentDir, entry.name)
      if (entry.isDirectory()) {
        if (!SKIPPED_SCAN_DIRS.has(entry.name)) {
          await walk(fullPath, depth + 1)
        }
      } else if (entry.isFile() && extname(entry.name).toLowerCase() === '.pdf') {
        try {
          const info = await stat(fullPath)
          if (!info.isFile() || info.size <= 0 || info.size > MAX_PDF_SCAN_BYTES) {
            continue
          }
          const relPath = relative(rootPath, fullPath).split(sep).join('/')
          candidates.push({
            fullPath,
            relativePath: relPath,
            fileName: entry.name,
            sizeBytes: info.size,
            mtimeMs: info.mtimeMs
          })
        } catch {
          // Skip unreadable files quietly.
        }
      }
    }
  }

  await walk(rootPath, 0)

  const results: WorkspacePdfFile[] = []
  let cursor = 0
  const workers = Array.from(
    { length: Math.min(HASH_CONCURRENCY, Math.max(1, candidates.length)) },
    async () => {
      while (cursor < candidates.length) {
        const item = candidates[cursor++]
        const sha256 = await computeFileSha256(item.fullPath, item.sizeBytes, item.mtimeMs)
        if (!sha256) {
          continue
        }
        const matched = findMatchingDoc(index, sha256)
        results.push({
          workspaceId,
          workspaceName,
          relativePath: item.relativePath,
          fileName: item.fileName,
          sizeBytes: item.sizeBytes,
          mtimeMs: item.mtimeMs,
          sha256,
          docId: matched?.docId ?? null
        })
      }
    }
  )
  await Promise.all(workers)

  results.sort((a, b) => b.mtimeMs - a.mtimeMs || a.relativePath.localeCompare(b.relativePath))
  return results
}

function resolveSafeMdPath(rootPath: string, rawRelativePath: string): { absPath: string; relPath: string } | null {
  const cleaned = rawRelativePath.trim().replace(/\\/g, '/').replace(/^\/+/, '')
  if (!cleaned || cleaned.includes('\0')) {
    return null
  }
  const withExt = /\.md$/i.test(cleaned) ? cleaned : `${cleaned}.md`
  const resolvedRoot = resolve(rootPath)
  const absPath = resolve(resolvedRoot, withExt)
  const rel = relative(resolvedRoot, absPath)
  if (!rel || rel.startsWith('..') || rel.includes(`..${sep}`) || absPath === resolvedRoot) {
    return null
  }
  return { absPath, relPath: rel.split(sep).join('/') }
}

async function scanDirectoryForMdFiles(
  rootPath: string,
  workspaceId: string,
  workspaceName: string
): Promise<WorkspaceMdFile[]> {
  const results: WorkspaceMdFile[] = []

  async function walk(currentDir: string, depth: number): Promise<void> {
    if (depth > MAX_SCAN_DEPTH || results.length >= MAX_SCANNED_MDS) {
      return
    }
    let entries
    try {
      entries = await readdir(currentDir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (results.length >= MAX_SCANNED_MDS) {
        return
      }
      if (entry.name.startsWith('.')) {
        continue
      }
      const fullPath = join(currentDir, entry.name)
      if (entry.isDirectory()) {
        if (!SKIPPED_SCAN_DIRS.has(entry.name)) {
          await walk(fullPath, depth + 1)
        }
      } else if (entry.isFile() && extname(entry.name).toLowerCase() === '.md') {
        try {
          const info = await stat(fullPath)
          if (!info.isFile()) {
            continue
          }
          const relPath = relative(rootPath, fullPath).split(sep).join('/')
          results.push({
            workspaceId,
            workspaceName,
            relativePath: relPath,
            fileName: entry.name,
            sizeBytes: info.size,
            mtimeMs: info.mtimeMs
          })
        } catch {
          // Skip unreadable files quietly.
        }
      }
    }
  }

  await walk(rootPath, 0)
  results.sort((a, b) => b.mtimeMs - a.mtimeMs || a.relativePath.localeCompare(b.relativePath))
  return results
}

function defaultZoomFromSetting(settingValue: unknown): { zoomMode: ZoomMode; zoomScale: number } {
  if (settingValue === 'fit-page') {
    return { zoomMode: 'fit-page', zoomScale: 1 }
  }
  if (settingValue === '100' || settingValue === '125' || settingValue === '150') {
    return { zoomMode: 'custom', zoomScale: Number(settingValue) / 100 }
  }
  return { zoomMode: 'fit-width', zoomScale: 1 }
}

function truncateLabel(value: string, maxChars: number): string {
  if (value.length <= maxChars) {
    return value
  }
  return `${value.slice(0, Math.max(1, maxChars - 1))}…`
}

export default function activate(orca: OrcaWorkerApi): void {
  // The worker has no locale API. Remember the most recent locale supplied by
  // an editor or library so commands can use it even before a panel reopens.
  const localeKey = 'pdfReader.hostLocale'
  let locale = ''
  let preference = languageSetting(null)
  const language = () => resolveLanguage(preference, locale)
  const t: ReturnType<typeof translator> = (key, ...args) => translator(language())(key, ...args)
  const languageReady = Promise.all([
    orca.settings.get('language').catch(() => undefined),
    orca.storage.get(localeKey).catch(() => null)
  ]).then(([pref, remembered]) => {
    preference = languageSetting(pref)
    if (typeof remembered === 'string') locale = remembered
  })

  async function useLocale(tag?: string) {
    await languageReady
    if (tag && tag !== locale) {
      locale = tag
      await orca.storage.set(localeKey, tag).catch(() => undefined)
    }
  }
  orca.settings.onDidChange(async ({ key }) => {
    if (key !== 'language') return
    await languageReady
    preference = languageSetting(await orca.settings.get('language'))
    await refreshStatusBar()
  })

  let mutationChain: Promise<void> = Promise.resolve()
  let cachedWorkspacePdfs: WorkspacePdfFile[] = []
  let cachedWorkspaceId: string | null = null
  let cachedWorkspaceName: string | null = null
  let hasScannedWorkspace = false

  // Lazy Markdown file list cache: only populated on demand when linking annotations to .md files.
  let cachedWorkspaceMdFiles: WorkspaceMdFile[] = []
  let cachedMdWorkspaceId: string | null = null
  let cachedMdWorkspaceName: string | null = null
  let cachedMdScannedAt = 0

  function serialize<T>(fn: () => Promise<T>): Promise<T> {
    const next = mutationChain.then(fn, fn)
    mutationChain = next.then(
      () => undefined,
      () => undefined
    )
    return next
  }

  function toPlainJson(value: unknown): import('orca/host').JsonValue {
    return cleanJson(value) as import('orca/host').JsonValue
  }

  function registerHandler<K extends keyof import('orca').PluginRequests>(
    name: K,
    handler: (
      input: import('orca').PluginRequestInput<K>,
      context: import('orca/worker').PanelRequestContext
    ) => Promise<import('orca').PluginRequestOutput<K>>
  ): void {
    orca.panels.handle(name, async (input, context) => {
      await languageReady
      const out = await handler(input, context)
      return cleanJson(out)
    })
  }

  function postEvent<K extends keyof import('orca').PluginPanelEvents>(
    event: K,
    payload: import('orca').PluginPanelEvents[K]
  ): void {
    orca.panels.post(event, cleanJson(payload))
  }

  async function readIndex(): Promise<LibraryIndex> {
    const raw = await orca.storage.get(STORAGE_INDEX_KEY)
    return parseLibraryIndex(raw)
  }

  async function writeIndex(index: LibraryIndex): Promise<void> {
    await orca.storage.set(STORAGE_INDEX_KEY, toPlainJson(index))
  }

  async function readDocData(docId: string): Promise<DocAnnotationsData> {
    const raw = await orca.storage.get(docStorageKey(docId))
    return parseDocAnnotations(docId, raw)
  }

  async function writeDocData(data: DocAnnotationsData): Promise<void> {
    await orca.storage.set(docStorageKey(data.docId), toPlainJson(data))
  }

  async function refreshStatusBar(index?: LibraryIndex): Promise<void> {
    await languageReady
    if (!orca.host.has('statusBar.update')) {
      return
    }
    const current = index ?? (await readIndex())
    const activeDoc =
      (current.lastActiveDocId ? current.docs[current.lastActiveDocId] : undefined) ??
      Object.values(current.docs).sort((a, b) => b.lastReadAt - a.lastReadAt)[0]

    if (!activeDoc) {
      const count = cachedWorkspacePdfs.length
      await orca.host
        .call('statusBar.update', {
          id: 'reading-progress',
          icon: 'book',
          text: count > 0 ? `PDF (${count})` : 'PDF',
          tone: 'neutral',
          tooltip: count > 0 ? t('当前工作区发现 {0} 个 PDF 文件', count) : t('PDF 阅读器与批注'),
          visible: true
        })
        .catch(() => undefined)
      return
    }

    const pct = computeProgressPercent(activeDoc)
    const displayTitle = activeDoc.customTitle || activeDoc.fileName || activeDoc.title || 'PDF'
    const shortName = truncateLabel(displayTitle.replace(/\.pdf$/i, ''), 22)
    const statusText = truncateLabel(
      `${shortName} · ${activeDoc.currentPage}/${activeDoc.totalPages} (${pct}%)`,
      62
    )
    const tooltip = truncateLabel(
      t('继续阅读《{0}》— 第 {1}/{2} 页 ({3}%) · 批注 {4} 处 · 书签 {5} 个', displayTitle, activeDoc.currentPage, activeDoc.totalPages, pct, activeDoc.annotationCount, activeDoc.bookmarkCount),
      250
    )

    await orca.host
      .call('statusBar.update', {
        id: 'reading-progress',
        icon: 'book',
        text: statusText,
        tone: activeDoc.completed ? 'success' : 'accent',
        tooltip,
        visible: true
      })
      .catch(() => undefined)
  }

  async function refreshWorkspaceScan(force = false): Promise<{
    workspaceId: string | null
    workspaceName: string | null
    pdfs: WorkspacePdfFile[]
  }> {
    let focusedId: string | null = null
    let focusedName: string | null = null
    try {
      const ctx = await orca.host.call('workspace.readContext')
      focusedId = ctx?.workspaceId ?? null
      focusedName = ctx?.displayName ?? null
    } catch {
      return { workspaceId: null, workspaceName: null, pdfs: [] }
    }

    if (!focusedId) {
      cachedWorkspaceId = null
      cachedWorkspaceName = null
      cachedWorkspacePdfs = []
      hasScannedWorkspace = false
      return { workspaceId: null, workspaceName: null, pdfs: [] }
    }

    if (!force && hasScannedWorkspace && focusedId === cachedWorkspaceId) {
      return {
        workspaceId: cachedWorkspaceId,
        workspaceName: cachedWorkspaceName,
        pdfs: cachedWorkspacePdfs
      }
    }

    let wsPath: string | null = null
    let hostId: string | null = null
    try {
      const list = await orca.host.call('workspace.list')
      const row = list.workspaces.find((w) => w.id === focusedId)
      if (row) {
        wsPath = row.path
        hostId = row.hostId
        focusedName = row.name || focusedName
      }
    } catch {
      wsPath = null
    }

    const index = await readIndex()
    if (!wsPath || isRemoteOrUnsupportedPath(hostId, wsPath)) {
      cachedWorkspaceId = focusedId
      cachedWorkspaceName = focusedName
      cachedWorkspacePdfs = []
      hasScannedWorkspace = true
      return { workspaceId: focusedId, workspaceName: focusedName, pdfs: [] }
    }

    const scanned = await scanDirectoryForPdfs(wsPath, focusedId, focusedName ?? basename(wsPath), index)

    // Backfill filenames/paths into existing DocSummary records matched by sha256.
    await serialize(async () => {
      const latest = await readIndex()
      let dirty = false
      for (const pdf of scanned) {
        const matched = findMatchingDoc(latest, pdf.sha256)
        if (matched) {
          pdf.docId = matched.docId
          if (
            matched.relativePath !== pdf.relativePath ||
            matched.fileName !== pdf.fileName ||
            matched.workspaceId !== pdf.workspaceId
          ) {
            matched.relativePath = pdf.relativePath
            matched.fileName = pdf.fileName
            matched.workspaceId = pdf.workspaceId
            if (!matched.customTitle && (!matched.title || matched.title.startsWith('PDF '))) {
              matched.title = pdf.fileName.replace(/\.pdf$/i, '')
            }
            dirty = true
          }
        }
      }
      if (dirty) {
        await writeIndex(latest)
      }
    })

    cachedWorkspaceId = focusedId
    cachedWorkspaceName = focusedName
    cachedWorkspacePdfs = scanned
    hasScannedWorkspace = true
    return { workspaceId: focusedId, workspaceName: focusedName, pdfs: scanned }
  }

  async function collectRecentAnnotations(
    index: LibraryIndex,
    limit = 60
  ): Promise<AnnotationSummaryItem[]> {
    const docs = Object.values(index.docs)
      .filter((d) => d.annotationCount > 0)
      .sort((a, b) => b.lastReadAt - a.lastReadAt)
      .slice(0, 20)

    const loaded = await Promise.all(
      docs.map(async (doc) => ({
        doc,
        data: await readDocData(doc.docId)
      }))
    )

    const items: AnnotationSummaryItem[] = []
    for (const { doc, data } of loaded) {
      const docTitle = doc.customTitle || doc.fileName || doc.title || t('PDF 文档')
      for (const annotation of data.annotations) {
        items.push({
          docId: doc.docId,
          docTitle,
          relativePath: doc.relativePath,
          workspaceId: doc.workspaceId,
          annotation
        })
      }
    }
    items.sort((a, b) => b.annotation.updatedAt - a.annotation.updatedAt)
    return items.slice(0, limit)
  }

  function notifyPanels(
    index: LibraryIndex,
    updatedDocId?: string,
    kind: 'progress' | 'annotations' | 'meta' | 'workspace' = 'meta'
  ): void {
    postEvent('pdf.libraryChanged', {
      lastActiveDocId: index.lastActiveDocId,
      ...(updatedDocId !== undefined ? { updatedDocId } : {}),
      kind
    })
  }

  // RPC 1: Get snapshot for sidebar panel
  registerHandler('pdf.getSnapshot', async (input): Promise<LibrarySnapshot> => {
    await useLocale(input?.locale)
    const ws = await refreshWorkspaceScan(Boolean(input?.rescan))
    const index = await readIndex()
    const recentAnnotations = await collectRecentAnnotations(index)
    await refreshStatusBar(index)
    return {
      workspaceId: ws.workspaceId,
      workspaceName: ws.workspaceName,
      index,
      workspacePdfs: ws.pdfs,
      recentAnnotations
    }
  })

  // RPC 2: Resolve or create document record when custom editor loads a PDF
  registerHandler(
    'pdf.resolveDocument',
    async (input: ResolveDocumentInput): Promise<ResolveDocumentOutput> => {
      await useLocale(input.locale)
      if (!hasScannedWorkspace) {
        await refreshWorkspaceScan(false).catch(() => undefined)
      }

      return serialize(async () => {
        const index = await readIndex()
        const matchedFile = cachedWorkspacePdfs.find((f) => f.sha256 === input.sha256)
        let summary = findMatchingDoc(index, input.sha256, input.pdfFingerprint, input.totalPages)

        const defaultZoomSetting = await orca.settings.get('defaultZoom').catch(() => 'fit-width')
        const defaultThemeSetting = (await orca.settings
          .get('readingTheme')
          .catch(() => 'original')) as ReadingTheme
        const zoomDefaults = defaultZoomFromSetting(defaultZoomSetting)
        const now = Date.now()

        if (!summary) {
          const docId = deriveDocId(input.sha256, input.pdfFingerprint)
          const cleanMetaTitle = input.metadataTitle?.trim()
          const fallbackName = matchedFile
            ? matchedFile.fileName.replace(/\.pdf$/i, '')
            : cleanMetaTitle || `PDF ${input.sha256.slice(0, 8)}`

          summary = {
            docId,
            sha256: input.sha256,
            knownHashes: [input.sha256],
            pdfFingerprint: input.pdfFingerprint,
            title: fallbackName,
            author: input.metadataAuthor?.trim() || undefined,
            fileName: matchedFile?.fileName,
            relativePath: matchedFile?.relativePath,
            workspaceId: matchedFile?.workspaceId ?? cachedWorkspaceId ?? undefined,
            totalPages: Math.max(1, input.totalPages),
            currentPage: 1,
            furthestPage: 1,
            scrollRatio: 0,
            zoomMode: zoomDefaults.zoomMode,
            zoomScale: zoomDefaults.zoomScale,
            rotation: 0,
            readingTheme: defaultThemeSetting || 'original',
            annotationCount: 0,
            bookmarkCount: 0,
            totalReadingSeconds: 0,
            lastReadAt: now,
            completed: false
          }
          index.docs[docId] = summary
        } else {
          summary.sha256 = input.sha256
          if (!Array.isArray(summary.knownHashes)) {
            summary.knownHashes = [input.sha256]
          } else if (!summary.knownHashes.includes(input.sha256)) {
            summary.knownHashes = [...summary.knownHashes.slice(-15), input.sha256]
          }
          if (input.pdfFingerprint && !summary.pdfFingerprint) {
            summary.pdfFingerprint = input.pdfFingerprint
          }
          if (input.totalPages > 0) {
            summary.totalPages = input.totalPages
            summary.currentPage = Math.min(summary.currentPage, input.totalPages)
            summary.furthestPage = Math.min(Math.max(1, summary.furthestPage), input.totalPages)
          }
          if (matchedFile) {
            summary.fileName = matchedFile.fileName
            summary.relativePath = matchedFile.relativePath
            summary.workspaceId = matchedFile.workspaceId
            matchedFile.docId = summary.docId
          }
          if (input.metadataAuthor?.trim() && !summary.author) {
            summary.author = input.metadataAuthor.trim()
          }
          summary.lastReadAt = now
          index.docs[summary.docId] = summary
        }

        const stored = await readDocData(summary.docId)
        const data = restoreEmbedded(stored, input.embedded)
        if (data !== stored) await writeDocData(data)
        summary.annotationCount = data.annotations.length
        summary.bookmarkCount = data.bookmarks.length
        index.lastActiveDocId = summary.docId

        // Consume matching pendingJump if it was requested within the last 30 seconds.
        let pendingJump = index.pendingJump ?? null
        if (pendingJump) {
          const fresh = now - pendingJump.requestedAt < 30_000
          const matchesDoc =
            pendingJump.docId === summary.docId || pendingJump.sha256 === input.sha256
          if (fresh && matchesDoc) {
            index.pendingJump = null
          } else {
            if (!fresh) {
              index.pendingJump = null
            }
            pendingJump = null
          }
        }

        await writeIndex(index)
        await refreshStatusBar(index)
        notifyPanels(index, summary.docId)

        return { summary, data, pendingJump }
      })
    }
  )

  // RPC 3: Persist reading progress
  registerHandler('pdf.updateProgress', async (input: UpdateProgressInput) => {
    return serialize(async () => {
      const index = await readIndex()
      let existing = index.docs[input.docId]
      if (!existing) {
        if (!input.sha256) {
          throw Object.assign(new Error(t('找不到文档 {0}。', input.docId)), {
            code: 'invalid_params'
          })
        }
        // Gracefully re-register if the record was deleted from the sidebar while still open in an editor tab.
        const matchedFile = cachedWorkspacePdfs.find((f) => f.sha256 === input.sha256)
        existing = {
          docId: input.docId,
          sha256: input.sha256,
          knownHashes: [input.sha256],
          title: matchedFile ? matchedFile.fileName.replace(/\.pdf$/i, '') : `PDF ${input.sha256.slice(0, 8)}`,
          fileName: matchedFile?.fileName,
          relativePath: matchedFile?.relativePath,
          workspaceId: matchedFile?.workspaceId ?? cachedWorkspaceId ?? undefined,
          totalPages: Math.max(1, input.totalPages || 1),
          currentPage: 1,
          furthestPage: 1,
          scrollRatio: 0,
          zoomMode: input.zoomMode || 'fit-width',
          zoomScale: input.zoomScale || 1,
          rotation: input.rotation || 0,
          readingTheme: input.readingTheme || 'original',
          annotationCount: 0,
          bookmarkCount: 0,
          totalReadingSeconds: 0,
          lastReadAt: Date.now(),
          completed: false
        }
        index.docs[input.docId] = existing
      }

      const totalPages =
        input.totalPages && input.totalPages > 0 ? input.totalPages : existing.totalPages
      const clampedPage = Math.max(1, Math.min(totalPages, Math.round(input.currentPage || 1)))
      const clampedRatio = Math.max(0, Math.min(1, Number(input.scrollRatio) || 0))
      const deltaSec = Math.max(0, Math.min(300, Math.round(input.readingDeltaSeconds ?? 0)))

      existing.totalPages = totalPages
      existing.currentPage = clampedPage
      existing.furthestPage = Math.max(existing.furthestPage || 1, clampedPage)
      existing.scrollRatio = clampedRatio
      if (input.sha256) {
        existing.sha256 = input.sha256
        if (!existing.knownHashes.includes(input.sha256)) {
          existing.knownHashes = [...existing.knownHashes.slice(-15), input.sha256]
        }
      }
      if (input.zoomMode) {
        existing.zoomMode = input.zoomMode
      }
      if (typeof input.zoomScale === 'number' && input.zoomScale > 0) {
        existing.zoomScale = input.zoomScale
      }
      if (input.rotation !== undefined) {
        existing.rotation = input.rotation
      }
      if (input.readingTheme) {
        existing.readingTheme = input.readingTheme
      }
      if (deltaSec > 0) {
        existing.totalReadingSeconds = (existing.totalReadingSeconds || 0) + deltaSec
      }
      if (input.completed !== undefined) {
        existing.completed = input.completed
      } else if (clampedPage >= totalPages && totalPages > 0 && clampedRatio >= 0.85) {
        existing.completed = true
      }
      existing.lastReadAt = Date.now()
      index.lastActiveDocId = existing.docId

      await writeIndex(index)
      await refreshStatusBar(index)
      notifyPanels(index, existing.docId, 'progress')
      return { summary: existing }
    })
  })

  // RPC 4: Save annotations and/or bookmarks
  registerHandler('pdf.saveDocData', async ({ docId, annotations, bookmarks, changes }) => {
    return serialize(async () => {
      const index = await readIndex()
      const summary = index.docs[docId]
      if (!summary) {
        throw Object.assign(new Error(t('找不到文档 {0}。', docId)), { code: 'invalid_params' })
      }
      const current = await readDocData(docId)
      // Legacy callers without a baseline can upsert, but cannot infer deletions.
      const patch = changes ?? diffDoc(
        { docId, annotations: [], bookmarks: [] },
        { docId, annotations: annotations ?? [], bookmarks: bookmarks ?? [] }
      )
      const { data: nextData, conflicts } = mergeDocChanges(current, patch)
      if (nextData !== current) await writeDocData(nextData)

      summary.annotationCount = nextData.annotations.length
      summary.bookmarkCount = nextData.bookmarks.length
      summary.lastReadAt = Date.now()
      index.lastActiveDocId = docId

      await writeIndex(index)
      await refreshStatusBar(index)
      notifyPanels(index, docId, 'annotations')
      return { summary, data: nextData, conflicts }
    })
  })

  // RPC 5: Register newly baked PDF SHA-256 hash so reloading keeps progress & annotations
  registerHandler('pdf.registerBakedHash', async ({ docId, newSha256 }) => {
    return serialize(async () => {
      const index = await readIndex()
      const summary = index.docs[docId] ?? null
      if (!summary) {
        return { summary: null }
      }
      summary.sha256 = newSha256
      if (!summary.knownHashes.includes(newSha256)) {
        summary.knownHashes = [...summary.knownHashes.slice(-15), newSha256]
      }
      await writeIndex(index)
      return { summary }
    })
  })

  // RPC 6: Update custom title / completion / reset progress
  registerHandler(
    'pdf.updateDocMeta',
    async ({ docId, customTitle, completed, resetProgress }) => {
      return serialize(async () => {
        const index = await readIndex()
        const summary = index.docs[docId] ?? null
        if (!summary) {
          return { summary: null }
        }
        if (customTitle !== undefined) {
          const trimmed = customTitle.trim()
          summary.customTitle = trimmed || undefined
        }
        if (completed !== undefined) {
          summary.completed = completed
        }
        if (resetProgress) {
          summary.currentPage = 1
          summary.furthestPage = 1
          summary.scrollRatio = 0
          summary.completed = false
        }
        summary.lastReadAt = Date.now()
        await writeIndex(index)
        await refreshStatusBar(index)
        notifyPanels(index, docId)
        return { summary }
      })
    }
  )

  // RPC 7: Remove saved document record
  registerHandler('pdf.removeDocRecord', async ({ docId }) => {
    return serialize(async () => {
      const index = await readIndex()
      const existed = Boolean(index.docs[docId])
      delete index.docs[docId]
      if (index.lastActiveDocId === docId) {
        const newest = Object.values(index.docs).sort((a, b) => b.lastReadAt - a.lastReadAt)[0]
        index.lastActiveDocId = newest?.docId ?? null
      }
      await orca.storage.delete(docStorageKey(docId))
      for (const f of cachedWorkspacePdfs) {
        if (f.docId === docId) {
          f.docId = null
        }
      }
      await writeIndex(index)
      await refreshStatusBar(index)
      notifyPanels(index)
      return { removed: existed }
    })
  })

  // RPC 8: Open a PDF in Orca's editor tab & jump to page/annotation
  registerHandler('pdf.openDocument', async (input) => {
    const index = await readIndex()
    const summary = input.docId ? index.docs[input.docId] : undefined
    let targetWorkspaceId = input.workspaceId ?? summary?.workspaceId ?? cachedWorkspaceId
    let targetRelativePath = input.relativePath ?? summary?.relativePath

    if (!targetRelativePath && summary) {
      if (!hasScannedWorkspace) {
        await refreshWorkspaceScan(false).catch(() => undefined)
      }
      const byHash = cachedWorkspacePdfs.find(
        (f) => f.sha256 === summary.sha256 || summary.knownHashes.includes(f.sha256)
      )
      if (byHash) {
        targetWorkspaceId = byHash.workspaceId
        targetRelativePath = byHash.relativePath
      }
    }

    if (!targetWorkspaceId) {
      const ctx = await orca.host.call('workspace.readContext').catch(() => null)
      targetWorkspaceId = ctx?.workspaceId ?? null
    }

    const jumpPage = input.page ?? summary?.currentPage ?? 1
    const jumpRatio = input.scrollRatio ?? (input.page ? 0 : (summary?.scrollRatio ?? 0))

    await serialize(async () => {
      const latest = await readIndex()
      latest.pendingJump = {
        docId: input.docId ?? summary?.docId,
        sha256: summary?.sha256,
        page: jumpPage,
        scrollRatio: jumpRatio,
        annotationId: input.annotationId,
        requestedAt: Date.now()
      }
      await writeIndex(latest)
    })

    // Broadcast immediately in case the tab is already open in Orca.
    postEvent('pdf.navigate', {
      docId: input.docId ?? summary?.docId,
      sha256: summary?.sha256,
      page: jumpPage,
      scrollRatio: jumpRatio,
      annotationId: input.annotationId
    })

    if (!targetWorkspaceId || !targetRelativePath) {
      return {
        opened: false,
        reason: t('未在当前工作区找到该 PDF 文件路径，请在文件树中直接点击打开。')
      }
    }

    try {
      await orca.host.call('editor.open', {
        workspaceId: targetWorkspaceId,
        path: targetRelativePath
      })
      return { opened: true }
    } catch (err) {
      // If the file was moved/renamed inside the workspace, rescan once by hash and retry.
      if (summary) {
        const refreshed = await refreshWorkspaceScan(true).catch(() => null)
        const relocated = refreshed?.pdfs.find(
          (f) => f.sha256 === summary.sha256 || summary.knownHashes.includes(f.sha256)
        )
        if (relocated && relocated.relativePath !== targetRelativePath) {
          try {
            await orca.host.call('editor.open', {
              workspaceId: relocated.workspaceId,
              path: relocated.relativePath
            })
            return { opened: true }
          } catch {
            // Fall through to original error
          }
        }
      }
      return {
        opened: false,
        reason: err instanceof Error ? err.message : t('无法在编辑器中打开该文件')
      }
    }
  })

  // RPC 9: Export Markdown notes for one document or all documents
  registerHandler('pdf.exportMarkdown', async ({ docId }) => {
    const index = await readIndex()
    if (docId && index.docs[docId]) {
      const doc = index.docs[docId]
      const data = await readDocData(docId)
      const baseName = (doc.customTitle || doc.fileName || doc.title || 'pdf-notes')
        .replace(/\.pdf$/i, '')
        .replace(/[\\/:*?"<>|]+/g, '-')
      return {
        markdown: exportAnnotationsToMarkdown(doc, data, language()),
        suggestedName: `${baseName}-notes.md`
      }
    }

    const docs = Object.values(index.docs).sort((a, b) => b.lastReadAt - a.lastReadAt)
    const sections: string[] = []
    for (const doc of docs) {
      const data = await readDocData(doc.docId)
      if (data.annotations.length > 0 || data.bookmarks.length > 0 || doc.currentPage > 1) {
        sections.push(exportAnnotationsToMarkdown(doc, data, language()))
      }
    }
    return {
      markdown:
        sections.length > 0
          ? sections.join('\n---\n\n')
          : '# PDF ' + t('阅读笔记') + '\n\n_' + t('暂无阅读进度与批注记录。') + '_\n',
      suggestedName: 'orca-pdf-reading-notes.md'
    }
  })

  async function resolveWorkspaceFsPath(
    requestedWorkspaceId?: string
  ): Promise<{ workspaceId: string | null; workspaceName: string | null; wsPath: string | null }> {
    let targetId = requestedWorkspaceId ?? null
    let targetName: string | null = null

    if (!targetId) {
      try {
        const ctx = await orca.host.call('workspace.readContext')
        targetId = ctx?.workspaceId ?? null
        targetName = ctx?.displayName ?? null
      } catch {
        return { workspaceId: null, workspaceName: null, wsPath: null }
      }
    }
    if (!targetId) {
      return { workspaceId: null, workspaceName: null, wsPath: null }
    }

    try {
      const list = await orca.host.call('workspace.list')
      const row = list.workspaces.find((w) => w.id === targetId)
      if (!row || !row.path || isRemoteOrUnsupportedPath(row.hostId, row.path)) {
        return { workspaceId: targetId, workspaceName: row?.name ?? targetName, wsPath: null }
      }
      return {
        workspaceId: targetId,
        workspaceName: row.name || targetName || basename(row.path),
        wsPath: row.path
      }
    } catch {
      return { workspaceId: targetId, workspaceName: targetName, wsPath: null }
    }
  }

  // RPC 10: Lazily list Markdown files in focused workspace (never runs on startup or PDF scroll)
  registerHandler('pdf.listWorkspaceMdFiles', async (input) => {
    const resolved = await resolveWorkspaceFsPath()
    if (!resolved.workspaceId || !resolved.wsPath) {
      return {
        workspaceId: resolved.workspaceId,
        workspaceName: resolved.workspaceName,
        files: []
      }
    }
    const fresh =
      !input?.rescan &&
      cachedMdWorkspaceId === resolved.workspaceId &&
      Date.now() - cachedMdScannedAt < MD_SCAN_TTL_MS
    if (fresh) {
      return {
        workspaceId: cachedMdWorkspaceId,
        workspaceName: cachedMdWorkspaceName,
        files: cachedWorkspaceMdFiles
      }
    }
    const files = await scanDirectoryForMdFiles(
      resolved.wsPath,
      resolved.workspaceId,
      resolved.workspaceName ?? basename(resolved.wsPath)
    )
    cachedMdWorkspaceId = resolved.workspaceId
    cachedMdWorkspaceName = resolved.workspaceName
    cachedWorkspaceMdFiles = files
    cachedMdScannedAt = Date.now()
    return {
      workspaceId: resolved.workspaceId,
      workspaceName: resolved.workspaceName,
      files
    }
  })

  // RPC 11: Read ATX headings (# .. ######) from a single selected workspace .md file
  registerHandler('pdf.readMdHeadings', async ({ workspaceId, relativePath }) => {
    const resolved = await resolveWorkspaceFsPath(workspaceId)
    if (!resolved.wsPath) {
      return { headings: [] }
    }
    const safe = resolveSafeMdPath(resolved.wsPath, relativePath)
    if (!safe) {
      return { headings: [] }
    }
    try {
      const info = await stat(safe.absPath)
      if (!info.isFile() || info.size > MAX_MD_READ_BYTES) {
        return { headings: [] }
      }
      const text = await readFile(safe.absPath, 'utf8')
      return { headings: extractMarkdownHeadings(text) }
    } catch {
      return { headings: [] }
    }
  })

  // RPC 12: Append or insert a PDF excerpt under a heading in a workspace .md file
  registerHandler(
    'pdf.appendToMd',
    async ({ workspaceId, relativePath, heading, createIfMissing, content, previousContent }) => {
      const resolved = await resolveWorkspaceFsPath(workspaceId)
      if (!resolved.workspaceId || !resolved.wsPath) {
        return {
          written: false,
          relativePath,
          reason: t('当前工作区路径不可写（仅支持本地工作区）。')
        }
      }
      const safe = resolveSafeMdPath(resolved.wsPath, relativePath)
      if (!safe) {
        return {
          written: false,
          relativePath,
          reason: t('无效的 Markdown 路径（必须位于当前工作区内）。')
        }
      }

      return serialize(async () => {
        let existing = ''
        let fileExists = false
        try {
          const info = await stat(safe.absPath)
          if (info.isFile()) {
            fileExists = true
            if (info.size > MAX_MD_READ_BYTES * 4) {
              return {
                written: false,
                relativePath: safe.relPath,
                workspaceId: resolved.workspaceId ?? undefined,
                reason: t('目标 Markdown 文件过大（超过 2MB），已跳过自动写入。')
              }
            }
            existing = await readFile(safe.absPath, 'utf8')
          }
        } catch (err) {
          if (fileExists || (err as { code?: string }).code !== 'ENOENT') throw err
        }

        if (!fileExists && !createIfMissing) {
          return {
            written: false,
            relativePath: safe.relPath,
            workspaceId: resolved.workspaceId ?? undefined,
            reason: t('文件不存在：{0}', safe.relPath)
          }
        }

        if (!fileExists) {
          await mkdir(dirname(safe.absPath), { recursive: true })
          const defaultTitle = basename(safe.relPath, extname(safe.relPath))
          existing = `# ${defaultTitle}\n`
        }

        try {
          const nextContent = syncMarkdownExcerpt(existing, content,
            text => createHash('sha256').update(text).digest('hex'), heading, previousContent, language())
          if (nextContent !== existing || !fileExists) {
            if (fileExists && await readFile(safe.absPath, 'utf8') !== existing) {
              throw new Error(t('笔记文件已变化，请重试同步。'))
            }
            await writeFile(safe.absPath, nextContent, 'utf8')
          }
        } catch (err) {
          return { written: false, relativePath: safe.relPath,
            reason: err instanceof Error ? err.message : t('写入失败') }
        }
        // Invalidate MD file cache if we created a new file so it appears immediately next time.
        if (!fileExists) {
          cachedMdScannedAt = 0
        }
        return {
          written: true,
          relativePath: safe.relPath,
          workspaceId: resolved.workspaceId ?? undefined
        }
      })
    }
  )

  // RPC 13: Open a workspace .md file in an Orca editor tab
  registerHandler('pdf.openMdFile', async ({ workspaceId, relativePath }) => {
    const resolved = await resolveWorkspaceFsPath(workspaceId)
    const targetWorkspaceId = resolved.workspaceId ?? cachedWorkspaceId
    const safePath = resolved.wsPath
      ? resolveSafeMdPath(resolved.wsPath, relativePath)?.relPath
      : relativePath.trim().replace(/\\/g, '/').replace(/^\/+/, '')

    if (!targetWorkspaceId || !safePath) {
      return { opened: false, reason: t('未找到目标 Markdown 文件或所属工作区。') }
    }
    try {
      await orca.host.call('editor.open', {
        workspaceId: targetWorkspaceId,
        path: safePath
      })
      return { opened: true }
    } catch (err) {
      return {
        opened: false,
        reason: err instanceof Error ? err.message : t('无法打开该 Markdown 文件')
      }
    }
  })

  // Command 1: Resume last-read PDF
  orca.commands.register('pdfReader.resumeLast', async () => {
    await languageReady
    const ws = await refreshWorkspaceScan(false)
    const index = await readIndex()
    const candidates = Object.values(index.docs).sort((a, b) => b.lastReadAt - a.lastReadAt)
    const active =
      (index.lastActiveDocId ? index.docs[index.lastActiveDocId] : undefined) ?? candidates[0]

    if (active) {
      const matched =
        (active.relativePath && active.workspaceId
          ? { workspaceId: active.workspaceId, relativePath: active.relativePath }
          : undefined) ??
        ws.pdfs.find(
          (f) => f.sha256 === active.sha256 || active.knownHashes.includes(f.sha256)
        )

      if (matched && matched.workspaceId && matched.relativePath) {
        await serialize(async () => {
          const latest = await readIndex()
          latest.pendingJump = {
            docId: active.docId,
            sha256: active.sha256,
            page: active.currentPage,
            scrollRatio: active.scrollRatio,
            requestedAt: Date.now()
          }
          await writeIndex(latest)
        })
        postEvent('pdf.navigate', {
          docId: active.docId,
          sha256: active.sha256,
          page: active.currentPage,
          scrollRatio: active.scrollRatio
        })
        await orca.host.call('editor.open', {
          workspaceId: matched.workspaceId,
          path: matched.relativePath
        })
        const pct = computeProgressPercent(active)
        return t('已继续打开《{0}》（第 {1}/{2} 页 · {3}%）', active.customTitle || active.fileName || active.title, active.currentPage, active.totalPages, pct)
      }
    }

    if (ws.pdfs.length > 0 && ws.workspaceId) {
      const first = ws.pdfs[0]
      await orca.host.call('editor.open', {
        workspaceId: ws.workspaceId,
        path: first.relativePath
      })
      return t('已打开《{0}》', first.fileName)
    }

    return t('当前工作区暂未找到可继续阅读的 PDF 文件。')
  })

  // Command 2: Rescan workspace PDFs
  orca.commands.register('pdfReader.scanWorkspace', async () => {
    const ws = await refreshWorkspaceScan(true)
    const index = await readIndex()
    await refreshStatusBar(index)
    notifyPanels(index, undefined, 'workspace')
    return ws.workspaceId
      ? t('已在工作区「{0}」扫描到 {1} 个 PDF 文件', ws.workspaceName ?? ws.workspaceId, ws.pdfs.length)
      : t('当前未聚焦任何工作区。')
  })

  // Event: Focused workspace changed
  orca.events.on('workspace.changed', async () => {
    cachedMdWorkspaceId = null
    cachedMdWorkspaceName = null
    cachedWorkspaceMdFiles = []
    cachedMdScannedAt = 0
    await refreshWorkspaceScan(true).catch(() => undefined)
    const index = await readIndex()
    await refreshStatusBar(index)
    notifyPanels(index, undefined, 'workspace')
  })

  // Initialize status bar asynchronously on worker startup.
  void (async () => {
    await refreshWorkspaceScan(false).catch(() => undefined)
    await refreshStatusBar().catch(() => undefined)
  })()
}

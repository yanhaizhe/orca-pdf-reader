import { bindEditorLanguage, language, t } from './locale'
import { languageSetting, resolveLanguage, type LanguageSetting } from '../src/i18n'
// Custom editor entry for .pdf files: virtualized PDF.js rendering, selectable text layer,
// 6 annotation tools (highlight, underline, strikethrough, sticky note, area box, freehand ink),
// undo/redo, outline/bookmarks/annotations drawer, full-text search, reading progress persistence,
// and native PDF /Annots write-back + Markdown/JSON export.
import {
  getDocument,
  GlobalWorkerOptions,
  PasswordResponses,
  setLayerDimensions,
  TextLayer,
  VerbosityLevel,
  type OutlineNode,
  type PDFDocumentProxy,
  type PDFMetadataInfo,
  type RenderTask
} from '../vendor/pdfjs/pdf.mjs'
import {
  ANNOTATION_COLORS,
  annotationKindLabel,
  colorLabelFor,
  cleanJson,
  computeProgressPercent,
  docStorageKey,
  exportAnnotationsToMarkdown,
  parseDocAnnotations,
  type AnnotationColor,
  type AreaAnnotation,
  type DocAnnotationsData,
  type DocSummary,
  type InkAnnotation,
  type MdHeadingItem,
  type MdLinkRef,
  type NormalizedPoint,
  type NormalizedRect,
  type PdfAnnotation,
  type PdfBookmark,
  type PinNoteAnnotation,
  type ReaderTool,
  type ReadingTheme,
  type TextMarkupAnnotation,
  type WorkspaceMdFile,
  type ZoomMode
} from '../src/types'
import { diffDoc, equalRecords, mergeDocChanges } from '../src/changes'
import { formatAnnotationExcerptForMd } from '../src/md-utils'
import {
  clamp,
  computeWheelZoomScale,
  mergeClientRectsByLine,
  transformRect,
  unrotatedToVisualPoint,
  visualToUnrotatedPoint
} from './coords'
import {
  applyMarkdownFormatToTextarea,
  renderMarkdownToFragment,
  type MdFormatAction
} from './markdown'
import { bakeAnnotationsIntoPdf, stripOrcaAnnotationsForDisplay } from './pdf-bake'
import {
  TextEncodedCMapReaderFactory,
  TextEncodedStandardFontDataFactory
} from './pdf-assets'
import {
  buildPageTextIndex,
  searchPageTextIndex,
  type PageTextIndex,
  type SearchMatch
} from './search'
import {
  connectPdfBytesDocument,
  persistDocAnnotations,
  persistReadingProgress,
  registerBakedPdfHash,
  resolveOpenedPdf,
  sha256HexFromBytes,
  type BytesEditorController
} from './sync'
import { JumpHistory, activeChapter, visibleChapters, type OutlineEntry } from './navigation'
import { createThumbnails } from './thumbnails'
import { parseImportedAnnotationsJson } from './validate'

GlobalWorkerOptions.workerSrc = new URL('../vendor/pdfjs/pdf.worker.mjs', import.meta.url).href
const CMAP_URL = new URL('../vendor/pdfjs/cmaps/', import.meta.url).href
const STANDARD_FONT_URL = new URL('../vendor/pdfjs/standard_fonts/', import.meta.url).href

interface PageSlotState {
  pageNumber: number
  baseWidth: number
  baseHeight: number
  slotEl: HTMLDivElement
  linkLayerEl: HTMLDivElement
  annotLayerEl: HTMLDivElement
  searchLayerEl: HTMLDivElement
  canvasEl: HTMLCanvasElement | null
  textLayerEl: HTMLDivElement | null
  renderTask: RenderTask | null
  textLayerInstance: TextLayer | null
  renderedKey: string | null
}

type DrawerTab = 'outline' | 'thumbnails' | 'annotations' | 'bookmarks' | 'results'

interface PendingSelectionDraft {
  page: number
  rects: NormalizedRect[]
  quote: string
}

const $ = <T extends HTMLElement>(id: string): T => {
  const el = document.getElementById(id)
  if (!el) {
    throw new Error(t('缺少界面元素 #{0}。', id))
  }
  return el as T
}

const shellEl = $<HTMLDivElement>('reader-shell')
const topProgressFillEl = $<HTMLDivElement>('top-progress-fill')
const btnToggleDrawer = $<HTMLButtonElement>('btn-toggle-drawer')
const btnBack = $<HTMLButtonElement>('btn-back')
const btnForward = $<HTMLButtonElement>('btn-forward')
const btnFullscreen = $<HTMLButtonElement>('btn-fullscreen')
const readingControls = $('reading-controls')
const readingPage = $('reading-page')
const inputOutline = $<HTMLInputElement>('input-outline')
const btnFold = $<HTMLButtonElement>('btn-outline-fold')
const btnShowResults = $<HTMLButtonElement>('btn-show-results')
const btnPrevPage = $<HTMLButtonElement>('btn-prev-page')
const btnNextPage = $<HTMLButtonElement>('btn-next-page')
const inputPage = $<HTMLInputElement>('input-page')
const labelTotalPages = $<HTMLSpanElement>('label-total-pages')
const btnBookmark = $<HTMLButtonElement>('btn-bookmark')
const badgeProgress = $<HTMLSpanElement>('badge-progress')

const selectLanguage = $<HTMLSelectElement>('select-language')
const applyLanguage = bindEditorLanguage(shellEl)
let preference: LanguageSetting = 'auto'
const selectInkWidth = $<HTMLSelectElement>('select-ink-width')
const toolbarColorsEl = $<HTMLDivElement>('toolbar-colors')
const btnUndo = $<HTMLButtonElement>('btn-undo')
const btnRedo = $<HTMLButtonElement>('btn-redo')

const btnToggleSearch = $<HTMLButtonElement>('btn-toggle-search')
const btnZoomOut = $<HTMLButtonElement>('btn-zoom-out')
const btnZoomIn = $<HTMLButtonElement>('btn-zoom-in')
const selectZoom = $<HTMLSelectElement>('select-zoom')
const btnRotate = $<HTMLButtonElement>('btn-rotate')
const btnTheme = $<HTMLButtonElement>('btn-theme')
const saveStatusPill = $<HTMLButtonElement>('save-status-pill')

const btnExportMenu = $<HTMLButtonElement>('btn-export-menu')
const exportMenuEl = $<HTMLDivElement>('export-menu')
const actionBakePdf = $<HTMLButtonElement>('action-bake-pdf')
const actionExportPdf = $<HTMLButtonElement>('action-export-pdf')
const actionExportMd = $<HTMLButtonElement>('action-export-md')
const actionExportJson = $<HTMLButtonElement>('action-export-json')
const actionImportJson = $<HTMLButtonElement>('action-import-json')
const inputImportJson = $<HTMLInputElement>('input-import-json')

const searchBarEl = $<HTMLDivElement>('search-bar')
const inputSearch = $<HTMLInputElement>('input-search')
const btnSearchPrev = $<HTMLButtonElement>('btn-search-prev')
const btnSearchNext = $<HTMLButtonElement>('btn-search-next')
const searchStatusEl = $<HTMLSpanElement>('search-status')
const btnSearchClose = $<HTMLButtonElement>('btn-search-close')

const sideDrawerEl = $<HTMLElement>('side-drawer')
const tabBtnAnnots = $<HTMLButtonElement>('tab-btn-annots')
const tabBtnBookmarks = $<HTMLButtonElement>('tab-btn-bookmarks')
const drawerFilterRow = $<HTMLDivElement>('drawer-filter-row')
const inputAnnotFilter = $<HTMLInputElement>('input-annot-filter')
const drawerBookmarkRow = $<HTMLDivElement>('drawer-bookmark-row')
const inputBookmarkLabel = $<HTMLInputElement>('input-bookmark-label')
const btnAddBookmarkDrawer = $<HTMLButtonElement>('btn-add-bookmark-drawer')
const drawerContentEl = $<HTMLDivElement>('drawer-content')

const viewportScrollEl = $<HTMLElement>('viewport-scroll')
const pagesStageEl = $<HTMLDivElement>('pages-stage')
const centerStateEl = $<HTMLDivElement>('center-state')
const centerStateTextEl = $<HTMLDivElement>('center-state-text')
const passwordFormEl = $<HTMLFormElement>('password-form')
const inputPdfPassword = $<HTMLInputElement>('input-pdf-password')

const selectionPopoverEl = $<HTMLDivElement>('selection-popover')
const popoverColorsEl = $<HTMLDivElement>('popover-colors')
const popUnderlineBtn = $<HTMLButtonElement>('pop-underline')
const popStrikeBtn = $<HTMLButtonElement>('pop-strike')
const popNoteBtn = $<HTMLButtonElement>('pop-note')
const popLinkMdBtn = $<HTMLButtonElement>('pop-link-md')
const popCopyBtn = $<HTMLButtonElement>('pop-copy')

const noteModalBackdrop = $<HTMLDivElement>('note-modal-backdrop')
const noteModalHeading = $<HTMLSpanElement>('note-modal-heading')
const modalColorsEl = $<HTMLDivElement>('modal-colors')
const noteModalQuote = $<HTMLDivElement>('note-modal-quote')
const btnMdEdit = $<HTMLButtonElement>('btn-md-edit')
const btnMdPreview = $<HTMLButtonElement>('btn-md-preview')
const noteModalTextarea = $<HTMLTextAreaElement>('note-modal-textarea')
const noteModalPreview = $<HTMLDivElement>('note-modal-preview')
const btnCopyMdExcerpt = $<HTMLButtonElement>('btn-copy-md-excerpt')
const btnToggleMdPicker = $<HTMLButtonElement>('btn-toggle-md-picker')
const mdLinkedChipRow = $<HTMLDivElement>('md-linked-chip-row')
const mdLinkedChipText = $<HTMLSpanElement>('md-linked-chip-text')
const btnOpenLinkedMd = $<HTMLButtonElement>('btn-open-linked-md')
const btnClearLinkedMd = $<HTMLButtonElement>('btn-clear-linked-md')
const mdPickerPanel = $<HTMLDivElement>('md-picker-panel')
const inputMdPath = $<HTMLInputElement>('input-md-path')
const btnRefreshMdList = $<HTMLButtonElement>('btn-refresh-md-list')
const mdFileListEl = $<HTMLDivElement>('md-file-list')
const selectMdHeading = $<HTMLSelectElement>('select-md-heading')
const chkAppendMd = $<HTMLInputElement>('chk-append-md')
const chkOpenMdAfter = $<HTMLInputElement>('chk-open-md-after')
const btnModalDelete = $<HTMLButtonElement>('btn-modal-delete')
const btnModalCancel = $<HTMLButtonElement>('btn-modal-cancel')
const btnModalSave = $<HTMLButtonElement>('btn-modal-save')

const toastBannerEl = $<HTMLDivElement>('toast-banner')
const toastTextEl = $<HTMLSpanElement>('toast-text')
const toastActionBtn = $<HTMLButtonElement>('toast-action')
const toastCloseBtn = $<HTMLButtonElement>('toast-close')

const COLOR_KEYS: AnnotationColor[] = ['yellow', 'green', 'blue', 'pink', 'purple']

let docController: BytesEditorController | null = null
let pdfDoc: PDFDocumentProxy | null = null
let masterPdfBytes: Uint8Array = new Uint8Array(0)
let currentSha256 = ''
let docSummary: DocSummary | null = null

let annotations: PdfAnnotation[] = []
let bookmarks: PdfBookmark[] = []
type Snapshot = Pick<DocAnnotationsData, 'annotations' | 'bookmarks'>
const undoStack: Snapshot[] = []
const redoStack: Snapshot[] = []
let savedData: DocAnnotationsData | null = null
let saving: Promise<boolean> | null = null
let refreshRequested = false

let pageSlots: PageSlotState[] = []
let pageObserver: IntersectionObserver | null = null
const visiblePages = new Set<number>()

let activeTool: ReaderTool = 'select'
let activeColor: AnnotationColor = 'yellow'
let activeInkWidth = 2.5
let zoomMode: ZoomMode = 'fit-width'
let zoomScale = 1
let activeScale = 1
let extraRotation: 0 | 90 | 180 | 270 = 0
let readingThemeSetting: ReadingTheme = 'original'
let autoRestoreEnabled = true
let hasPendingPdfDiskSave = false
let isExternalReloadPending = false

let currentPage = 1
let currentScrollRatio = 0
let drawerOpen = false
let activeDrawerTab: DrawerTab = 'outline'
let jumpHistory = new JumpHistory()
let thumbnails: ReturnType<typeof createThumbnails> | null = null
let outlineItems: OutlineEntry[] = []
const collapsedChapters = new Set<number>()
let lastChapter = -1
let immersive = false
let beforeSearch: { open: boolean; tab: DrawerTab } | null = null

let pendingSelection: PendingSelectionDraft | null = null
let editingAnnotationId: string | null = null
let editingModalColor: AnnotationColor = 'yellow'
let editingOriginalComment = ''
let editingOriginalColor: AnnotationColor = 'yellow'
let editingOriginalLinkedMdKey = ''
let editingModalLinkedMd: MdLinkRef | null = null
let isNewlyCreatedModalAnnotation = false
let modalMode: 'edit' | 'preview' = 'edit'
let mdWorkspaceId: string | null = null
let cachedMdFiles: WorkspaceMdFile[] = []
let mdFilesLoaded = false
let mdHeadingsSeq = 0
let mdHeadingsTimer: ReturnType<typeof setTimeout> | null = null

const searchMatches: SearchMatch[] = []
const hitsByPage = new Map<number, SearchMatch[]>()
let searchInProgress = false
let resultStart = 0
const RESULTS_PER_PAGE = 80
let failedSearchPages = 0
let activeSearchIndex = -1
let searchSequence = 0
const pageTextIndexCache = new Map<number, PageTextIndex>()

let suppressScrollTrackingUntil = 0
let progressSaveTimer: ReturnType<typeof setTimeout> | null = null
let zoomRenderTimer: ReturnType<typeof setTimeout> | null = null
let lastInteractionAt = Date.now()
let accumulatedActiveSeconds = 0
let toastTimer: ReturnType<typeof setTimeout> | null = null

function makeId(prefix: string): string {
  const rand = Math.random().toString(36).slice(2, 9)
  return `${prefix}_${Date.now().toString(36)}_${rand}`
}

function copyTextWithGesture(text: string): boolean {
  const ta = document.createElement('textarea')
  ta.value = text
  ta.setAttribute('readonly', 'true')
  ta.style.position = 'fixed'
  ta.style.left = '-9999px'
  document.body.appendChild(ta)
  ta.select()
  let copied = false
  try {
    copied = document.execCommand('copy')
  } catch {
    copied = false
  }
  ta.remove()
  return copied
}

function openExternalUrl(url: string): void {
  if (orca.shell && typeof orca.shell.openExternal === 'function') {
    void orca.shell.openExternal(url)
  } else {
    showToast(t('外部链接：{0}', url))
  }
}

async function openWorkspaceMdFile(link: MdLinkRef): Promise<void> {
  if (!orca.plugin || typeof orca.plugin.request !== 'function') {
    showToast(t('当前环境无法打开工作区 Markdown 文件。'))
    return
  }
  try {
    const res = await orca.plugin.request(
      'pdf.openMdFile',
      cleanJson({
        ...(link.workspaceId ? { workspaceId: link.workspaceId } : {}),
        relativePath: link.relativePath
      })
    )
    if (!res.opened && res.reason) {
      showToast(res.reason)
    }
  } catch (err) {
    showToast(t('打开 MD 失败：{0}', err instanceof Error ? err.message : String(err)))
  }
}

function showToast(
  message: string,
  options?: { actionLabel?: string; onAction?: () => void; durationMs?: number }
): void {
  if (toastTimer) {
    clearTimeout(toastTimer)
    toastTimer = null
  }
  toastTextEl.textContent = message
  if (options?.actionLabel && options.onAction) {
    toastActionBtn.textContent = options.actionLabel
    toastActionBtn.hidden = false
    toastActionBtn.onclick = () => {
      toastBannerEl.hidden = true
      options.onAction?.()
    }
  } else {
    toastActionBtn.hidden = true
    toastActionBtn.onclick = null
  }
  toastBannerEl.hidden = false
  toastTimer = setTimeout(() => {
    toastBannerEl.hidden = true
  }, options?.durationMs ?? 5200)
}

toastCloseBtn.addEventListener('click', () => {
  toastBannerEl.hidden = true
})

function resolveEffectiveReadingTheme(): 'original' | 'sepia' | 'dark' {
  if (readingThemeSetting === 'sepia') {
    return 'sepia'
  }
  if (readingThemeSetting === 'dark') {
    return 'dark'
  }
  if (readingThemeSetting === 'auto') {
    return document.documentElement.classList.contains('dark') ? 'dark' : 'original'
  }
  return 'original'
}

function applyReadingThemeUI(): void {
  const effective = resolveEffectiveReadingTheme()
  pagesStageEl.dataset.readingTheme = effective
  const labels: Record<ReadingTheme, string> = {
    auto: t('自动'),
    original: t('原色'),
    sepia: t('羊皮纸'),
    dark: t('深色')
  }
  btnTheme.textContent = labels[readingThemeSetting] ?? t('原色')
}

function renderColorSwatches(
  container: HTMLElement,
  selected: AnnotationColor,
  onPick: (color: AnnotationColor) => void
): void {
  container.replaceChildren()
  for (const color of COLOR_KEYS) {
    const def = ANNOTATION_COLORS[color]
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = `color-dot${color === selected ? ' selected' : ''}`
    btn.style.background = def.hex
    btn.dataset.color = color
    btn.title = colorLabelFor(color, language)
    btn.setAttribute('aria-label', btn.title)
    btn.addEventListener('mousedown', (e) => {
      e.preventDefault()
    })
    btn.addEventListener('click', (e) => {
      e.stopPropagation()
      onPick(color)
    })
    container.appendChild(btn)
  }
}

function setSaveIndicator(state: 'saved' | 'saving' | 'error', detail?: string): void {
  saveStatusPill.classList.remove('saved', 'saving', 'error')
  saveStatusPill.classList.add(state)
  if (state === 'saving') {
    saveStatusPill.textContent = t('⟳ 保存中…')
  } else if (state === 'error') {
    saveStatusPill.textContent = detail || t('⚠ 保存失败（点击重试）')
  } else {
    saveStatusPill.textContent =
      annotations.length > 0 ? t('✓ 已保存 ({0})', annotations.length) : t('✓ 已自动保存')
  }
}

function refreshToolbarColorSwatches(): void {
  renderColorSwatches(toolbarColorsEl, activeColor, (picked) => {
    activeColor = picked
    refreshToolbarColorSwatches()
    // If text is currently selected on the PDF page, clicking a top-toolbar color immediately highlights it!
    if (pendingSelection) {
      createTextMarkupFromDraft(pendingSelection, 'highlight', picked, false)
    }
  })
}

function setActiveTool(tool: ReaderTool): void {
  activeTool = tool
  shellEl.dataset.tool = tool
  selectInkWidth.hidden = tool !== 'ink'
  for (const btn of document.querySelectorAll<HTMLButtonElement>('button[data-tool]')) {
    btn.classList.toggle('active', btn.dataset.tool === tool)
  }
  hideSelectionPopover()
}

selectInkWidth.addEventListener('change', () => {
  const parsed = Number(selectInkWidth.value)
  if (Number.isFinite(parsed) && parsed > 0) {
    activeInkWidth = clamp(parsed, 1, 8)
  }
})

function snapshot(): Snapshot {
  return cleanJson({ annotations, bookmarks })
}

function redrawRecords(): void {
  for (const slot of pageSlots) renderAnnotationsOnSlot(slot)
  updateProgressUI()
  updateUndoRedoButtons()
  if (drawerOpen && (activeDrawerTab === 'annotations' || activeDrawerTab === 'bookmarks')) {
    renderDrawerContent()
  }
}

function applyRemote(data: DocAnnotationsData): void {
  savedData = data
  const local = cleanJson(data)
  annotations = local.annotations
  bookmarks = local.bookmarks
  // Old snapshots don't include the other tab's changes. Never undo those.
  undoStack.length = redoStack.length = 0
  redrawRecords()
}

async function refreshRecords(): Promise<void> {
  const base = savedData
  if (!base || !refreshRequested || saving || editingAnnotationId || !orca.storage) return
  refreshRequested = false
  const raw = await orca.storage.get(docStorageKey(base.docId)).catch(() => null)
  if (!raw || base !== savedData) return
  if (saving || editingAnnotationId) {
    refreshRequested = true
    return
  }
  const next = parseDocAnnotations(base.docId, raw)
  if ((next.revision ?? 0) <= (base.revision ?? 0)) return
  if (equalRecords(base.annotations, next.annotations) && equalRecords(base.bookmarks, next.bookmarks)) {
    savedData = next
    return
  }
  if (!equalRecords(base.annotations, annotations) || !equalRecords(base.bookmarks, bookmarks)) return
  applyRemote(next)
  setSaveIndicator('saved')
}

async function flushRecords(): Promise<boolean> {
  setSaveIndicator('saving')
  let hadConflict = false
  try {
    while (savedData) {
      const base: DocAnnotationsData = savedData
      const sent = { docId: base.docId, ...snapshot() }
      const res = await persistDocAnnotations(base.docId, sent.annotations, sent.bookmarks, base)
      if (base !== savedData) return false
      if (res.summary) docSummary = res.summary
      const pending = diffDoc(sent, { docId: base.docId, annotations, bookmarks })
      const changed = pending.annotations.length || pending.bookmarks.length
      // Map insertion order may change when undoing a deletion. Only real
      // content changes should invalidate this tab's undo/redo history.
      const remote = diffDoc(sent, res.data)
      if (remote.annotations.length || remote.bookmarks.length) {
        const rebased = mergeDocChanges(res.data, pending)
        applyRemote(rebased.data)
        if (res.conflicts || rebased.conflicts) {
          hadConflict = true
        }
      }
      savedData = res.data
      if (!changed) break
    }
    setSaveIndicator('saved')
    if (hadConflict) {
      showToast(t('检测到同时编辑，已保存冲突内容。请在侧栏核对后再写回 PDF。'), { durationMs: 7000 })
    }
    return !hadConflict
  } catch (err) {
    setSaveIndicator('error')
    showToast(t('保存失败：{0}', err instanceof Error ? err.message : String(err)))
    return false
  }
}

function saveRecords(): Promise<boolean> {
  if (!savedData) return Promise.resolve(false)
  if (!saving) {
    saving = flushRecords().finally(() => {
      saving = null
      void refreshRecords()
    })
  }
  return saving
}

function updateUndoRedoButtons(): void {
  btnUndo.disabled = undoStack.length === 0
  btnRedo.disabled = redoStack.length === 0
}

function pushUndoSnapshot(): void {
  undoStack.push(snapshot())
  if (undoStack.length > 40) {
    undoStack.shift()
  }
  redoStack.length = 0
  updateUndoRedoButtons()
}

async function commitAnnotationsChange(affectedPages?: Iterable<number>): Promise<boolean> {
  tabBtnAnnots.textContent = t('批注 ({0})', annotations.length)
  if (affectedPages) {
    for (const p of affectedPages) {
      const slot = pageSlots[p - 1]
      if (slot) {
        renderAnnotationsOnSlot(slot)
      }
    }
  } else {
    for (const slot of pageSlots) {
      renderAnnotationsOnSlot(slot)
    }
  }
  if (drawerOpen && activeDrawerTab === 'annotations') {
    renderDrawerContent()
  }
  if (!docSummary) {
    return false
  }
  docSummary.annotationCount = annotations.length
  return saveRecords()
}

async function performUndo(): Promise<void> {
  const prev = undoStack.pop()
  if (!prev) {
    return
  }
  redoStack.push(snapshot())
  annotations = prev.annotations
  bookmarks = prev.bookmarks
  updateProgressUI()
  if (drawerOpen && activeDrawerTab === 'bookmarks') renderDrawerContent()
  updateUndoRedoButtons()
  if (await commitAnnotationsChange()) showToast(t('已撤销上一步操作'))
}

async function performRedo(): Promise<void> {
  const next = redoStack.pop()
  if (!next) {
    return
  }
  undoStack.push(snapshot())
  annotations = next.annotations
  bookmarks = next.bookmarks
  updateProgressUI()
  if (drawerOpen && activeDrawerTab === 'bookmarks') renderDrawerContent()
  updateUndoRedoButtons()
  if (await commitAnnotationsChange()) showToast(t('已重做上一步操作'))
}

function updateProgressUI(): void {
  const total = pdfDoc?.numPages ?? 1
  readingPage.textContent = currentPage + ' / ' + total
  thumbnails?.select(currentPage)
  if (!immersive && drawerOpen && activeDrawerTab === 'outline') followChapter()
  inputPage.value = String(currentPage)
  inputPage.max = String(total)
  labelTotalPages.textContent = `/ ${total}`
  btnPrevPage.disabled = currentPage <= 1
  btnNextPage.disabled = currentPage >= total

  const pct = computeProgressPercent({
    currentPage,
    totalPages: total,
    completed: Boolean(docSummary?.completed && currentPage >= total)
  })
  badgeProgress.textContent = `${pct}%`
  topProgressFillEl.style.width = `${pct}%`

  const isBookmarked = bookmarks.some((b) => b.page === currentPage)
  btnBookmark.textContent = isBookmarked ? t('★ 已签') : t('☆ 书签')
  btnBookmark.classList.toggle('active', isBookmarked)
  tabBtnBookmarks.textContent = t('书签 ({0})', bookmarks.length)
  tabBtnAnnots.textContent = t('批注 ({0})', annotations.length)
}

function computeTargetScale(baseWidth: number, baseHeight: number): number {
  const availW = Math.max(64, viewportScrollEl.clientWidth - 44)
  const availH = Math.max(64, viewportScrollEl.clientHeight - 44)
  if (zoomMode === 'fit-width') {
    return clamp(availW / Math.max(1, baseWidth), 0.05, 3.5)
  }
  if (zoomMode === 'fit-page') {
    return clamp(
      Math.min(availW / Math.max(1, baseWidth), availH / Math.max(1, baseHeight)),
      0.05,
      3.5
    )
  }
  return clamp(zoomScale, 0.25, 4)
}

function syncZoomSelectUI(): void {
  if (zoomMode === 'fit-width') {
    selectZoom.value = 'fit-width'
    return
  }
  if (zoomMode === 'fit-page') {
    selectZoom.value = 'fit-page'
    return
  }
  const rounded = String(Number(zoomScale.toFixed(2)))
  const existingOpt = Array.from(selectZoom.options).find((o) => o.value === rounded)
  if (existingOpt) {
    selectZoom.value = rounded
  } else {
    let customOpt = selectZoom.querySelector<HTMLOptionElement>('option[data-custom="1"]')
    if (!customOpt) {
      customOpt = document.createElement('option')
      customOpt.dataset.custom = '1'
      selectZoom.appendChild(customOpt)
    }
    customOpt.value = rounded
    customOpt.textContent = `${Math.round(zoomScale * 100)}%`
    selectZoom.value = rounded
  }
}

function renderAnnotationsOnSlot(slot: PageSlotState): void {
  slot.annotLayerEl.replaceChildren()
  const pageAnnots = annotations.filter((a) => a.page === slot.pageNumber)
  if (pageAnnots.length === 0) {
    return
  }

  let inkSvg: SVGSVGElement | null = null

  for (const ann of pageAnnots) {
    const colorDef = ANNOTATION_COLORS[ann.color] ?? ANNOTATION_COLORS.yellow

    if (
      ann.kind === 'highlight' ||
      ann.kind === 'underline' ||
      ann.kind === 'strikethrough'
    ) {
      const group = document.createElement('div')
      group.className = 'annot-markup-group'
      group.dataset.annotId = ann.id

      ann.rects.forEach((rawRect, idx) => {
        const vr = transformRect(rawRect, unrotatedToVisualPoint, extraRotation)
        const box = document.createElement('div')
        box.className =
          ann.kind === 'underline'
            ? 'annot-rect underline-style'
            : ann.kind === 'strikethrough'
              ? 'annot-rect strike-style'
              : 'annot-rect'
        box.dataset.annotId = ann.id
        box.style.left = `${vr.x * 100}%`
        box.style.top = `${vr.y * 100}%`
        box.style.width = `${vr.w * 100}%`
        box.style.height = `${vr.h * 100}%`

        if (ann.kind === 'highlight') {
          box.style.background = colorDef.fillRgba
        } else if (ann.kind === 'underline') {
          box.style.borderBottomColor = colorDef.borderRgba
        } else {
          box.style.setProperty('--strike-color', colorDef.borderRgba)
        }

        const linkSuffix = ann.linkedMd?.relativePath
          ? '\n' + t('🔗 关联 MD：{0}', ann.linkedMd.relativePath) +
            (ann.linkedMd.heading ? ' (§ ' + ann.linkedMd.heading + ')' : '')
          : ''
        const kind = annotationKindLabel(ann.kind, language)
        if (ann.comment.trim()) {
          box.title = t('{0}：{1}', kind, ann.comment.trim()) + linkSuffix
          if (idx === ann.rects.length - 1) {
            const dot = document.createElement('span')
            dot.className = 'annot-has-comment-dot'
            box.appendChild(dot)
          }
        } else {
          box.title = t('{0}（点击添加 Markdown 备注或关联 MD）', kind) + linkSuffix
        }
        if (ann.linkedMd?.relativePath && idx === ann.rects.length - 1) {
          const linkDot = document.createElement('span')
          linkDot.className = 'annot-has-link-dot'
          box.appendChild(linkDot)
        }

        box.addEventListener('click', (e) => {
          e.stopPropagation()
          openAnnotationModal(ann.id, false)
        })
        group.appendChild(box)
      })
      slot.annotLayerEl.appendChild(group)
    } else if (ann.kind === 'note') {
      const vp = unrotatedToVisualPoint(ann.point, extraRotation)
      const pin = document.createElement('button')
      pin.type = 'button'
      pin.className = 'annot-pin'
      pin.dataset.annotId = ann.id
      pin.style.left = `${vp.x * 100}%`
      pin.style.top = `${vp.y * 100}%`
      pin.style.background = colorDef.hex
      pin.textContent = ann.linkedMd?.relativePath ? '🔗' : '✦'
      const linkSuffix = ann.linkedMd?.relativePath ? `\n🔗 ${ann.linkedMd.relativePath}` : ''
      pin.title = ann.comment.trim()
        ? t('便签：{0}', ann.comment.trim()) + linkSuffix
        : t('点击编辑便签') + linkSuffix
      pin.addEventListener('click', (e) => {
        e.stopPropagation()
        openAnnotationModal(ann.id, false)
      })
      slot.annotLayerEl.appendChild(pin)
    } else if (ann.kind === 'area') {
      const vr = transformRect(ann.rect, unrotatedToVisualPoint, extraRotation)
      const box = document.createElement('div')
      box.className = 'annot-area-box'
      box.dataset.annotId = ann.id
      box.style.left = `${vr.x * 100}%`
      box.style.top = `${vr.y * 100}%`
      box.style.width = `${vr.w * 100}%`
      box.style.height = `${vr.h * 100}%`
      box.style.borderColor = colorDef.borderRgba
      box.style.background = colorDef.fillRgba.replace(/0\.\d+\)$/, '0.16)')
      const linkSuffix = ann.linkedMd?.relativePath ? `\n🔗 ${ann.linkedMd.relativePath}` : ''
      box.title = ann.comment.trim()
        ? t('区域批注：{0}', ann.comment.trim()) + linkSuffix
        : t('区域框选（点击添加说明）') + linkSuffix
      if (ann.comment.trim()) {
        const dot = document.createElement('span')
        dot.className = 'annot-has-comment-dot'
        box.appendChild(dot)
      }
      if (ann.linkedMd?.relativePath) {
        const linkDot = document.createElement('span')
        linkDot.className = 'annot-has-link-dot'
        box.appendChild(linkDot)
      }
      box.addEventListener('click', (e) => {
        e.stopPropagation()
        openAnnotationModal(ann.id, false)
      })
      slot.annotLayerEl.appendChild(box)
    } else if (ann.kind === 'ink' && ann.points.length >= 2) {
      if (!inkSvg) {
        inkSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
        inkSvg.setAttribute('class', 'ink-svg')
        inkSvg.setAttribute('viewBox', '0 0 1000 1000')
        inkSvg.setAttribute('preserveAspectRatio', 'none')
        slot.annotLayerEl.appendChild(inkSvg)
      }
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path')
      const d = ann.points
        .map((pt, idx) => {
          const vp = unrotatedToVisualPoint(pt, extraRotation)
          return `${idx === 0 ? 'M' : 'L'}${(vp.x * 1000).toFixed(1)} ${(vp.y * 1000).toFixed(1)}`
        })
        .join(' ')
      path.setAttribute('d', d)
      path.setAttribute('class', 'ink-path')
      path.dataset.annotId = ann.id
      path.setAttribute('stroke', colorDef.borderRgba)
      path.setAttribute('stroke-width', String(Math.max(1.5, ann.strokeWidth * activeScale)))
      path.addEventListener('click', (e) => {
        e.stopPropagation()
        openAnnotationModal(ann.id, false)
      })
      inkSvg.appendChild(path)
    }
  }
}

function renderSearchHitsOnSlot(slot: PageSlotState): void {
  slot.searchLayerEl.replaceChildren()
  if (!slot.canvasEl) return
  const hits = hitsByPage.get(slot.pageNumber)
  if (!hits) return
  hits.forEach(match => {
    const isCurrent = match === searchMatches[activeSearchIndex]
    for (const r of match.rects) {
      const vr = transformRect(r, unrotatedToVisualPoint, extraRotation)
      const hit = document.createElement('div')
      hit.className = `search-hit-box${isCurrent ? ' current' : ''}`
      hit.style.left = `${vr.x * 100}%`
      hit.style.top = `${vr.y * 100}%`
      hit.style.width = `${vr.w * 100}%`
      hit.style.height = `${vr.h * 100}%`
      slot.searchLayerEl.appendChild(hit)
    }
  })
}

function releaseSlotCanvas(slot: PageSlotState): void {
  if (slot.renderTask) {
    slot.renderTask.cancel()
    slot.renderTask = null
  }
  if (slot.textLayerInstance) {
    slot.textLayerInstance.cancel()
    slot.textLayerInstance = null
  }
  if (slot.canvasEl) {
    slot.canvasEl.width = 0
    slot.canvasEl.height = 0
    slot.canvasEl.remove()
    slot.canvasEl = null
  }
  if (slot.textLayerEl) {
    slot.textLayerEl.remove()
    slot.textLayerEl = null
  }
  slot.linkLayerEl.replaceChildren()
  slot.searchLayerEl.replaceChildren()
  slot.renderedKey = null
}

function evictDistantPageCanvases(): void {
  const rendered = pageSlots.filter((s) => s.canvasEl !== null)
  if (rendered.length <= 16) {
    return
  }
  for (const slot of rendered) {
    if (!visiblePages.has(slot.pageNumber) && Math.abs(slot.pageNumber - currentPage) > 8) {
      releaseSlotCanvas(slot)
    }
  }
}

async function resolvePdfDestinationPage(
  doc: PDFDocumentProxy,
  dest: string | unknown[] | null | undefined
): Promise<number | null> {
  if (!dest) {
    return null
  }
  try {
    const explicit = typeof dest === 'string' ? await doc.getDestination(dest) : dest
    if (!Array.isArray(explicit) || explicit.length === 0) {
      return null
    }
    const ref = explicit[0]
    if (typeof ref === 'number') {
      return ref + 1
    }
    const pageIdx = await doc.getPageIndex(ref)
    return pageIdx + 1
  } catch {
    return null
  }
}

async function renderLinksOnSlot(
  doc: PDFDocumentProxy,
  page: import('../vendor/pdfjs/pdf.mjs').PDFPageProxy,
  viewport: import('../vendor/pdfjs/pdf.mjs').PageViewport,
  slot: PageSlotState
): Promise<void> {
  slot.linkLayerEl.replaceChildren()
  try {
    const rawAnnots = await page.getAnnotations({ intent: 'display' })
    if (pdfDoc !== doc || !Array.isArray(rawAnnots) || rawAnnots.length === 0) {
      return
    }
    const vpW = Math.max(1, viewport.width)
    const vpH = Math.max(1, viewport.height)
    for (const item of rawAnnots) {
      if (item.subtype !== 'Link' || !Array.isArray(item.rect) || item.rect.length < 4) {
        continue
      }
      const externalUrl = item.url || item.unsafeUrl
      const hasSafeExternal =
        typeof externalUrl === 'string' && /^(https?:|mailto:)/i.test(externalUrl)
      if (!item.dest && !hasSafeExternal) {
        continue
      }
      const [x1, y1, x2, y2] = item.rect
      const [vx1, vy1] = viewport.convertToViewportPoint(x1, y1)
      const [vx2, vy2] = viewport.convertToViewportPoint(x2, y2)
      const left = clamp(Math.min(vx1, vx2) / vpW, 0, 1)
      const top = clamp(Math.min(vy1, vy2) / vpH, 0, 1)
      const width = clamp(Math.abs(vx2 - vx1) / vpW, 0.005, 1 - left)
      const height = clamp(Math.abs(vy2 - vy1) / vpH, 0.005, 1 - top)

      const linkEl = document.createElement('a')
      linkEl.className = 'pdf-link-hotspot'
      linkEl.style.left = `${left * 100}%`
      linkEl.style.top = `${top * 100}%`
      linkEl.style.width = `${width * 100}%`
      linkEl.style.height = `${height * 100}%`

      if (hasSafeExternal && externalUrl) {
        linkEl.href = externalUrl
        linkEl.title = t('打开链接：{0}', externalUrl)
        linkEl.addEventListener('click', (e) => {
          e.preventDefault()
          e.stopPropagation()
          if (orca.shell && typeof orca.shell.openExternal === 'function') {
            void orca.shell.openExternal(externalUrl)
          } else {
            showToast(t('外部链接：{0}', externalUrl))
          }
        })
      } else if (item.dest) {
        linkEl.href = '#'
        linkEl.title = t('跳转到文档内目标位置')
        const dest = item.dest
        linkEl.addEventListener('click', (e) => {
          e.preventDefault()
          e.stopPropagation()
          void resolvePdfDestinationPage(doc, dest).then((targetPage) => {
            if (targetPage !== null) {
              navigateTo(targetPage, 0, true)
            }
          })
        })
      }
      slot.linkLayerEl.appendChild(linkEl)
    }
  } catch {
    // Link layer errors should never break page viewing.
  }
}

async function renderPageSlot(slot: PageSlotState): Promise<void> {
  if (!pdfDoc) {
    return
  }
  const targetKey = `${activeScale.toFixed(4)}:${extraRotation}`
  if (slot.renderedKey === targetKey && slot.canvasEl) {
    return
  }

  if (slot.renderTask) {
    slot.renderTask.cancel()
    slot.renderTask = null
  }
  if (slot.textLayerInstance) {
    slot.textLayerInstance.cancel()
    slot.textLayerInstance = null
  }

  const docAtStart = pdfDoc
  const page = await docAtStart.getPage(slot.pageNumber)
  if (pdfDoc !== docAtStart) {
    return
  }

  const totalRotation = ((page.rotate || 0) + extraRotation) % 360
  const unscaled = page.getViewport({ scale: 1, rotation: totalRotation })
  slot.baseWidth = unscaled.width
  slot.baseHeight = unscaled.height

  const viewport = page.getViewport({ scale: activeScale, rotation: totalRotation })
  const cssWidth = Math.round(viewport.width)
  const cssHeight = Math.round(viewport.height)

  slot.slotEl.style.width = `${cssWidth}px`
  slot.slotEl.style.height = `${cssHeight}px`
  slot.slotEl.style.setProperty('--scale-factor', String(viewport.scale))

  const dpr = Math.min(window.devicePixelRatio || 1, 2.5)
  const canvas = document.createElement('canvas')
  canvas.className = 'pdf-canvas'
  canvas.width = Math.floor(viewport.width * dpr)
  canvas.height = Math.floor(viewport.height * dpr)

  const ctx = canvas.getContext('2d', { alpha: false })
  if (!ctx) {
    return
  }

  const renderTask = page.render({
    canvasContext: ctx,
    viewport,
    transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined
  })
  slot.renderTask = renderTask

  try {
    await renderTask.promise
  } catch {
    return
  }
  if (pdfDoc !== docAtStart) {
    return
  }
  slot.renderTask = null

  if (slot.canvasEl) {
    slot.canvasEl.remove()
  }
  slot.canvasEl = canvas
  slot.slotEl.prepend(canvas)

  if (slot.textLayerEl) {
    slot.textLayerEl.remove()
  }
  const textDiv = document.createElement('div')
  textDiv.className = 'textLayer'
  setLayerDimensions(textDiv, viewport)
  slot.textLayerEl = textDiv
  slot.slotEl.insertBefore(textDiv, slot.searchLayerEl)

  try {
    const textContent = await page.getTextContent()
    if (pdfDoc !== docAtStart || slot.textLayerEl !== textDiv) {
      return
    }
    const textLayer = new TextLayer({
      textContentSource: textContent,
      container: textDiv,
      viewport
    })
    slot.textLayerInstance = textLayer
    await textLayer.render()
    const endOfContent = document.createElement('div')
    endOfContent.className = 'endOfContent'
    textDiv.appendChild(endOfContent)
  } catch {
    // Text layer extraction failure should never break canvas viewing.
  }

  slot.renderedKey = targetKey
  void renderLinksOnSlot(docAtStart, page, viewport, slot)
  renderSearchHitsOnSlot(slot)
  renderAnnotationsOnSlot(slot)
  evictDistantPageCanvases()
}

function attachSlotInteractiveToolHandlers(slot: PageSlotState): void {
  let drawingMode: 'area' | 'ink' | null = null
  let startVisual: NormalizedPoint | null = null
  let draftBoxEl: HTMLDivElement | null = null
  let draftInkSvg: SVGSVGElement | null = null
  let draftInkPath: SVGPathElement | null = null
  let inkVisualPoints: NormalizedPoint[] = []

  const pointFromMouse = (e: PointerEvent | MouseEvent): NormalizedPoint => {
    const rect = slot.slotEl.getBoundingClientRect()
    return {
      x: clamp((e.clientX - rect.left) / Math.max(1, rect.width), 0, 1),
      y: clamp((e.clientY - rect.top) / Math.max(1, rect.height), 0, 1)
    }
  }

  slot.annotLayerEl.addEventListener('click', (e) => {
    if (activeTool !== 'note') {
      return
    }
    if ((e.target as HTMLElement).closest('[data-annot-id]')) {
      return
    }
    const visualPt = pointFromMouse(e)
    const unrotPt = visualToUnrotatedPoint(visualPt, extraRotation)
    const now = Date.now()
    const note: PinNoteAnnotation = {
      id: makeId('note'),
      kind: 'note',
      page: slot.pageNumber,
      color: activeColor,
      point: {
        x: Number(unrotPt.x.toFixed(5)),
        y: Number(unrotPt.y.toFixed(5))
      },
      comment: '',
      createdAt: now,
      updatedAt: now
    }
    pushUndoSnapshot()
    annotations.push(note)
    void commitAnnotationsChange([slot.pageNumber])
    openAnnotationModal(note.id, true)
  })

  slot.annotLayerEl.addEventListener('pointerdown', (e) => {
    if (activeTool !== 'area' && activeTool !== 'ink') {
      return
    }
    if ((e.target as HTMLElement).closest('[data-annot-id]')) {
      return
    }
    e.preventDefault()
    slot.annotLayerEl.setPointerCapture(e.pointerId)
    const pt = pointFromMouse(e)

    if (activeTool === 'area') {
      drawingMode = 'area'
      startVisual = pt
      draftBoxEl = document.createElement('div')
      draftBoxEl.className = 'draft-area-box'
      slot.annotLayerEl.appendChild(draftBoxEl)
    } else if (activeTool === 'ink') {
      drawingMode = 'ink'
      inkVisualPoints = [pt]
      draftInkSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
      draftInkSvg.setAttribute('class', 'ink-svg')
      draftInkSvg.setAttribute('viewBox', '0 0 1000 1000')
      draftInkSvg.setAttribute('preserveAspectRatio', 'none')
      draftInkPath = document.createElementNS('http://www.w3.org/2000/svg', 'path')
      draftInkPath.setAttribute('class', 'ink-path')
      draftInkPath.setAttribute('stroke', ANNOTATION_COLORS[activeColor].borderRgba)
      draftInkPath.setAttribute('stroke-width', String(Math.max(1.5, activeInkWidth * activeScale)))
      draftInkPath.setAttribute('d', `M${(pt.x * 1000).toFixed(1)} ${(pt.y * 1000).toFixed(1)}`)
      draftInkSvg.appendChild(draftInkPath)
      slot.annotLayerEl.appendChild(draftInkSvg)
    }
  })

  slot.annotLayerEl.addEventListener('pointermove', (e) => {
    if (!drawingMode) {
      return
    }
    const pt = pointFromMouse(e)
    if (drawingMode === 'area' && startVisual && draftBoxEl) {
      const minX = Math.min(startVisual.x, pt.x)
      const minY = Math.min(startVisual.y, pt.y)
      const w = Math.abs(pt.x - startVisual.x)
      const h = Math.abs(pt.y - startVisual.y)
      draftBoxEl.style.left = `${minX * 100}%`
      draftBoxEl.style.top = `${minY * 100}%`
      draftBoxEl.style.width = `${w * 100}%`
      draftBoxEl.style.height = `${h * 100}%`
    } else if (drawingMode === 'ink' && draftInkPath) {
      const lastPt = inkVisualPoints[inkVisualPoints.length - 1]
      const dist = Math.hypot(pt.x - lastPt.x, pt.y - lastPt.y)
      if (dist >= 0.003) {
        inkVisualPoints.push(pt)
        const d = inkVisualPoints
          .map(
            (p, idx) =>
              `${idx === 0 ? 'M' : 'L'}${(p.x * 1000).toFixed(1)} ${(p.y * 1000).toFixed(1)}`
          )
          .join(' ')
        draftInkPath.setAttribute('d', d)
      }
    }
  })

  const finishPointer = (e: PointerEvent): void => {
    if (!drawingMode) {
      return
    }
    const mode = drawingMode
    drawingMode = null
    if (slot.annotLayerEl.hasPointerCapture(e.pointerId)) {
      slot.annotLayerEl.releasePointerCapture(e.pointerId)
    }

    if (mode === 'area' && startVisual) {
      const endPt = pointFromMouse(e)
      draftBoxEl?.remove()
      draftBoxEl = null
      const visualRect: NormalizedRect = {
        x: Math.min(startVisual.x, endPt.x),
        y: Math.min(startVisual.y, endPt.y),
        w: Math.abs(endPt.x - startVisual.x),
        h: Math.abs(endPt.y - startVisual.y)
      }
      startVisual = null
      if (visualRect.w < 0.012 || visualRect.h < 0.012) {
        return
      }
      const unrotRect = transformRect(visualRect, visualToUnrotatedPoint, extraRotation)
      const now = Date.now()
      const areaAnn: AreaAnnotation = {
        id: makeId('area'),
        kind: 'area',
        page: slot.pageNumber,
        color: activeColor,
        rect: unrotRect,
        comment: '',
        createdAt: now,
        updatedAt: now
      }
      pushUndoSnapshot()
      annotations.push(areaAnn)
      void commitAnnotationsChange([slot.pageNumber])
      openAnnotationModal(areaAnn.id, true)
    } else if (mode === 'ink') {
      draftInkSvg?.remove()
      draftInkSvg = null
      draftInkPath = null
      if (inkVisualPoints.length < 2) {
        inkVisualPoints = []
        return
      }
      const unrotPoints = inkVisualPoints.map((p) => {
        const up = visualToUnrotatedPoint(p, extraRotation)
        return { x: Number(up.x.toFixed(5)), y: Number(up.y.toFixed(5)) }
      })
      inkVisualPoints = []
      const now = Date.now()
      const inkAnn: InkAnnotation = {
        id: makeId('ink'),
        kind: 'ink',
        page: slot.pageNumber,
        color: activeColor,
        strokeWidth: activeInkWidth,
        points: unrotPoints,
        comment: '',
        createdAt: now,
        updatedAt: now
      }
      pushUndoSnapshot()
      annotations.push(inkAnn)
      void commitAnnotationsChange([slot.pageNumber])
    }
  }

  slot.annotLayerEl.addEventListener('pointerup', finishPointer)
  slot.annotLayerEl.addEventListener('pointercancel', finishPointer)
}

function rebuildPageLayout(preserveFocalPosition = true, deferRenderMs = 0): void {
  if (!pdfDoc || pageSlots.length === 0) {
    return
  }
  const anchorPage = currentPage
  const anchorRatio = currentScrollRatio

  const refSlot = pageSlots[anchorPage - 1] ?? pageSlots[0]
  activeScale = computeTargetScale(refSlot.baseWidth, refSlot.baseHeight)
  syncZoomSelectUI()

  for (const slot of pageSlots) {
    const cssW = Math.round(slot.baseWidth * activeScale)
    const cssH = Math.round(slot.baseHeight * activeScale)
    slot.slotEl.style.width = `${cssW}px`
    slot.slotEl.style.height = `${cssH}px`
    slot.slotEl.style.setProperty('--scale-factor', String(activeScale))
  }

  if (preserveFocalPosition) {
    scrollToPagePosition(anchorPage, anchorRatio, false)
  }

  const triggerRenders = (): void => {
    for (const pageNum of visiblePages) {
      const slot = pageSlots[pageNum - 1]
      if (slot) {
        void renderPageSlot(slot)
      }
    }
  }

  if (zoomRenderTimer) {
    clearTimeout(zoomRenderTimer)
    zoomRenderTimer = null
  }
  if (deferRenderMs > 0) {
    zoomRenderTimer = setTimeout(() => {
      zoomRenderTimer = null
      triggerRenders()
    }, deferRenderMs)
  } else {
    triggerRenders()
  }
}

function readingPosition() {
  const overflow = viewportScrollEl.scrollWidth - viewportScrollEl.clientWidth
  return { page: currentPage, ratio: currentScrollRatio,
    horizontal: overflow > 0 ? viewportScrollEl.scrollLeft / overflow : 0 }
}

function updateHistoryButtons() {
  btnBack.disabled = !jumpHistory.canBack
  btnForward.disabled = !jumpHistory.canForward
}

function navigateTo(page: number, ratio = 0, smooth = true): void {
  if (!pageSlots.length) return
  const from = readingPosition()
  jumpHistory.record(from, { page, ratio, horizontal: from.horizontal })
  updateHistoryButtons()
  scrollToPagePosition(page, ratio, smooth)
}

function moveHistory(direction: 'back' | 'forward') {
  const target = jumpHistory.move(direction, readingPosition())
  if (!target) return
  scrollToPagePosition(target.page, target.ratio, false)
  viewportScrollEl.scrollLeft = target.horizontal * (viewportScrollEl.scrollWidth - viewportScrollEl.clientWidth)
  updateHistoryButtons()
}

btnBack.addEventListener('click', () => moveHistory('back'))
btnForward.addEventListener('click', () => moveHistory('forward'))

function scrollToPagePosition(page: number, ratio = 0, smooth = false): void {
  if (pageSlots.length === 0) {
    return
  }
  const targetPage = clamp(Math.round(page), 1, pageSlots.length)
  const slot = pageSlots[targetPage - 1]
  if (!slot) {
    return
  }
  const clampedRatio = clamp(ratio, 0, 0.98)
  const slotTop = slot.slotEl.offsetTop
  const slotHeight = slot.slotEl.offsetHeight
  const targetTop = Math.max(0, slotTop + slotHeight * clampedRatio - 16)

  const animate = smooth && Math.abs(targetTop - viewportScrollEl.scrollTop) < 400 &&
    !window.matchMedia('(prefers-reduced-motion: reduce)').matches
  suppressScrollTrackingUntil = Date.now() + (animate ? 360 : 40)
  currentPage = targetPage
  currentScrollRatio = clampedRatio
  updateProgressUI()

  viewportScrollEl.scrollTo({
    top: targetTop,
    behavior: animate ? 'smooth' : 'instant'
  })
  void renderPageSlot(slot)
  scheduleProgressSave()
}

function flashAnnotationElement(annotationId: string): void {
  setTimeout(() => {
    const els = pagesStageEl.querySelectorAll<HTMLElement>(`[data-annot-id="${CSS.escape(annotationId)}"]`)
    els.forEach((el) => {
      el.classList.remove('annot-flash')
      void el.offsetWidth
      el.classList.add('annot-flash')
    })
  }, 140)
}

function jumpToAnnotation(ann: PdfAnnotation, record = true): void {
  let ratio = 0
  if (ann.kind === 'highlight' || ann.kind === 'underline' || ann.kind === 'strikethrough') {
    if (ann.rects.length > 0) {
      const vr = transformRect(ann.rects[0], unrotatedToVisualPoint, extraRotation)
      ratio = Math.max(0, vr.y - 0.12)
    }
  } else if (ann.kind === 'note') {
    const vp = unrotatedToVisualPoint(ann.point, extraRotation)
    ratio = Math.max(0, vp.y - 0.15)
  } else if (ann.kind === 'area') {
    const vr = transformRect(ann.rect, unrotatedToVisualPoint, extraRotation)
    ratio = Math.max(0, vr.y - 0.12)
  } else if (ann.kind === 'ink' && ann.points.length > 0) {
    const vp = unrotatedToVisualPoint(ann.points[0], extraRotation)
    ratio = Math.max(0, vp.y - 0.12)
  }
  if (record) navigateTo(ann.page, ratio)
  else scrollToPagePosition(ann.page, ratio, false)
  flashAnnotationElement(ann.id)
}

function updateReadingPositionFromScroll(): void {
  if (pageSlots.length === 0 || Date.now() < suppressScrollTrackingUntil) {
    return
  }
  const scrollTop = viewportScrollEl.scrollTop
  const viewH = viewportScrollEl.clientHeight
  const focalY = scrollTop + Math.min(140, viewH * 0.28)

  let lo = 0
  let hi = pageSlots.length - 1
  let bestIdx = 0
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const el = pageSlots[mid].slotEl
    const top = el.offsetTop
    const bottom = top + el.offsetHeight + 18
    if (focalY < top) {
      hi = mid - 1
    } else if (focalY > bottom) {
      bestIdx = mid
      lo = mid + 1
    } else {
      bestIdx = mid
      break
    }
  }

  const atBottom =
    scrollTop + viewH >= viewportScrollEl.scrollHeight - 12 && pageSlots.length > 0
  if (atBottom) {
    bestIdx = pageSlots.length - 1
  }

  const slot = pageSlots[bestIdx]
  const rawRatio = (scrollTop + 16 - slot.slotEl.offsetTop) / Math.max(1, slot.slotEl.offsetHeight)
  currentPage = slot.pageNumber
  currentScrollRatio = atBottom ? 0.95 : Number(clamp(rawRatio, 0, 0.98).toFixed(4))
  lastInteractionAt = Date.now()
  updateProgressUI()
  scheduleProgressSave()
}

function scheduleProgressSave(immediate = false): void {
  if (!docSummary) {
    return
  }

  if (progressSaveTimer) {
    clearTimeout(progressSaveTimer)
    progressSaveTimer = null
  }

  const flushNow = async (): Promise<void> => {
    if (!docSummary) {
      return
    }
    const delta = accumulatedActiveSeconds
    accumulatedActiveSeconds = 0
    const updated = await persistReadingProgress({
      docId: docSummary.docId,
      sha256: currentSha256,
      currentPage,
      totalPages: pdfDoc?.numPages ?? docSummary.totalPages,
      scrollRatio: currentScrollRatio,
      zoomMode,
      zoomScale,
      rotation: extraRotation,
      readingTheme: readingThemeSetting,
      readingDeltaSeconds: delta
    })
    if (updated && updated.docId === docSummary?.docId) {
      docSummary = updated
      updateProgressUI()
    }
  }

  if (immediate) {
    void flushNow()
  } else {
    progressSaveTimer = setTimeout(() => {
      progressSaveTimer = null
      void flushNow()
    }, 1000)
  }
}

setInterval(() => {
  if (pdfDoc && docSummary && document.visibilityState === 'visible' && Date.now() - lastInteractionAt < 45_000) {
    accumulatedActiveSeconds += 5
    if (accumulatedActiveSeconds >= 20) {
      scheduleProgressSave(true)
    }
  }
}, 5_000)

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') {
    scheduleProgressSave(true)
  }
})

window.addEventListener('pagehide', () => {
  scheduleProgressSave(true)
})

function hideSelectionPopover(): void {
  selectionPopoverEl.hidden = true
  pendingSelection = null
}

function createTextMarkupFromDraft(
  draft: PendingSelectionDraft,
  kind: 'highlight' | 'underline' | 'strikethrough',
  color: AnnotationColor,
  openCommentEditor = false,
  expandMdPicker = false
): void {
  const now = Date.now()
  const ann: TextMarkupAnnotation = {
    id: makeId(kind),
    kind,
    page: draft.page,
    color,
    rects: draft.rects,
    quote: draft.quote,
    comment: '',
    createdAt: now,
    updatedAt: now
  }
  pushUndoSnapshot()
  annotations.push(ann)
  window.getSelection()?.removeAllRanges()
  hideSelectionPopover()
  void commitAnnotationsChange([draft.page])
  if (openCommentEditor) {
    openAnnotationModal(ann.id, true, { expandMdPicker })
  }
}

document.addEventListener('mouseup', (e) => {
  if (selectionPopoverEl.contains(e.target as Node) || !noteModalBackdrop.hidden) {
    return
  }
  setTimeout(() => {
    const sel = window.getSelection()
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
      hideSelectionPopover()
      return
    }
    const quote = sel.toString().replace(/\s+/g, ' ').trim()
    if (!quote) {
      hideSelectionPopover()
      return
    }
    const range = sel.getRangeAt(0)
    const startEl =
      range.startContainer instanceof HTMLElement
        ? range.startContainer
        : range.startContainer.parentElement
    const slotEl = startEl?.closest<HTMLDivElement>('.pdf-page-slot')
    if (!slotEl || !slotEl.dataset.page) {
      hideSelectionPopover()
      return
    }
    const pageNumber = Number(slotEl.dataset.page)
    const slotBounds = slotEl.getBoundingClientRect()
    const rects = mergeClientRectsByLine(range.getClientRects(), slotBounds, extraRotation)
    if (rects.length === 0) {
      hideSelectionPopover()
      return
    }

    const draft: PendingSelectionDraft = { page: pageNumber, rects, quote }
    if (
      activeTool === 'highlight' ||
      activeTool === 'underline' ||
      activeTool === 'strikethrough'
    ) {
      createTextMarkupFromDraft(draft, activeTool, activeColor, false)
      return
    }

    if (activeTool !== 'select') {
      return
    }

    pendingSelection = draft
    renderColorSwatches(popoverColorsEl, activeColor, (pickedColor) => {
      activeColor = pickedColor
      refreshToolbarColorSwatches()
      if (pendingSelection) {
        createTextMarkupFromDraft(pendingSelection, 'highlight', pickedColor, false)
      }
    })

    const rangeBounds = range.getBoundingClientRect()
    selectionPopoverEl.hidden = false
    const popW = selectionPopoverEl.offsetWidth || 260
    const popH = selectionPopoverEl.offsetHeight || 40
    const left = clamp(
      rangeBounds.left + rangeBounds.width / 2 - popW / 2,
      10,
      window.innerWidth - popW - 10
    )
    const top =
      rangeBounds.top - popH - 10 >= 46
        ? rangeBounds.top - popH - 10
        : Math.min(window.innerHeight - popH - 10, rangeBounds.bottom + 10)
    selectionPopoverEl.style.left = `${Math.round(left)}px`
    selectionPopoverEl.style.top = `${Math.round(top)}px`
  }, 10)
})

popUnderlineBtn.addEventListener('mousedown', (e) => e.preventDefault())
popUnderlineBtn.addEventListener('click', () => {
  if (pendingSelection) {
    createTextMarkupFromDraft(pendingSelection, 'underline', activeColor, false)
  }
})

popStrikeBtn.addEventListener('mousedown', (e) => e.preventDefault())
popStrikeBtn.addEventListener('click', () => {
  if (pendingSelection) {
    createTextMarkupFromDraft(pendingSelection, 'strikethrough', activeColor, false)
  }
})

popNoteBtn.addEventListener('mousedown', (e) => e.preventDefault())
popNoteBtn.addEventListener('click', () => {
  if (pendingSelection) {
    createTextMarkupFromDraft(pendingSelection, 'highlight', activeColor, true, false)
  }
})

popLinkMdBtn.addEventListener('mousedown', (e) => e.preventDefault())
popLinkMdBtn.addEventListener('click', () => {
  if (pendingSelection) {
    createTextMarkupFromDraft(pendingSelection, 'highlight', activeColor, true, true)
  }
})

popCopyBtn.addEventListener('mousedown', (e) => e.preventDefault())
popCopyBtn.addEventListener('click', () => {
  if (pendingSelection) {
    copyTextWithGesture(pendingSelection.quote)
    window.getSelection()?.removeAllRanges()
    hideSelectionPopover()
    showToast(t('已复制选中文字'))
  }
})

function mdLinkKey(link: MdLinkRef | null | undefined): string {
  if (!link?.relativePath) {
    return ''
  }
  return `${link.workspaceId ?? ''}::${link.relativePath}::${link.heading ?? ''}`
}

function setModalMode(mode: 'edit' | 'preview'): void {
  modalMode = mode
  btnMdEdit.classList.toggle('active', mode === 'edit')
  btnMdPreview.classList.toggle('active', mode === 'preview')
  noteModalTextarea.hidden = mode !== 'edit'
  noteModalPreview.hidden = mode !== 'preview'
  if (mode === 'preview') {
    noteModalPreview.replaceChildren()
    const raw = noteModalTextarea.value.trim()
    if (!raw) {
      const empty = document.createElement('span')
      empty.style.color = 'var(--pdf-muted-fg)'
      empty.textContent = t('暂无批注内容可预览。')
      noteModalPreview.appendChild(empty)
    } else {
      noteModalPreview.appendChild(
        renderMarkdownToFragment(raw, { onOpenLink: openExternalUrl })
      )
    }
  }
}

btnMdEdit.addEventListener('click', () => {
  setModalMode('edit')
  noteModalTextarea.focus()
})

btnMdPreview.addEventListener('click', () => {
  setModalMode('preview')
})

for (const fmtBtn of document.querySelectorAll<HTMLButtonElement>('[data-md-fmt]')) {
  fmtBtn.addEventListener('click', () => {
    if (modalMode !== 'edit') {
      setModalMode('edit')
    }
    const action = fmtBtn.dataset.mdFmt as MdFormatAction
    applyMarkdownFormatToTextarea(noteModalTextarea, action)
  })
}

function refreshLinkedMdChipUI(): void {
  if (editingModalLinkedMd?.relativePath) {
    const h = editingModalLinkedMd.heading ? ` · § ${editingModalLinkedMd.heading}` : ''
    mdLinkedChipText.textContent = `📄 ${editingModalLinkedMd.relativePath}${h}`
    mdLinkedChipRow.hidden = false
  } else {
    mdLinkedChipRow.hidden = true
  }
}

function renderMdHeadingOptions(headings: MdHeadingItem[], selectedHeading?: string): void {
  selectMdHeading.replaceChildren()
  const eofOpt = document.createElement('option')
  eofOpt.value = ''
  eofOpt.textContent = t('文件末尾')
  selectMdHeading.appendChild(eofOpt)

  for (const h of headings) {
    const opt = document.createElement('option')
    opt.value = h.text
    const indent = '\u00a0\u00a0'.repeat(Math.max(0, h.level - 1))
    opt.textContent = `${indent}${'#'.repeat(h.level)} ${h.text}`
    selectMdHeading.appendChild(opt)
  }

  if (selectedHeading && headings.some((h) => h.text === selectedHeading)) {
    selectMdHeading.value = selectedHeading
  } else {
    selectMdHeading.value = ''
  }
}

function scheduleLoadHeadingsForMd(relativePath: string, preselectHeading?: string): void {
  if (mdHeadingsTimer) {
    clearTimeout(mdHeadingsTimer)
    mdHeadingsTimer = null
  }
  const cleanPath = relativePath.trim()
  if (!cleanPath || !orca.plugin || typeof orca.plugin.request !== 'function') {
    renderMdHeadingOptions([], undefined)
    return
  }
  const seq = ++mdHeadingsSeq
  mdHeadingsTimer = setTimeout(async () => {
    try {
      const res = await orca.plugin.request(
        'pdf.readMdHeadings',
        cleanJson({
          ...(mdWorkspaceId ? { workspaceId: mdWorkspaceId } : {}),
          relativePath: cleanPath
        })
      )
      if (seq !== mdHeadingsSeq) {
        return
      }
      renderMdHeadingOptions(res.headings ?? [], preselectHeading)
    } catch {
      if (seq === mdHeadingsSeq) {
        renderMdHeadingOptions([], undefined)
      }
    }
  }, 150)
}

function renderMdFilePickerList(): void {
  mdFileListEl.replaceChildren()
  const query = inputMdPath.value.trim()
  const lower = query.toLowerCase()
  const matches = lower
    ? cachedMdFiles.filter(
        (f) =>
          f.relativePath.toLowerCase().includes(lower) ||
          f.fileName.toLowerCase().includes(lower)
      )
    : cachedMdFiles

  const exactMatch =
    query &&
    cachedMdFiles.some(
      (f) => f.relativePath.toLowerCase() === (query.endsWith('.md') ? lower : `${lower}.md`)
    )

  if (query && !exactMatch) {
    const normalizedNew = /\.md$/i.test(query) ? query : `${query}.md`
    const createBtn = document.createElement('button')
    createBtn.type = 'button'
    createBtn.className = 'md-file-option'
    const pathSpan = document.createElement('span')
    pathSpan.className = 'md-file-option-path'
    pathSpan.textContent = t('+ 新建并关联：{0}', normalizedNew)
    const tag = document.createElement('span')
    tag.className = 'md-file-option-tag'
    tag.textContent = t('新建')
    createBtn.append(pathSpan, tag)
    createBtn.addEventListener('click', () => {
      inputMdPath.value = normalizedNew
      editingModalLinkedMd = {
        ...(mdWorkspaceId ? { workspaceId: mdWorkspaceId } : {}),
        relativePath: normalizedNew
      }
      refreshLinkedMdChipUI()
      renderMdHeadingOptions([], undefined)
      renderMdFilePickerList()
    })
    mdFileListEl.appendChild(createBtn)
  }

  const visible = matches.slice(0, 40)
  if (visible.length === 0 && !query) {
    const empty = document.createElement('div')
    empty.className = 'drawer-empty'
    empty.style.padding = '10px'
    empty.textContent = t('当前工作区暂无 .md 文件，可在上方直接输入文件名（如 notes/reading.md）新建并关联。')
    mdFileListEl.appendChild(empty)
    return
  }

  for (const f of visible) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = `md-file-option${editingModalLinkedMd?.relativePath === f.relativePath ? ' selected' : ''}`
    const pathSpan = document.createElement('span')
    pathSpan.className = 'md-file-option-path'
    pathSpan.textContent = `📄 ${f.relativePath}`
    btn.appendChild(pathSpan)
    btn.addEventListener('click', () => {
      inputMdPath.value = f.relativePath
      editingModalLinkedMd = {
        workspaceId: f.workspaceId,
        relativePath: f.relativePath
      }
      refreshLinkedMdChipUI()
      scheduleLoadHeadingsForMd(f.relativePath)
      renderMdFilePickerList()
    })
    mdFileListEl.appendChild(btn)
  }
}

async function ensureMdFilesLoaded(rescan = false): Promise<void> {
  if (mdFilesLoaded && !rescan) {
    renderMdFilePickerList()
    return
  }
  if (!orca.plugin || typeof orca.plugin.request !== 'function') {
    return
  }
  mdFileListEl.replaceChildren()
  const loading = document.createElement('div')
  loading.className = 'drawer-empty'
  loading.style.padding = '10px'
  loading.textContent = t('正在读取工作区 .md 文件列表…')
  mdFileListEl.appendChild(loading)

  try {
    const res = await orca.plugin.request('pdf.listWorkspaceMdFiles', { rescan })
    mdWorkspaceId = res.workspaceId
    cachedMdFiles = res.files ?? []
    mdFilesLoaded = true
    renderMdFilePickerList()
  } catch {
    mdFileListEl.replaceChildren()
    const errEl = document.createElement('div')
    errEl.className = 'drawer-empty'
    errEl.style.padding = '10px'
    errEl.textContent = t('无法读取工作区文件，请直接输入相对路径。')
    mdFileListEl.appendChild(errEl)
  }
}

btnToggleMdPicker.addEventListener('click', () => {
  const nextHidden = !mdPickerPanel.hidden
  mdPickerPanel.hidden = nextHidden
  btnToggleMdPicker.textContent = nextHidden ? t('选择 MD ▾') : t('收起 MD ▴')
  if (!nextHidden) {
    void ensureMdFilesLoaded(false)
    setTimeout(() => inputMdPath.focus(), 20)
  }
})

btnRefreshMdList.addEventListener('click', () => {
  void ensureMdFilesLoaded(true)
})

inputMdPath.addEventListener('input', () => {
  renderMdFilePickerList()
  const raw = inputMdPath.value.trim()
  if (raw) {
    const normalized = /\.md$/i.test(raw) ? raw : `${raw}.md`
    editingModalLinkedMd = {
      ...(mdWorkspaceId ? { workspaceId: mdWorkspaceId } : {}),
      relativePath: normalized,
      ...(selectMdHeading.value ? { heading: selectMdHeading.value } : {})
    }
    refreshLinkedMdChipUI()
    scheduleLoadHeadingsForMd(normalized)
  }
})

selectMdHeading.addEventListener('change', () => {
  if (editingModalLinkedMd) {
    editingModalLinkedMd = {
      ...editingModalLinkedMd,
      ...(selectMdHeading.value ? { heading: selectMdHeading.value } : { heading: undefined })
    }
    refreshLinkedMdChipUI()
  }
})

btnOpenLinkedMd.addEventListener('click', () => {
  if (editingModalLinkedMd) {
    void openWorkspaceMdFile(editingModalLinkedMd)
  }
})

btnClearLinkedMd.addEventListener('click', () => {
  editingModalLinkedMd = null
  inputMdPath.value = ''
  renderMdHeadingOptions([], undefined)
  chkAppendMd.checked = false
  refreshLinkedMdChipUI()
  renderMdFilePickerList()
})

btnCopyMdExcerpt.addEventListener('click', () => {
  if (!editingAnnotationId || !docSummary) {
    return
  }
  const ann = annotations.find((a) => a.id === editingAnnotationId)
  if (!ann) {
    return
  }
  const previewAnn: PdfAnnotation = {
    ...ann,
    comment: noteModalTextarea.value.trim()
  }
  const mdSnippet = formatAnnotationExcerptForMd(docSummary, previewAnn, language)
  copyTextWithGesture(mdSnippet)
  showToast(t('已复制 Markdown 引用片段（可直接粘贴到任意 .md 笔记）'))
})

function refreshModalSwatches(): void {
  renderColorSwatches(modalColorsEl, editingModalColor, (picked) => {
    editingModalColor = picked
    refreshModalSwatches()
  })
}

function openAnnotationModal(
  annotId: string,
  newlyCreated: boolean,
  options?: { expandMdPicker?: boolean }
): void {
  const ann = annotations.find((a) => a.id === annotId)
  if (!ann) {
    return
  }
  editingAnnotationId = annotId
  editingModalColor = ann.color
  editingOriginalColor = ann.color
  editingOriginalComment = ann.comment.trim()
  editingModalLinkedMd = ann.linkedMd ? { ...ann.linkedMd } : null
  editingOriginalLinkedMdKey = mdLinkKey(ann.linkedMd)
  isNewlyCreatedModalAnnotation = newlyCreated

  noteModalHeading.textContent = annotationKindLabel(ann.kind, language) + ' · ' + t('第 {0} 页', ann.page)
  if (
    (ann.kind === 'highlight' || ann.kind === 'underline' || ann.kind === 'strikethrough') &&
    ann.quote.trim()
  ) {
    noteModalQuote.textContent = `“${ann.quote.trim()}”`
    noteModalQuote.hidden = false
  } else {
    noteModalQuote.hidden = true
  }

  refreshModalSwatches()

  noteModalTextarea.value = ann.comment
  setModalMode('edit')

  const shouldExpandMd = Boolean(options?.expandMdPicker)
  inputMdPath.value = editingModalLinkedMd?.relativePath ?? ''
  chkAppendMd.checked = shouldExpandMd
  chkOpenMdAfter.checked = false
  refreshLinkedMdChipUI()
  renderMdHeadingOptions([], editingModalLinkedMd?.heading)

  mdPickerPanel.hidden = !shouldExpandMd
  btnToggleMdPicker.textContent = shouldExpandMd ? t('收起 MD ▴') : t('选择 MD ▾')
  if (shouldExpandMd) {
    void ensureMdFilesLoaded(false)
  }
  if (editingModalLinkedMd?.relativePath) {
    scheduleLoadHeadingsForMd(editingModalLinkedMd.relativePath, editingModalLinkedMd.heading)
  }

  noteModalBackdrop.hidden = false
  setTimeout(() => {
    if (shouldExpandMd) {
      inputMdPath.focus()
    } else {
      noteModalTextarea.focus()
    }
  }, 20)
}

function closeAnnotationModal(): void {
  noteModalBackdrop.hidden = true
  editingAnnotationId = null
  editingModalLinkedMd = null
  isNewlyCreatedModalAnnotation = false
  queueMicrotask(() => void refreshRecords())
}

async function discardNewlyCreatedBlankNote(annotId: string): Promise<void> {
  const idx = annotations.findIndex((a) => a.id === annotId)
  if (idx === -1) {
    return
  }
  const page = annotations[idx].page
  annotations.splice(idx, 1)
  // Pop the snapshot pushed when the pin was dropped so redoStack stays clean.
  if (undoStack.length > 0) {
    undoStack.pop()
    updateUndoRedoButtons()
  }
  await commitAnnotationsChange([page])
}

btnModalCancel.addEventListener('click', () => {
  if (isNewlyCreatedModalAnnotation && editingAnnotationId) {
    const id = editingAnnotationId
    const ann = annotations.find((a) => a.id === id)
    if (ann && ann.kind === 'note' && !ann.comment.trim() && !noteModalTextarea.value.trim()) {
      closeAnnotationModal()
      void discardNewlyCreatedBlankNote(id)
      return
    }
  }
  closeAnnotationModal()
})

async function saveAndCloseAnnotationModal(): Promise<void> {
  if (!editingAnnotationId) {
    return
  }
  const idx = annotations.findIndex((a) => a.id === editingAnnotationId)
  if (idx === -1) {
    closeAnnotationModal()
    return
  }
  const nextComment = noteModalTextarea.value.trim()
  const nextColor = editingModalColor
  const rawTypedPath = inputMdPath.value.trim()
  let nextLinkedMd: MdLinkRef | undefined = editingModalLinkedMd
    ? { ...editingModalLinkedMd }
    : undefined
  if (!nextLinkedMd && rawTypedPath) {
    const normalized = /\.md$/i.test(rawTypedPath) ? rawTypedPath : `${rawTypedPath}.md`
    nextLinkedMd = {
      ...(mdWorkspaceId ? { workspaceId: mdWorkspaceId } : {}),
      relativePath: normalized
    }
  }
  if (nextLinkedMd) {
    if (selectMdHeading.value) {
      nextLinkedMd.heading = selectMdHeading.value
    } else {
      delete nextLinkedMd.heading
    }
  }

  const shouldAppendToMd = Boolean(chkAppendMd.checked && nextLinkedMd?.relativePath)
  const shouldOpenMdAfter = Boolean(chkOpenMdAfter.checked && nextLinkedMd?.relativePath)
  const nextLinkKey = mdLinkKey(nextLinkedMd)
  const changed =
    nextComment !== editingOriginalComment ||
    nextColor !== editingOriginalColor ||
    nextLinkKey !== editingOriginalLinkedMdKey ||
    shouldAppendToMd

  if (!isNewlyCreatedModalAnnotation && !changed) {
    closeAnnotationModal()
    return
  }
  if (!isNewlyCreatedModalAnnotation) {
    pushUndoSnapshot()
  }

  const target = annotations[idx]
  // Only legacy blocks without a start marker need this comparison. v1.2.0
  // generated them in Chinese even if the reader now uses English.
  const previousContent = docSummary ? formatAnnotationExcerptForMd(docSummary, target, 'zh-CN') : undefined
  target.comment = nextComment
  target.color = nextColor
  if (nextLinkedMd) {
    target.linkedMd = nextLinkedMd
  } else {
    delete target.linkedMd
  }
  target.updatedAt = Date.now()
  const page = target.page
  const summarySnapshot = docSummary
  closeAnnotationModal()

  let appendError = ''
  let appendedLink: MdLinkRef | null = null
  if (shouldAppendToMd && !orca.plugin?.request) appendError = t('当前宿主无法写入 Markdown')
  if (shouldAppendToMd && nextLinkedMd && summarySnapshot && orca.plugin?.request) {
    try {
      const snippet = formatAnnotationExcerptForMd(summarySnapshot, target, language)
      const appendRes = await orca.plugin.request(
        'pdf.appendToMd',
        cleanJson({
          ...(nextLinkedMd.workspaceId ? { workspaceId: nextLinkedMd.workspaceId } : {}),
          relativePath: nextLinkedMd.relativePath,
          ...(nextLinkedMd.heading ? { heading: nextLinkedMd.heading } : {}),
          createIfMissing: true,
          previousContent,
          content: snippet
        })
      )
      if (appendRes.written) {
        target.linkedMd = {
          ...(appendRes.workspaceId ? { workspaceId: appendRes.workspaceId } : {}),
          relativePath: appendRes.relativePath,
          ...(nextLinkedMd.heading ? { heading: nextLinkedMd.heading } : {}),
          syncedAt: Date.now()
        }
        appendedLink = target.linkedMd
        mdFilesLoaded = false
      } else if (appendRes.reason) {
        appendError = appendRes.reason
      }
    } catch (err) {
      appendError = err instanceof Error ? err.message : String(err)
    }
  }

  if (!await commitAnnotationsChange([page])) return
  if (appendError) {
    showToast(t('写入 MD 失败：{0}', appendError), { durationMs: 8000 })
  } else if (shouldOpenMdAfter && target.linkedMd) {
    void openWorkspaceMdFile(target.linkedMd)
  } else if (appendedLink) {
    const linkToOpen = appendedLink
    showToast(t('✓ 已保存并写入摘录至 {0}', linkToOpen.relativePath), {
      actionLabel: t('打开 MD'),
      onAction: () => void openWorkspaceMdFile(linkToOpen),
      durationMs: 5200
    })
  } else {
    showToast(t('✓ 批注笔记已自动保存'), { durationMs: 2200 })
  }
}

btnModalSave.addEventListener('click', () => {
  void saveAndCloseAnnotationModal()
})

btnModalDelete.addEventListener('click', async () => {
  if (!editingAnnotationId) {
    return
  }
  const idx = annotations.findIndex((a) => a.id === editingAnnotationId)
  if (idx === -1) {
    closeAnnotationModal()
    return
  }
  const page = annotations[idx].page
  pushUndoSnapshot()
  annotations.splice(idx, 1)
  closeAnnotationModal()
  if (await commitAnnotationsChange([page])) showToast(t('已删除该批注'))
})

noteModalTextarea.addEventListener('keydown', (e) => {
  if (e.defaultPrevented || importDialog.open || e.isComposing) return
  const mod = e.metaKey || e.ctrlKey
  if ((e.key === 'Enter' && mod) || (mod && e.key.toLowerCase() === 's')) {
    e.preventDefault()
    void saveAndCloseAnnotationModal()
  } else if (e.key === 'Escape') {
    e.preventDefault()
    btnModalCancel.click()
  }
})

noteModalBackdrop.addEventListener('click', (e) => {
  if (e.target !== noteModalBackdrop) {
    return
  }
  // Clicking outside onto the PDF saves only when edited, or discards a newly dropped empty pin.
  if (isNewlyCreatedModalAnnotation && editingAnnotationId) {
    const id = editingAnnotationId
    const ann = annotations.find((a) => a.id === id)
    if (ann && ann.kind === 'note' && !ann.comment.trim() && !noteModalTextarea.value.trim()) {
      closeAnnotationModal()
      void discardNewlyCreatedBlankNote(id)
      return
    }
  }
  void saveAndCloseAnnotationModal()
})

async function toggleCurrentPageBookmark(customLabel?: string): Promise<void> {
  if (!docSummary) {
    return
  }
  pushUndoSnapshot()
  const existingIdx = bookmarks.findIndex((b) => b.page === currentPage)
  if (existingIdx >= 0 && customLabel === undefined) {
    bookmarks.splice(existingIdx, 1)
    showToast(t('已移除第 {0} 页书签', currentPage))
  } else {
    const label = customLabel?.trim() || ''
    if (existingIdx >= 0) {
      bookmarks[existingIdx].label = label
    } else {
      bookmarks.push({
        id: makeId('bm'),
        page: currentPage,
        label,
        createdAt: Date.now()
      })
    }
    bookmarks.sort((a, b) => a.page - b.page)
    showToast(t('已添加书签：{0}', label || t('第 {0} 页', currentPage)))
  }
  updateProgressUI()
  if (drawerOpen && activeDrawerTab === 'bookmarks') {
    renderDrawerContent()
  }
  await saveRecords()
}

async function loadPdfOutline(doc: PDFDocumentProxy): Promise<OutlineEntry[]> {
  const raw = await doc.getOutline().catch(() => null)
  if (!raw) return []
  const items: OutlineEntry[] = []
  async function walk(nodes: OutlineNode[], depth: number, parent: number): Promise<void> {
    for (const node of nodes) {
      if (pdfDoc !== doc) return
      const page = await resolvePdfDestinationPage(doc, node.dest)
      const index = items.length
      const hasChildren = Boolean(node.items?.length && depth < 64)
      items.push({ title: node.title?.trim() || t('未命名章节'), page, depth, parent, hasChildren })
      if (hasChildren) await walk(node.items, depth + 1, index)
    }
  }
  await walk(raw, 0, -1)
  return items
}

function followChapter(force = false) {
  let index = activeChapter(outlineItems, currentPage)
  if (!force && lastChapter === index) return
  lastChapter = index
  drawerContentEl.querySelector('[aria-current="location"]')?.removeAttribute('aria-current')
  while (index >= 0) {
    const row = drawerContentEl.querySelector<HTMLElement>('[data-chapter="' + index + '"]')
    if (row) {
      row.setAttribute('aria-current', 'location')
      if (!inputOutline.value) row.scrollIntoView({ block: 'nearest' })
      break
    }
    index = outlineItems[index].parent
  }
}

function emptyDrawer(message: string) {
  const empty = document.createElement('div')
  empty.className = 'drawer-empty'
  empty.textContent = message
  drawerContentEl.appendChild(empty)
}

function renderOutline() {
  const filter = inputOutline.value
  const indices = visibleChapters(outlineItems, collapsedChapters, filter)
  const parents = outlineItems.filter(item => item.hasChildren).length
  btnFold.textContent = collapsedChapters.size === parents && parents ? t('全部展开') : t('全部折叠')
  btnFold.disabled = !parents || Boolean(filter)
  if (!indices.length) {
    emptyDrawer(outlineItems.length ? t('没有匹配的章节。') : t('此 PDF 未内置目录，可使用缩略图或书签导航。'))
    return
  }
  for (const index of indices) {
    const item = outlineItems[index]
    const row = document.createElement('div')
    row.className = 'chapter-row'
    row.dataset.chapter = String(index)
    row.style.paddingLeft = Math.min(item.depth, 7) * 13 + 'px'
    const toggle = document.createElement('button')
    toggle.className = 'chapter-toggle'
    toggle.type = 'button'
    const expanded = !collapsedChapters.has(index) || Boolean(filter)
    if (item.hasChildren) {
      toggle.textContent = expanded ? '▾' : '▸'
      toggle.setAttribute('aria-label', (expanded ? t('折叠') : t('展开')) + ' ' + item.title)
      toggle.setAttribute('aria-expanded', String(expanded))
      toggle.disabled = Boolean(filter)
      toggle.onclick = () => {
        if (expanded) collapsedChapters.add(index)
        else collapsedChapters.delete(index)
        const scroll = drawerContentEl.scrollTop
        renderDrawerContent()
        drawerContentEl.scrollTop = scroll
        drawerContentEl.querySelector<HTMLButtonElement>('[data-chapter="' + index + '"] button')?.focus({ preventScroll: true })
      }
    } else {
      toggle.style.visibility = 'hidden'
    }
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'outline-item'
    btn.title = item.title
    const label = document.createElement('span')
    label.textContent = item.title
    btn.appendChild(label)
    const page = item.page
    if (page !== null) {
      const pg = document.createElement('span')
      pg.className = 'outline-page'
      pg.textContent = t('第 {0} 页', page)
      btn.appendChild(pg)
      btn.onclick = () => navigateTo(page)
    } else if (item.hasChildren) btn.onclick = () => toggle.click()
    else btn.disabled = true
    row.append(toggle, btn)
    drawerContentEl.appendChild(row)
  }
  followChapter(true)
}

inputOutline.addEventListener('input', () => {
  renderDrawerContent()
  drawerContentEl.scrollTop = 0
})
btnFold.onclick = () => {
  if (collapsedChapters.size === outlineItems.filter(item => item.hasChildren).length) collapsedChapters.clear()
  else outlineItems.forEach((item, i) => { if (item.hasChildren) collapsedChapters.add(i) })
  renderDrawerContent()
}
$('btn-outline-current').onclick = () => {
  inputOutline.value = ''
  const index = activeChapter(outlineItems, currentPage)
  for (let i = index; i >= 0; i = outlineItems[i].parent) collapsedChapters.delete(i)
  renderDrawerContent()
  if (index < 0) drawerContentEl.scrollTop = 0
}

function renderDrawerContent(): void {
  thumbnails?.destroy()
  thumbnails = null
  drawerContentEl.replaceChildren()
  $('drawer-outline-row').hidden = activeDrawerTab !== 'outline'
  drawerFilterRow.hidden = activeDrawerTab !== 'annotations'
  drawerBookmarkRow.hidden = activeDrawerTab !== 'bookmarks'
  if (activeDrawerTab === 'outline') return renderOutline()
  if (activeDrawerTab === 'results') return renderSearchResults(true)
  if (activeDrawerTab === 'thumbnails') {
    if (pdfDoc) {
      thumbnails = createThumbnails(drawerContentEl, pdfDoc, extraRotation, page => navigateTo(page))
      thumbnails.select(currentPage)
    }
    return
  }

  if (activeDrawerTab === 'annotations') {
    const query = inputAnnotFilter.value.trim().toLowerCase()
    const filtered = [...annotations]
      .sort((a, b) => a.page - b.page || a.createdAt - b.createdAt)
      .filter((ann) => {
        if (!query) {
          return true
        }
        const quote =
          ann.kind === 'highlight' || ann.kind === 'underline' || ann.kind === 'strikethrough'
            ? ann.quote.toLowerCase()
            : ''
        return (
          ann.comment.toLowerCase().includes(query) ||
          quote.includes(query) ||
          (ann.linkedMd?.relativePath.toLowerCase().includes(query) ?? false) ||
          `p.${ann.page}`.includes(query)
        )
      })

    if (filtered.length === 0) {
      const empty = document.createElement('div')
      empty.className = 'drawer-empty'
      empty.textContent = query
        ? t('没有匹配的批注内容。')
        : t('暂无批注。在页面上划选文字即可高亮摘录，或切换顶部「便签 / 框选 / 画笔」工具添加批注。')
      drawerContentEl.appendChild(empty)
      return
    }

    for (const ann of filtered) {
      const colorDef = ANNOTATION_COLORS[ann.color] ?? ANNOTATION_COLORS.yellow
      const card = document.createElement('div')
      card.className = 'annot-card'
      card.style.borderLeftColor = colorDef.hex

      const header = document.createElement('div')
      header.className = 'annot-card-header'
      const leftSpan = document.createElement('span')
      leftSpan.textContent = annotationKindLabel(ann.kind, language) + ' · ' + colorLabelFor(ann.color, language)
      const rightSpan = document.createElement('span')
      rightSpan.textContent = t('第 {0} 页', ann.page)
      header.append(leftSpan, rightSpan)
      card.appendChild(header)

      if (
        (ann.kind === 'highlight' || ann.kind === 'underline' || ann.kind === 'strikethrough') &&
        ann.quote.trim()
      ) {
        const quoteDiv = document.createElement('div')
        quoteDiv.className = 'annot-card-quote'
        quoteDiv.textContent = ann.quote.trim()
        card.appendChild(quoteDiv)
      }

      if (ann.comment.trim()) {
        const commentDiv = document.createElement('div')
        commentDiv.className = 'annot-card-comment md-content'
        commentDiv.appendChild(
          renderMarkdownToFragment(ann.comment.trim(), { onOpenLink: openExternalUrl })
        )
        card.appendChild(commentDiv)
      }

      if (ann.linkedMd?.relativePath) {
        const link = ann.linkedMd
        const chip = document.createElement('button')
        chip.type = 'button'
        chip.className = 'annot-md-chip'
        chip.textContent = `📄 ${link.relativePath}${link.heading ? ` · ${link.heading}` : ''}`
        chip.title = t('点击在 Orca 中打开 {0}', link.relativePath)
        chip.addEventListener('click', (e) => {
          e.stopPropagation()
          void openWorkspaceMdFile(link)
        })
        card.appendChild(chip)
      }

      const actions = document.createElement('div')
      actions.className = 'annot-card-actions'

      const copyMdBtn = document.createElement('button')
      copyMdBtn.type = 'button'
      copyMdBtn.className = 'mini-btn'
      copyMdBtn.textContent = t('复制 MD')
      copyMdBtn.addEventListener('click', (e) => {
        e.stopPropagation()
        if (docSummary) {
          copyTextWithGesture(formatAnnotationExcerptForMd(docSummary, ann, language))
          showToast(t('已复制 Markdown 引用片段'))
        }
      })

      const editBtn = document.createElement('button')
      editBtn.type = 'button'
      editBtn.className = 'mini-btn'
      editBtn.textContent = t('编辑')
      editBtn.addEventListener('click', (e) => {
        e.stopPropagation()
        openAnnotationModal(ann.id, false)
      })

      const delBtn = document.createElement('button')
      delBtn.type = 'button'
      delBtn.className = 'mini-btn danger'
      delBtn.textContent = t('删除')
      delBtn.addEventListener('click', async (e) => {
        e.stopPropagation()
        pushUndoSnapshot()
        annotations = annotations.filter((x) => x.id !== ann.id)
        await commitAnnotationsChange([ann.page])
      })

      actions.append(copyMdBtn, editBtn, delBtn)
      card.appendChild(actions)
      card.addEventListener('click', () => jumpToAnnotation(ann))
      drawerContentEl.appendChild(card)
    }
    return
  }

  if (bookmarks.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'drawer-empty'
    empty.textContent = t('暂无书签。点击工具栏「☆ 书签」或在上方输入备注快速添加。')
    drawerContentEl.appendChild(empty)
    return
  }

  for (const bm of [...bookmarks].sort((a, b) => a.page - b.page)) {
    const card = document.createElement('div')
    card.className = 'annot-card'
    card.style.borderLeftColor = '#3b82f6'

    const row = document.createElement('div')
    row.className = 'annot-card-header'
    const titleSpan = document.createElement('span')
    titleSpan.style.color = 'var(--pdf-fg)'
    titleSpan.style.fontWeight = '500'
    const page = t('第 {0} 页', bm.page)
    titleSpan.textContent = '★ ' + (bm.label || page)
    row.append(titleSpan)
    if (bm.label) {
      const pageSpan = document.createElement('span')
      pageSpan.textContent = page
      row.append(pageSpan)
    }

    const actions = document.createElement('div')
    actions.className = 'annot-card-actions'
    const delBtn = document.createElement('button')
    delBtn.type = 'button'
    delBtn.className = 'mini-btn danger'
    delBtn.textContent = t('移除')
    delBtn.addEventListener('click', async (e) => {
      e.stopPropagation()
      pushUndoSnapshot()
      bookmarks = bookmarks.filter((x) => x.id !== bm.id)
      updateProgressUI()
      renderDrawerContent()
      await saveRecords()
    })
    actions.appendChild(delBtn)

    card.append(row, actions)
    card.addEventListener('click', () => navigateTo(bm.page, 0, true))
    drawerContentEl.appendChild(card)
  }
}

function renderSearchResults(reveal = false): void {
  if (!drawerOpen || activeDrawerTab !== 'results') return
  const prevScroll = drawerContentEl.scrollTop
  drawerContentEl.replaceChildren()
  if (!searchMatches.length) {
    emptyDrawer(!inputSearch.value.trim() ? t('输入关键词，按页查看匹配段落。') :
      searchInProgress ? t('正在搜索…') : t('没有匹配的文字。扫描件可能缺少文字层。'))
    return
  }
  const fragment = document.createDocumentFragment()
  function more(start: number, label: string) {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'tb-btn'
    button.textContent = label
    button.onclick = () => {
      resultStart = start
      renderSearchResults()
      drawerContentEl.scrollTop = 0
    }
    fragment.appendChild(button)
  }
  if (resultStart > 0) more(resultStart - RESULTS_PER_PAGE, t('↑ 上一组匹配'))
  const end = Math.min(searchMatches.length, resultStart + RESULTS_PER_PAGE)
  let page = 0
  for (let i = resultStart; i < end; i++) {
    const hit = searchMatches[i]
    if (page !== hit.page) {
      page = hit.page
      const title = document.createElement('div')
      title.className = 'result-page'
      title.textContent = t('第 {0} 页 · {1} 处', page, hitsByPage.get(page)!.length)
      fragment.appendChild(title)
    }
    const text = pageTextIndexCache.get(page)!.displayText
    const button = document.createElement('button')
    button.className = 'result-match'
    button.type = 'button'
    button.dataset.match = String(i)
    const mark = document.createElement('mark')
    mark.textContent = text.slice(hit.start, hit.end)
    button.append((hit.start > 32 ? '…' : '') + text.slice(Math.max(0, hit.start - 32), hit.start),
      mark, text.slice(hit.end, hit.end + 44) + (hit.end + 44 < text.length ? '…' : ''))
    if (i === activeSearchIndex) button.setAttribute('aria-current', 'true')
    button.onclick = () => focusSearchMatch(i)
    fragment.appendChild(button)
  }
  if (end < searchMatches.length) more(end, t('下一组匹配 ↓'))
  drawerContentEl.appendChild(fragment)
  drawerContentEl.scrollTop = prevScroll
  if (reveal) drawerContentEl.querySelector('[aria-current]')?.scrollIntoView({ block: 'nearest' })
}

function resetSearch(): void {
  if (searchDebounce) clearTimeout(searchDebounce)
  searchDebounce = null
  searchSequence++
  for (const p of hitsByPage.keys()) pageSlots[p - 1]?.searchLayerEl.replaceChildren()
  hitsByPage.clear()
  searchMatches.length = 0
  failedSearchPages = 0
  resultStart = 0
  activeSearchIndex = -1
  searchInProgress = false
  searchStatusEl.textContent = t('输入关键词')
  btnSearchPrev.disabled = btnSearchNext.disabled = true
}

function updateSearchStatus(): void {
  const count = searchMatches.length
  const status = activeSearchIndex >= 0 ? (activeSearchIndex + 1) + ' / ' + count : t('{0} 个匹配', count)
  const skipped = failedSearchPages ? ' · ' + t('跳过 {0} 页', failedSearchPages) : ''
  searchStatusEl.textContent = (searchInProgress ? t('搜索中 · ') : '') + status + skipped
  btnSearchPrev.disabled = btnSearchNext.disabled = !count
}

async function runFullTextSearch(rawQuery: string): Promise<void> {
  resetSearch()
  const seq = searchSequence
  const query = rawQuery.trim()
  const doc = pdfDoc
  if (!query || !doc) {
    renderSearchResults()
    return
  }
  const startPage = currentPage
  searchInProgress = true
  updateSearchStatus()
  renderSearchResults()
  let lastUpdate = performance.now()
  for (let p = 1; p <= doc.numPages; p++) {
    if (seq !== searchSequence || pdfDoc !== doc) return
    let index = pageTextIndexCache.get(p)
    if (!index) {
      try {
        const page = await doc.getPage(p)
        const viewport = page.getViewport({ scale: 1, rotation: page.rotate || 0 })
        const content = await page.getTextContent()
        if (seq !== searchSequence || pdfDoc !== doc) return
        index = buildPageTextIndex(p, viewport, content)
        pageTextIndexCache.set(p, index)
      } catch {
        if (seq !== searchSequence || pdfDoc !== doc) return
        failedSearchPages++
        continue
      }
    }
    const hits = searchPageTextIndex(index, query)
    if (hits.length) {
      hitsByPage.set(p, hits)
      const first = searchMatches.length
      for (const hit of hits) searchMatches.push(hit)
      if (activeSearchIndex < 0 && p >= startPage) focusSearchMatch(first)
      else renderSearchHitsOnSlot(pageSlots[p - 1])
    }
    if (performance.now() - lastUpdate > 85) {
      updateSearchStatus()
      renderSearchResults()
      await new Promise<void>(resolve => setTimeout(resolve, 0))
      lastUpdate = performance.now()
    }
  }
  if (seq !== searchSequence || pdfDoc !== doc) return
  searchInProgress = false
  if (searchMatches.length && activeSearchIndex < 0) focusSearchMatch(0)
  else {
    updateSearchStatus()
    renderSearchResults()
  }
}

function focusSearchMatch(index: number): void {
  const match = searchMatches[index]
  if (!match) return
  const previous = searchMatches[activeSearchIndex]
  activeSearchIndex = index
  resultStart = Math.floor(index / RESULTS_PER_PAGE) * RESULTS_PER_PAGE
  if (previous && previous.page !== match.page) renderSearchHitsOnSlot(pageSlots[previous.page - 1])
  renderSearchHitsOnSlot(pageSlots[match.page - 1])
  updateSearchStatus()
  renderSearchResults(true)
  const vr = transformRect(match.rects[0], unrotatedToVisualPoint, extraRotation)
  navigateTo(match.page, Math.max(0, vr.y - 0.18))
}

function stepSearchMatch(delta: 1 | -1): void {
  if (!searchMatches.length) return
  focusSearchMatch((activeSearchIndex + delta + searchMatches.length) % searchMatches.length)
}

function setDrawer(open: boolean, tab: DrawerTab = activeDrawerTab): void {
  const resize = drawerOpen !== open
  drawerOpen = open
  activeDrawerTab = tab
  sideDrawerEl.hidden = !open
  btnToggleDrawer.classList.toggle('active', open)
  btnToggleDrawer.setAttribute('aria-expanded', String(open))
  btnShowResults.classList.toggle('active', open && tab === 'results')
  for (const b of document.querySelectorAll<HTMLButtonElement>('[data-drawer-tab]')) {
    b.classList.toggle('active', b.dataset.drawerTab === tab)
    b.setAttribute('role', 'tab')
    b.setAttribute('aria-selected', String(b.dataset.drawerTab === tab))
  }
  if (open) {
    drawerContentEl.scrollTop = 0
    renderDrawerContent()
  } else {
    thumbnails?.destroy()
    thumbnails = null
  }
  if ((resize && zoomMode !== 'custom') || zoomMode === 'fit-page') rebuildPageLayout(true)
}

btnToggleDrawer.onclick = () => setDrawer(!drawerOpen)
for (const tabBtn of document.querySelectorAll<HTMLButtonElement>('[data-drawer-tab]')) {
  tabBtn.onclick = () => {
    const tab = tabBtn.dataset.drawerTab as DrawerTab
    if (tab === 'results' && searchBarEl.hidden) openSearchBar()
    else setDrawer(true, tab)
  }
}

inputAnnotFilter.addEventListener('input', () => renderDrawerContent())

btnAddBookmarkDrawer.addEventListener('click', () => {
  const custom = inputBookmarkLabel.value
  inputBookmarkLabel.value = ''
  void toggleCurrentPageBookmark(custom)
})

inputBookmarkLabel.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault()
    btnAddBookmarkDrawer.click()
  }
})

btnPrevPage.addEventListener('click', () => {
  if (currentPage > 1) {
    navigateTo(currentPage - 1, 0, false)
  }
})

btnNextPage.addEventListener('click', () => {
  if (pdfDoc && currentPage < pdfDoc.numPages) {
    navigateTo(currentPage + 1, 0, false)
  }
})

inputPage.addEventListener('change', () => {
  const parsed = Number(inputPage.value)
  if (Number.isFinite(parsed) && pdfDoc) {
    navigateTo(clamp(parsed, 1, pdfDoc.numPages), 0, false)
  } else {
    inputPage.value = String(currentPage)
  }
})

btnBookmark.addEventListener('click', () => {
  void toggleCurrentPageBookmark()
})

for (const btn of document.querySelectorAll<HTMLButtonElement>('button[data-tool]')) {
  btn.addEventListener('mousedown', (e) => {
    const tool = btn.dataset.tool as ReaderTool
    if (
      pendingSelection &&
      (tool === 'highlight' || tool === 'underline' || tool === 'strikethrough')
    ) {
      // Keep current text selection alive so clicking toolbar Highlight/Underline/Strike applies immediately
      e.preventDefault()
    }
  })
  btn.addEventListener('click', () => {
    const tool = btn.dataset.tool as ReaderTool
    if (
      pendingSelection &&
      (tool === 'highlight' || tool === 'underline' || tool === 'strikethrough')
    ) {
      createTextMarkupFromDraft(pendingSelection, tool, activeColor, false)
      return
    }
    setActiveTool(tool)
  })
}

async function manualFlushAllSaves(showConfirmation = true): Promise<void> {
  if (!docSummary) {
    return
  }
  setSaveIndicator('saving')
  try {
    if (!await saveRecords()) return
    scheduleProgressSave(true)
    setSaveIndicator('saved')
    if (showConfirmation) {
      showToast(
        t('✓ 已保存 {0} 条批注、{1} 个书签与当前阅读进度（下次打开自动恢复）', annotations.length, bookmarks.length),
        docController && !docController.readOnly && annotations.length > 0 && !hasPendingPdfDiskSave
          ? {
              actionLabel: t('同时写回原 PDF'),
              onAction: () => actionBakePdf.click(),
              durationMs: 6000
            }
          : { durationMs: 3600 }
      )
    }
  } catch (err) {
    setSaveIndicator('error')
    showToast(t('保存失败：{0}', err instanceof Error ? err.message : String(err)))
  }
}

saveStatusPill.addEventListener('click', () => {
  void manualFlushAllSaves(true)
})

btnUndo.addEventListener('click', () => void performUndo())
btnRedo.addEventListener('click', () => void performRedo())

function adjustZoomByStep(direction: 1 | -1): void {
  const nextScale = clamp(Number((activeScale + direction * 0.15).toFixed(2)), 0.35, 3.5)
  zoomMode = 'custom'
  zoomScale = nextScale
  rebuildPageLayout(true)
  scheduleProgressSave()
}

btnZoomIn.addEventListener('click', () => adjustZoomByStep(1))
btnZoomOut.addEventListener('click', () => adjustZoomByStep(-1))

selectZoom.addEventListener('change', () => {
  const val = selectZoom.value
  if (val === 'fit-width' || val === 'fit-page') {
    zoomMode = val
  } else {
    zoomMode = 'custom'
    zoomScale = clamp(Number(val) || 1, 0.25, 4)
  }
  rebuildPageLayout(true)
  scheduleProgressSave()
})

btnRotate.addEventListener('click', () => {
  extraRotation = ((extraRotation + 90) % 360) as 0 | 90 | 180 | 270
  for (const slot of pageSlots) {
    const tmp = slot.baseWidth
    slot.baseWidth = slot.baseHeight
    slot.baseHeight = tmp
    releaseSlotCanvas(slot)
    renderAnnotationsOnSlot(slot)
    renderSearchHitsOnSlot(slot)
  }
  if (thumbnails) renderDrawerContent()
  rebuildPageLayout(true)
  scheduleProgressSave()
})

btnTheme.addEventListener('click', () => {
  const order: ReadingTheme[] = ['original', 'sepia', 'dark', 'auto']
  const nextIdx = (order.indexOf(readingThemeSetting) + 1) % order.length
  readingThemeSetting = order[nextIdx]
  applyReadingThemeUI()
  scheduleProgressSave()
})

function openSearchBar(): void {
  if (immersive) setImmersive(false)
  if (searchBarEl.hidden) {
    beforeSearch = { open: drawerOpen, tab: activeDrawerTab }
    resetSearch()
  }
  searchBarEl.hidden = false
  setDrawer(true, 'results')
  inputSearch.focus()
  inputSearch.select()
  if (inputSearch.value && !searchMatches.length && !searchInProgress) void runFullTextSearch(inputSearch.value)
}

function closeSearchBar(): void {
  searchBarEl.hidden = true
  resetSearch()
  if (beforeSearch && activeDrawerTab === 'results') setDrawer(beforeSearch.open, beforeSearch.tab)
  beforeSearch = null
  if (zoomMode === 'fit-page') rebuildPageLayout()
  viewportScrollEl.focus({ preventScroll: true })
}

btnShowResults.onclick = () => setDrawer(!drawerOpen || activeDrawerTab !== 'results', 'results')

btnToggleSearch.addEventListener('click', () => {
  if (searchBarEl.hidden) {
    openSearchBar()
  } else {
    closeSearchBar()
  }
})

btnSearchClose.addEventListener('click', closeSearchBar)

let searchDebounce: ReturnType<typeof setTimeout> | null = null
inputSearch.addEventListener('input', () => {
  resetSearch()
  searchInProgress = Boolean(inputSearch.value.trim())
  renderSearchResults()
  searchDebounce = setTimeout(() => {
    void runFullTextSearch(inputSearch.value)
  }, 220)
})

inputSearch.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault()
    if (searchDebounce) void runFullTextSearch(inputSearch.value)
    else stepSearchMatch(e.shiftKey ? -1 : 1)
  } else if (e.key === 'Escape') {
    e.preventDefault()
    closeSearchBar()
  }
})

btnSearchPrev.addEventListener('click', () => stepSearchMatch(-1))
btnSearchNext.addEventListener('click', () => stepSearchMatch(1))

btnExportMenu.addEventListener('click', (e) => {
  e.stopPropagation()
  exportMenuEl.hidden = !exportMenuEl.hidden
})

document.addEventListener('click', (e) => {
  if (
    !exportMenuEl.hidden &&
    !exportMenuEl.contains(e.target as Node) &&
    e.target !== btnExportMenu
  ) {
    exportMenuEl.hidden = true
  }
})

function safeDocFileStem(): string {
  const raw = docSummary?.customTitle || docSummary?.fileName || docSummary?.title || 'document'
  return raw.replace(/\.pdf$/i, '').replace(/[\\/:*?"<>|]+/g, '-')
}

actionBakePdf.addEventListener('click', async () => {
  exportMenuEl.hidden = true
  if (!docController || !docSummary || masterPdfBytes.byteLength === 0) {
    return
  }
  if (docController.readOnly) {
    showToast(t('当前标签页为只读视图，请使用「另存为带批注 PDF...」导出。'))
    return
  }
  try {
    if (!await saveRecords() || !savedData) return
    const baked = await bakeAnnotationsIntoPdf(masterPdfBytes, savedData.annotations,
      savedData.deletedAnnotationIds ?? [])
    const nextHash = await sha256HexFromBytes(baked)
    await registerBakedPdfHash(docSummary.docId, nextHash)
    await docController.applyPdfBytes(baked)
    masterPdfBytes = baked
    currentSha256 = nextHash
    hasPendingPdfDiskSave = true
    showToast(
      t('已将 {0} 条批注写入当前 PDF 标签页，按 Cmd/Ctrl+S 即可保存至原文件！', annotations.length),
      { durationMs: 6500 }
    )
  } catch (err) {
    showToast(t('写回 PDF 失败：{0}', err instanceof Error ? err.message : t('未知错误')))
  }
})

actionExportPdf.addEventListener('click', async () => {
  exportMenuEl.hidden = true
  if (!orca.files || masterPdfBytes.byteLength === 0) {
    showToast(t('当前客户端不支持文件另存为对话框。'))
    return
  }
  try {
    if (!await saveRecords() || !savedData) return
    const baked = await bakeAnnotationsIntoPdf(masterPdfBytes, savedData.annotations,
      savedData.deletedAnnotationIds ?? [])
    const copy = baked.slice()
    const res = await orca.files.saveAs({
      suggestedName: `${safeDocFileStem()}-annotated.pdf`,
      mimeType: 'application/pdf',
      data: copy.buffer
    })
    if (res.status === 'saved') {
      showToast(t('已成功导出带原生批注的 PDF 文件！'))
    }
  } catch (err) {
    showToast(t('导出 PDF 失败：{0}', err instanceof Error ? err.message : t('未知错误')))
  }
})

actionExportMd.addEventListener('click', async () => {
  exportMenuEl.hidden = true
  if (!docSummary) {
    return
  }
  const md = exportAnnotationsToMarkdown(docSummary, {
    docId: docSummary.docId,
    annotations,
    bookmarks
  }, language)
  if (orca.files) {
    const res = await orca.files.saveAs({
      suggestedName: `${safeDocFileStem()}-notes.md`,
      mimeType: 'text/markdown',
      data: md
    })
    if (res.status === 'saved') {
      showToast(t('已导出 Markdown 阅读笔记！'))
    }
  } else {
    copyTextWithGesture(md)
    showToast(t('已将 Markdown 阅读笔记复制到剪贴板！'))
  }
})

actionExportJson.addEventListener('click', async () => {
  exportMenuEl.hidden = true
  if (!docSummary || !orca.files) {
    return
  }
  const payload = JSON.stringify(
    {
      version: 1,
      exportedAt: new Date().toISOString(),
      summary: docSummary,
      bookmarks,
      annotations
    },
    null,
    2
  )
  const res = await orca.files.saveAs({
    suggestedName: `${safeDocFileStem()}.annotations.json`,
    mimeType: 'application/json',
    data: payload
  })
  if (res.status === 'saved') {
    showToast(t('已导出 .annotations.json 备份文件！'))
  }
})

actionImportJson.addEventListener('click', () => {
  exportMenuEl.hidden = true
  inputImportJson.value = ''
  inputImportJson.click()
})

const importDialog = $<HTMLDialogElement>('import-dialog')
let refreshImportDetails: (() => void) | undefined
inputImportJson.addEventListener('change', async () => {
  const file = inputImportJson.files?.[0]
  const doc = docSummary
  if (!file || !doc || importDialog.open) return
  try {
    const incoming = parseImportedAnnotationsJson(await file.text(), doc.totalPages, doc)
    if (docSummary?.docId !== doc.docId) return
    if (!incoming.annotations.length && !incoming.bookmarks.length) {
      throw new Error(t('未找到有效的批注或书签'))
    }
    const byId = new Map(annotations.map(a => [a.id, a]))
    const byPage = new Map(bookmarks.map(b => [b.page, b]))
    const annConflicts = incoming.annotations.filter(a => byId.has(a.id) && !equalRecords(a, byId.get(a.id)))
    const bmConflicts = incoming.bookmarks.filter(b => byPage.has(b.page) && !equalRecords(b, byPage.get(b.page)))
    const conflicts = [...annConflicts, ...bmConflicts]
    const pages = [...new Set(conflicts.map(c => c.page))]
    const newAnn = incoming.annotations.filter(a => !byId.has(a.id)).length
    const newBm = incoming.bookmarks.filter(b => !byPage.has(b.page)).length
    const overwrite = $<HTMLInputElement>('import-overwrite')
    overwrite.checked = false
    $('import-overwrite-row').hidden = !conflicts.length
    refreshImportDetails = () => {
      $('import-details').textContent = [
        incoming.verified ? t('已核对 PDF 指纹。') : t('旧备份缺少指纹，无法验证来源，请确认属于当前 PDF。'),
        t('目标文件：{0}', doc.fileName || doc.title),
        t('新增 {0} 条批注、{1} 个书签。跳过无效或重复项 {2} 个。', newAnn, newBm, incoming.skipped),
        conflicts.length ? t('冲突 {0} 项，涉及第 {1} 页。', conflicts.length,
          pages.slice(0, 15).join(language === 'en' ? ', ' : '、') + (pages.length > 15 ? '…' : '')) : '',
        t('合并后可使用撤销恢复批注与书签。')
      ].filter(Boolean).join('\n')
    }
    refreshImportDetails()
    importDialog.returnValue = ''
    const decision = new Promise<void>(resolve => importDialog.addEventListener('close', () => resolve(), { once: true }))
    try {
      importDialog.showModal()
      await decision
    } finally {
      refreshImportDetails = undefined
    }
    if (importDialog.returnValue !== 'merge' || docSummary?.docId !== doc.docId) return
    if (!equalRecords([...byId.values()], annotations) || !equalRecords([...byPage.values()], bookmarks)) {
      throw new Error(t('预览期间记录发生变化，请重新导入'))
    }
    for (const a of incoming.annotations) if (overwrite.checked || !byId.has(a.id)) byId.set(a.id, a)
    for (const b of incoming.bookmarks) if (overwrite.checked || !byPage.has(b.page)) byPage.set(b.page, b)
    if (!newAnn && !newBm && !(overwrite.checked && conflicts.length)) {
      showToast(t('没有需要合并的记录。'))
      return
    }
    pushUndoSnapshot()
    annotations = [...byId.values()]
    bookmarks = [...byPage.values()].sort((a, b) => a.page - b.page)
    redrawRecords()
    if (await saveRecords()) showToast(t('批注与书签已合并。'), {
      actionLabel: t('撤销'), onAction: () => void performUndo()
    })
  } catch (err) {
    showToast(t('导入失败：{0}', err instanceof Error ? err.message : String(err)))
  }
})

let scrollRaf = 0
viewportScrollEl.addEventListener(
  'scroll',
  () => {
    if (scrollRaf) {
      return
    }
    scrollRaf = requestAnimationFrame(() => {
      scrollRaf = 0
      updateReadingPositionFromScroll()
    })
  },
  { passive: true }
)

viewportScrollEl.addEventListener(
  'wheel',
  (e) => {
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault()
      zoomMode = 'custom'
      zoomScale = computeWheelZoomScale(activeScale, e.deltaY, e.deltaMode)
      rebuildPageLayout(true, 90)
      scheduleProgressSave()
    }
  },
  { passive: false }
)

let resizeTimer: ReturnType<typeof setTimeout> | null = null
window.addEventListener('resize', () => {
  if (zoomMode !== 'fit-width' && zoomMode !== 'fit-page') {
    return
  }
  if (resizeTimer) {
    clearTimeout(resizeTimer)
  }
  resizeTimer = setTimeout(() => {
    rebuildPageLayout(true)
  }, 140)
})

function setImmersive(enabled: boolean) {
  if (immersive === enabled) return
  immersive = enabled
  if (enabled) {
    if (!searchBarEl.hidden) closeSearchBar()
    exportMenuEl.hidden = true
    setActiveTool('select')
    thumbnails?.destroy()
    thumbnails = null
  } else if (document.fullscreenElement === shellEl) {
    void document.exitFullscreen().catch(() => undefined)
  }
  shellEl.classList.toggle('immersive', enabled)
  readingControls.hidden = !enabled
  if (!enabled && drawerOpen) renderDrawerContent()
  if (zoomMode !== 'custom') rebuildPageLayout(true)
  viewportScrollEl.focus({ preventScroll: true })
}

$('btn-immersive').onclick = () => setImmersive(true)
$('btn-exit-immersive').onclick = () => setImmersive(false)
btnFullscreen.hidden = !document.fullscreenEnabled
btnFullscreen.onclick = async () => {
  try {
    if (document.fullscreenElement === shellEl) await document.exitFullscreen()
    else await shellEl.requestFullscreen()
  } catch {
    showToast(t('当前宿主不支持全屏，可继续使用沉浸阅读。'))
  }
}
document.addEventListener('fullscreenchange', () => {
  btnFullscreen.textContent = document.fullscreenElement === shellEl ? t('退出全屏') : t('全屏')
})

document.addEventListener('keydown', (e) => {
  if (e.defaultPrevented || importDialog.open || e.isComposing) return
  const target = e.target as HTMLElement | null
  const inEditable =
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLSelectElement ||
    Boolean(target?.isContentEditable)

  const mod = e.metaKey || e.ctrlKey
  if (mod && e.key.toLowerCase() === 's') {
    if (!noteModalBackdrop.hidden) {
      e.preventDefault()
      void saveAndCloseAnnotationModal()
      return
    }
    if (hasPendingPdfDiskSave) {
      // Allow Orca's native Cmd/Ctrl+S save handler to persist the baked PDF bytes to disk.
      void manualFlushAllSaves(false)
      return
    }
    e.preventDefault()
    void manualFlushAllSaves(true)
    return
  }
  if (!noteModalBackdrop.hidden) return
  if (mod && e.key.toLowerCase() === 'f') {
    e.preventDefault()
    openSearchBar()
    return
  }

  if (!inEditable && e.altKey && !mod && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
    e.preventDefault()
    moveHistory(e.key === 'ArrowLeft' ? 'back' : 'forward')
    return
  }
  if (!inEditable && mod && e.key.toLowerCase() === 'z') {
    e.preventDefault()
    if (e.shiftKey) {
      void performRedo()
    } else {
      void performUndo()
    }
    return
  }

  if (!inEditable && mod && (e.key === '=' || e.key === '+')) {
    e.preventDefault()
    adjustZoomByStep(1)
    return
  }
  if (!inEditable && mod && e.key === '-') {
    e.preventDefault()
    adjustZoomByStep(-1)
    return
  }
  if (!inEditable && mod && e.key === '0') {
    e.preventDefault()
    zoomMode = 'fit-width'
    rebuildPageLayout(true)
    scheduleProgressSave()
    return
  }

  if (inEditable || mod || e.altKey) {
    return
  }

  if (e.key.toLowerCase() === 'i' && !e.repeat) {
    e.preventDefault()
    setImmersive(!immersive)
    return
  }
  if (e.key === 'Escape' && selectionPopoverEl.hidden) {
    if (immersive) { setImmersive(false); return }
    if (!searchBarEl.hidden) { closeSearchBar(); return }
  }
  if (immersive && e.key.toLowerCase() === 'b') {
    setImmersive(false)
    setDrawer(true)
    return
  }
  switch (e.key.toLowerCase()) {
    case 'v':
      setActiveTool('select')
      break
    case 'h':
      setActiveTool('highlight')
      break
    case 'u':
      setActiveTool('underline')
      break
    case 's':
      setActiveTool('strikethrough')
      break
    case 'n':
      setActiveTool('note')
      break
    case 'r':
      setActiveTool('area')
      break
    case 'p':
      setActiveTool('ink')
      break
    case 'b':
      btnToggleDrawer.click()
      break
    case 'm':
      void toggleCurrentPageBookmark()
      break
    case 'escape':
      if (!noteModalBackdrop.hidden) {
        btnModalCancel.click()
      } else if (!selectionPopoverEl.hidden) {
        hideSelectionPopover()
      } else if (activeTool !== 'select') {
        setActiveTool('select')
      }
      break
    case 'arrowleft': {
      const hasHorizOverflow = viewportScrollEl.scrollWidth > viewportScrollEl.clientWidth + 4
      if (!hasHorizOverflow && currentPage > 1) {
        e.preventDefault()
        navigateTo(currentPage - 1, 0, false)
      }
      break
    }
    case 'pageup':
      if (currentPage > 1) {
        e.preventDefault()
        navigateTo(currentPage - 1, 0, false)
      }
      break
    case 'arrowright': {
      const hasHorizOverflow = viewportScrollEl.scrollWidth > viewportScrollEl.clientWidth + 4
      if (!hasHorizOverflow && pdfDoc && currentPage < pdfDoc.numPages) {
        e.preventDefault()
        navigateTo(currentPage + 1, 0, false)
      }
      break
    }
    case 'pagedown':
      if (pdfDoc && currentPage < pdfDoc.numPages) {
        e.preventDefault()
        navigateTo(currentPage + 1, 0, false)
      }
      break
  }
})

passwordFormEl.addEventListener('submit', (e) => {
  e.preventDefault()
  const pwd = inputPdfPassword.value
  if (!pwd || masterPdfBytes.byteLength === 0) {
    return
  }
  passwordFormEl.hidden = true
  void loadPdfFromBytes(masterPdfBytes, isExternalReloadPending, pwd)
})

async function loadPdfFromBytes(
  bytes: Uint8Array,
  isExternalReload = false,
  password?: string
): Promise<void> {
  centerStateEl.hidden = false
  passwordFormEl.hidden = true
  centerStateTextEl.textContent = t('正在解析 PDF 文档…')
  if (saving) await saving
  if (progressSaveTimer) clearTimeout(progressSaveTimer)
  progressSaveTimer = null
  savedData = null
  docSummary = null
  refreshRequested = false
  jumpHistory = new JumpHistory()
  updateHistoryButtons()
  thumbnails?.destroy()
  thumbnails = null
  outlineItems = []
  collapsedChapters.clear()
  inputOutline.value = ''
  lastChapter = -1
  resetSearch()
  inputSearch.value = ''
  searchBarEl.hidden = true
  if (beforeSearch && activeDrawerTab === 'results') {
    drawerOpen = beforeSearch.open
    activeDrawerTab = beforeSearch.tab
    sideDrawerEl.hidden = !drawerOpen
  }
  beforeSearch = null
  if (drawerOpen) drawerContentEl.replaceChildren()
  isExternalReloadPending = isExternalReload
  hasPendingPdfDiskSave = false

  if (pageObserver) {
    pageObserver.disconnect()
    pageObserver = null
  }
  visiblePages.clear()
  pageTextIndexCache.clear()
  for (const slot of pageSlots) {
    releaseSlotCanvas(slot)
  }
  pageSlots = []
  pagesStageEl.replaceChildren()

  if (pdfDoc) {
    await pdfDoc.destroy().catch(() => undefined)
    pdfDoc = null
  }

  masterPdfBytes = bytes === masterPdfBytes ? bytes : bytes.slice()
  currentSha256 = await sha256HexFromBytes(masterPdfBytes)

  try {
    const settings = await orca.settings.get()
    updateLanguage(settings.language)
    centerStateTextEl.textContent = t('正在解析 PDF 文档…')
    if (typeof settings.defaultHighlightColor === 'string') {
      const c = settings.defaultHighlightColor as AnnotationColor
      if (COLOR_KEYS.includes(c)) {
        activeColor = c
      }
    }
    if (typeof settings.autoRestoreProgress === 'boolean') {
      autoRestoreEnabled = settings.autoRestoreProgress
    }
    if (typeof settings.readingTheme === 'string') {
      readingThemeSetting = settings.readingTheme as ReadingTheme
    }
  } catch {
    // Keep defaults if settings capability unavailable
  }
  refreshToolbarColorSwatches()

  // Strip Orca-managed /Annots from the in-memory display copy so PDF.js renders external
  // annotations normally while avoiding double-rendering Orca annotations on top of .annotation-layer.
  const displayPrep = await stripOrcaAnnotationsForDisplay(masterPdfBytes)
  const displayData =
    displayPrep.bytes === masterPdfBytes ? masterPdfBytes.slice() : displayPrep.bytes

  const loadingTask = getDocument({
    data: displayData,
    ...(password ? { password } : {}),
    cMapUrl: CMAP_URL,
    cMapPacked: true,
    standardFontDataUrl: STANDARD_FONT_URL,
    CMapReaderFactory: TextEncodedCMapReaderFactory,
    StandardFontDataFactory: TextEncodedStandardFontDataFactory,
    useWorkerFetch: false,
    isEvalSupported: false,
    verbosity: VerbosityLevel.ERRORS
  })

  let loadedDoc: PDFDocumentProxy
  try {
    loadedDoc = await loadingTask.promise
  } catch (err) {
    const pwdErr = err as { name?: string; code?: number }
    if (pwdErr?.name === 'PasswordException') {
      centerStateEl.hidden = false
      passwordFormEl.hidden = false
      centerStateTextEl.textContent =
        pwdErr.code === PasswordResponses.INCORRECT_PASSWORD
          ? t('密码不正确，请重新输入 PDF 打开密码：')
          : t('此 PDF 受密码保护，请输入打开密码：')
      inputPdfPassword.value = ''
      setTimeout(() => inputPdfPassword.focus(), 20)
      return
    }
    throw err
  }
  pdfDoc = loadedDoc

  const meta = await loadedDoc
    .getMetadata()
    .catch((): { info: PDFMetadataInfo; metadata: unknown } => ({ info: {}, metadata: null }))
  const resolved = await resolveOpenedPdf({
    locale: orca.locale,
    sha256: currentSha256,
    ...(displayPrep.embedded.length ? { embedded: displayPrep.embedded } : {}),
    pdfFingerprint: loadedDoc.fingerprints?.[0] || undefined,
    metadataTitle: meta.info?.Title,
    metadataAuthor: meta.info?.Author,
    totalPages: loadedDoc.numPages
  })

  docSummary = resolved.summary
  savedData = cleanJson(resolved.data)
  annotations = resolved.data.annotations
  bookmarks = resolved.data.bookmarks
  undoStack.length = 0
  redoStack.length = 0
  updateUndoRedoButtons()
  setSaveIndicator('saved')

  zoomMode = docSummary.zoomMode || 'fit-width'
  zoomScale = docSummary.zoomScale || 1
  extraRotation = docSummary.rotation || 0
  if (docSummary.readingTheme) {
    readingThemeSetting = docSummary.readingTheme
  }
  applyReadingThemeUI()

  const firstPage = await loadedDoc.getPage(1)
  const firstRot = ((firstPage.rotate || 0) + extraRotation) % 360
  const firstViewport = firstPage.getViewport({ scale: 1, rotation: firstRot })
  const defaultBaseW = firstViewport.width
  const defaultBaseH = firstViewport.height

  activeScale = computeTargetScale(defaultBaseW, defaultBaseH)
  syncZoomSelectUI()

  pageObserver = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        const el = entry.target as HTMLDivElement
        const pageNumber = Number(el.dataset.page)
        if (!pageNumber) {
          continue
        }
        if (entry.isIntersecting) {
          visiblePages.add(pageNumber)
          const slot = pageSlots[pageNumber - 1]
          if (slot) {
            void renderPageSlot(slot)
          }
        } else {
          visiblePages.delete(pageNumber)
        }
      }
    },
    {
      root: viewportScrollEl,
      rootMargin: '900px 0px'
    }
  )

  const frag = document.createDocumentFragment()
  for (let p = 1; p <= loadedDoc.numPages; p += 1) {
    const slotEl = document.createElement('div')
    slotEl.className = 'pdf-page-slot'
    slotEl.dataset.page = String(p)
    slotEl.style.width = `${Math.round(defaultBaseW * activeScale)}px`
    slotEl.style.height = `${Math.round(defaultBaseH * activeScale)}px`
    slotEl.style.setProperty('--scale-factor', String(activeScale))

    const searchLayerEl = document.createElement('div')
    searchLayerEl.className = 'search-hit-layer'

    const linkLayerEl = document.createElement('div')
    linkLayerEl.className = 'link-layer'

    const annotLayerEl = document.createElement('div')
    annotLayerEl.className = 'annotation-layer'

    const badge = document.createElement('span')
    badge.className = 'page-badge'
    badge.textContent = `${p} / ${loadedDoc.numPages}`

    slotEl.append(searchLayerEl, linkLayerEl, annotLayerEl, badge)
    frag.appendChild(slotEl)

    const slotState: PageSlotState = {
      pageNumber: p,
      baseWidth: defaultBaseW,
      baseHeight: defaultBaseH,
      slotEl,
      linkLayerEl,
      annotLayerEl,
      searchLayerEl,
      canvasEl: null,
      textLayerEl: null,
      renderTask: null,
      textLayerInstance: null,
      renderedKey: null
    }
    attachSlotInteractiveToolHandlers(slotState)
    renderAnnotationsOnSlot(slotState)
    pageSlots.push(slotState)
    pageObserver.observe(slotEl)
  }
  pagesStageEl.appendChild(frag)
  centerStateEl.hidden = true

  if (resolved.pendingJump) {
    const jump = resolved.pendingJump
    scrollToPagePosition(jump.page, jump.scrollRatio ?? 0, false)
    if (jump.annotationId) {
      const targetAnn = annotations.find((a) => a.id === jump.annotationId)
      if (targetAnn) {
        jumpToAnnotation(targetAnn, false)
      }
    }
  } else if (
    !isExternalReload &&
    autoRestoreEnabled &&
    (docSummary.currentPage > 1 || docSummary.scrollRatio > 0.04)
  ) {
    const savedPage = docSummary.currentPage
    const savedRatio = docSummary.scrollRatio
    scrollToPagePosition(savedPage, savedRatio, false)
    const pct = computeProgressPercent(docSummary)
    showToast(t('已自动恢复至上次阅读位置：第 {0} / {1} 页 ({2}%)', savedPage, loadedDoc.numPages, pct), {
      actionLabel: t('回到第 1 页'),
      onAction: () => navigateTo(1, 0, true)
    })
  } else {
    currentPage = 1
    currentScrollRatio = 0
    updateProgressUI()
  }

  setDrawer(drawerOpen)
  void loadPdfOutline(loadedDoc).then((items) => {
    if (pdfDoc !== loadedDoc) return
    outlineItems = items
    if (drawerOpen && activeDrawerTab === 'outline') {
      renderDrawerContent()
    }
  })
}

function updateLanguage(value: unknown): void {
  preference = languageSetting(value)
  selectLanguage.value = preference
  const next = resolveLanguage(preference, orca.locale)
  if (language === next) return
  applyLanguage(next)
  refreshImportDetails?.()
  toastBannerEl.hidden = true
  applyReadingThemeUI()
  for (const dot of shellEl.querySelectorAll<HTMLButtonElement>('.color-dot[data-color]')) {
    dot.title = colorLabelFor(dot.dataset.color as AnnotationColor, language)
    dot.setAttribute('aria-label', dot.title)
  }
  setSaveIndicator(saveStatusPill.classList.contains('error') ? 'error' : saving ? 'saving' : 'saved')
  btnFullscreen.textContent = document.fullscreenElement === shellEl ? t('退出全屏') : t('全屏')
  if (!passwordFormEl.hidden) centerStateTextEl.textContent = t('此 PDF 受密码保护，请输入打开密码：')
  if (!pdfDoc) return
  if (inputSearch.value.trim()) updateSearchStatus()
  else searchStatusEl.textContent = t('输入关键词')
  updateProgressUI()
  for (const slot of pageSlots) {
    if (slot.annotLayerEl.childElementCount) renderAnnotationsOnSlot(slot)
    for (const link of slot.linkLayerEl.querySelectorAll('a')) {
      link.title = link.getAttribute('href') === '#' ? t('跳转到文档内目标位置') : t('打开链接：{0}', link.href)
    }
  }
  if (drawerOpen && !immersive) renderDrawerContent()
  if (editingAnnotationId) {
    const ann = annotations.find(item => item.id === editingAnnotationId)
    if (ann) noteModalHeading.textContent = annotationKindLabel(ann.kind, language) + ' · ' + t('第 {0} 页', ann.page)
    btnToggleMdPicker.textContent = mdPickerPanel.hidden ? t('选择 MD ▾') : t('收起 MD ▴')
    if (selectMdHeading.options[0]) selectMdHeading.options[0].textContent = t('文件末尾')
    if (!mdPickerPanel.hidden) renderMdFilePickerList()
    if (modalMode === 'preview') setModalMode('preview')
  }
  if (zoomMode !== 'custom') rebuildPageLayout(true)
}

selectLanguage.onchange = async () => {
  const value = languageSetting(selectLanguage.value)
  try {
    await orca.settings.set('language', value)
    updateLanguage(value)
  } catch {
    selectLanguage.value = preference
    showToast(t('无法保存语言设置。'))
  }
}

async function boot(): Promise<void> {
  updateLanguage(await orca.settings.get('language').catch(() => 'auto'))
  orca.settings.onDidChange?.(async ({ key }) => {
    if (key === 'language') updateLanguage(await orca.settings.get(key))
  })
  orca.on('theme', () => {
    applyReadingThemeUI()
  })

  orca.on('editor.flush', async () => {
    if (saving) await saving
    hasPendingPdfDiskSave = false
  })

  if (orca.storage && typeof orca.storage.onDidChange === 'function') {
    orca.storage.onDidChange((change) => {
      if (!docSummary || change.key !== docStorageKey(docSummary.docId)) {
        return
      }
      refreshRequested = true
      void refreshRecords()
    })
  }

  if (orca.plugin && typeof orca.plugin.on === 'function') {
    orca.plugin.on('pdf.navigate', (payload) => {
      if (!docSummary) {
        return
      }
      if (
        (payload.docId && payload.docId !== docSummary.docId) ||
        (payload.sha256 &&
          payload.sha256 !== currentSha256 &&
          !docSummary.knownHashes.includes(payload.sha256))
      ) {
        return
      }
      if (payload.annotationId) {
        const target = annotations.find((a) => a.id === payload.annotationId)
        if (target) {
          jumpToAnnotation(target)
          return
        }
      }
      navigateTo(payload.page, payload.scrollRatio ?? 0, true)
    })
  }

  try {
    docController = await connectPdfBytesDocument()
    actionBakePdf.disabled = docController.readOnly
    await loadPdfFromBytes(docController.bytes, false)

    docController.onExternalBytes((nextBytes, nextReadOnly) => {
      actionBakePdf.disabled = nextReadOnly
      void sha256HexFromBytes(nextBytes).then((nextSha) => {
        if (nextSha !== currentSha256) {
          void loadPdfFromBytes(nextBytes, true)
        }
      })
    })
  } catch (err) {
    centerStateEl.hidden = false
    centerStateTextEl.textContent = t('无法打开此 PDF 文件：{0}', err instanceof Error ? err.message : String(err))
  }
}

void boot()

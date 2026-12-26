// Custom editor entry for .pdf files: virtualized PDF.js rendering, selectable text layer,
// 6 annotation tools (highlight, underline, strikethrough, sticky note, area box, freehand ink),
// undo/redo, outline/bookmarks/annotations drawer, full-text search, reading progress persistence,
// and native PDF /Annots write-back + Markdown/JSON export.
import {
  getDocument,
  GlobalWorkerOptions,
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
  computeProgressPercent,
  exportAnnotationsToMarkdown,
  type AnnotationColor,
  type AreaAnnotation,
  type DocSummary,
  type InkAnnotation,
  type NormalizedPoint,
  type NormalizedRect,
  type PdfAnnotation,
  type PdfBookmark,
  type PinNoteAnnotation,
  type ReaderTool,
  type ReadingTheme,
  type TextMarkupAnnotation,
  type ZoomMode
} from '../src/types'
import { bakeAnnotationsIntoPdf } from './pdf-bake'
import {
  TextEncodedCMapReaderFactory,
  TextEncodedStandardFontDataFactory
} from './pdf-assets'
import {
  connectPdfBytesDocument,
  persistDocAnnotations,
  persistReadingProgress,
  registerBakedPdfHash,
  resolveOpenedPdf,
  sha256HexFromBytes,
  type BytesEditorController
} from './sync'

GlobalWorkerOptions.workerSrc = new URL('../vendor/pdfjs/pdf.worker.mjs', import.meta.url).href
const CMAP_URL = new URL('../vendor/pdfjs/cmaps/', import.meta.url).href
const STANDARD_FONT_URL = new URL('../vendor/pdfjs/standard_fonts/', import.meta.url).href

interface PageSlotState {
  pageNumber: number
  baseWidth: number
  baseHeight: number
  slotEl: HTMLDivElement
  annotLayerEl: HTMLDivElement
  searchLayerEl: HTMLDivElement
  canvasEl: HTMLCanvasElement | null
  textLayerEl: HTMLDivElement | null
  renderTask: RenderTask | null
  textLayerInstance: TextLayer | null
  renderedKey: string | null
}

interface ResolvedOutlineItem {
  title: string
  page: number | null
  depth: number
}

interface SearchMatch {
  page: number
  rects: NormalizedRect[]
}

interface PendingSelectionDraft {
  page: number
  rects: NormalizedRect[]
  quote: string
}

const $ = <T extends HTMLElement>(id: string): T => {
  const el = document.getElementById(id)
  if (!el) {
    throw new Error(`Missing DOM element #${id}`)
  }
  return el as T
}

const shellEl = $<HTMLDivElement>('reader-shell')
const topProgressFillEl = $<HTMLDivElement>('top-progress-fill')
const btnToggleDrawer = $<HTMLButtonElement>('btn-toggle-drawer')
const btnPrevPage = $<HTMLButtonElement>('btn-prev-page')
const btnNextPage = $<HTMLButtonElement>('btn-next-page')
const inputPage = $<HTMLInputElement>('input-page')
const labelTotalPages = $<HTMLSpanElement>('label-total-pages')
const btnBookmark = $<HTMLButtonElement>('btn-bookmark')
const badgeProgress = $<HTMLSpanElement>('badge-progress')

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

const selectionPopoverEl = $<HTMLDivElement>('selection-popover')
const popoverColorsEl = $<HTMLDivElement>('popover-colors')
const popUnderlineBtn = $<HTMLButtonElement>('pop-underline')
const popStrikeBtn = $<HTMLButtonElement>('pop-strike')
const popNoteBtn = $<HTMLButtonElement>('pop-note')
const popCopyBtn = $<HTMLButtonElement>('pop-copy')

const noteModalBackdrop = $<HTMLDivElement>('note-modal-backdrop')
const noteModalHeading = $<HTMLSpanElement>('note-modal-heading')
const modalColorsEl = $<HTMLDivElement>('modal-colors')
const noteModalQuote = $<HTMLDivElement>('note-modal-quote')
const noteModalTextarea = $<HTMLTextAreaElement>('note-modal-textarea')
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
const undoStack: PdfAnnotation[][] = []
const redoStack: PdfAnnotation[][] = []

let pageSlots: PageSlotState[] = []
let pageObserver: IntersectionObserver | null = null
const visiblePages = new Set<number>()

let activeTool: ReaderTool = 'select'
let activeColor: AnnotationColor = 'yellow'
let zoomMode: ZoomMode = 'fit-width'
let zoomScale = 1
let activeScale = 1
let extraRotation: 0 | 90 | 180 | 270 = 0
let readingThemeSetting: ReadingTheme = 'original'
let autoRestoreEnabled = true

let currentPage = 1
let currentScrollRatio = 0
let drawerOpen = false
let activeDrawerTab: 'outline' | 'annotations' | 'bookmarks' = 'outline'
let outlineItems: ResolvedOutlineItem[] = []

let pendingSelection: PendingSelectionDraft | null = null
let editingAnnotationId: string | null = null
let editingModalColor: AnnotationColor = 'yellow'
let isNewlyCreatedModalAnnotation = false

let searchMatches: SearchMatch[] = []
let activeSearchIndex = -1
let searchSequence = 0

let suppressScrollTrackingUntil = 0
let progressSaveTimer: ReturnType<typeof setTimeout> | null = null
let lastInteractionAt = Date.now()
let accumulatedActiveSeconds = 0
let toastTimer: ReturnType<typeof setTimeout> | null = null

function makeId(prefix: string): string {
  const rand = Math.random().toString(36).slice(2, 9)
  return `${prefix}_${Date.now().toString(36)}_${rand}`
}

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val))
}

/** Transforms visual normalized point (at extraRotation) -> unrotated [0,1] page coordinates. */
function visualToUnrotatedPoint(pt: NormalizedPoint, rot: 0 | 90 | 180 | 270): NormalizedPoint {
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

/** Transforms unrotated [0,1] page point -> visual normalized point (at extraRotation). */
function unrotatedToVisualPoint(pt: NormalizedPoint, rot: 0 | 90 | 180 | 270): NormalizedPoint {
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

function transformRect(
  rect: NormalizedRect,
  mapFn: (pt: NormalizedPoint, rot: 0 | 90 | 180 | 270) => NormalizedPoint,
  rot: 0 | 90 | 180 | 270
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
    auto: '自动',
    original: '原色',
    sepia: '羊皮纸',
    dark: '深色'
  }
  btnTheme.textContent = labels[readingThemeSetting] ?? '原色'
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
    btn.title = def.label
    btn.setAttribute('aria-label', def.label)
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
    saveStatusPill.textContent = '⟳ 保存中…'
  } else if (state === 'error') {
    saveStatusPill.textContent = detail || '⚠ 保存失败（点击重试）'
  } else {
    saveStatusPill.textContent =
      annotations.length > 0 ? `✓ 已保存 (${annotations.length})` : '✓ 已自动保存'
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
  for (const btn of document.querySelectorAll<HTMLButtonElement>('[data-tool]')) {
    btn.classList.toggle('active', btn.dataset.tool === tool)
  }
  hideSelectionPopover()
}

function cloneAnnotations(list: readonly PdfAnnotation[]): PdfAnnotation[] {
  return JSON.parse(JSON.stringify(list)) as PdfAnnotation[]
}

function updateUndoRedoButtons(): void {
  btnUndo.disabled = undoStack.length === 0
  btnRedo.disabled = redoStack.length === 0
}

function pushUndoSnapshot(): void {
  undoStack.push(cloneAnnotations(annotations))
  if (undoStack.length > 40) {
    undoStack.shift()
  }
  redoStack.length = 0
  updateUndoRedoButtons()
}

async function commitAnnotationsChange(affectedPages?: Iterable<number>): Promise<boolean> {
  tabBtnAnnots.textContent = `批注 (${annotations.length})`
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
  setSaveIndicator('saving')
  try {
    const res = await persistDocAnnotations(docSummary.docId, annotations, undefined)
    if (res?.summary) {
      docSummary = res.summary
    }
    setSaveIndicator('saved')
    return true
  } catch (err) {
    setSaveIndicator('error')
    showToast(`批注保存失败：${err instanceof Error ? err.message : String(err)}`)
    return false
  }
}

async function performUndo(): Promise<void> {
  const prev = undoStack.pop()
  if (!prev) {
    return
  }
  redoStack.push(cloneAnnotations(annotations))
  annotations = prev
  updateUndoRedoButtons()
  await commitAnnotationsChange()
  showToast('已撤销上一步批注')
}

async function performRedo(): Promise<void> {
  const next = redoStack.pop()
  if (!next) {
    return
  }
  undoStack.push(cloneAnnotations(annotations))
  annotations = next
  updateUndoRedoButtons()
  await commitAnnotationsChange()
  showToast('已重做批注')
}

function updateProgressUI(): void {
  const total = pdfDoc?.numPages ?? 1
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
  btnBookmark.textContent = isBookmarked ? '★ 已签' : '☆ 书签'
  btnBookmark.classList.toggle('active', isBookmarked)
  tabBtnBookmarks.textContent = `书签 (${bookmarks.length})`
  tabBtnAnnots.textContent = `批注 (${annotations.length})`
}

function computeTargetScale(baseWidth: number, baseHeight: number): number {
  const availW = Math.max(240, viewportScrollEl.clientWidth - 44)
  const availH = Math.max(240, viewportScrollEl.clientHeight - 44)
  if (zoomMode === 'fit-width') {
    return clamp(availW / Math.max(1, baseWidth), 0.35, 3.5)
  }
  if (zoomMode === 'fit-page') {
    return clamp(
      Math.min(availW / Math.max(1, baseWidth), availH / Math.max(1, baseHeight)),
      0.3,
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

        if (ann.comment.trim()) {
          box.title = `${annotationKindLabel(ann.kind)}：${ann.comment.trim()}`
          if (idx === ann.rects.length - 1) {
            const dot = document.createElement('span')
            dot.className = 'annot-has-comment-dot'
            box.appendChild(dot)
          }
        } else {
          box.title = `${annotationKindLabel(ann.kind)}（点击添加备注或修改颜色）`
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
      pin.textContent = '✦'
      pin.title = ann.comment.trim() ? `便签：${ann.comment.trim()}` : '点击编辑便签'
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
      box.title = ann.comment.trim()
        ? `区域批注：${ann.comment.trim()}`
        : '区域框选（点击添加说明）'
      if (ann.comment.trim()) {
        const dot = document.createElement('span')
        dot.className = 'annot-has-comment-dot'
        box.appendChild(dot)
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
      path.setAttribute('stroke-width', String(Math.max(2, ann.strokeWidth * 2)))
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
  if (searchMatches.length === 0) {
    return
  }
  searchMatches.forEach((match, idx) => {
    if (match.page !== slot.pageNumber) {
      return
    }
    const isCurrent = idx === activeSearchIndex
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
      draftInkPath.setAttribute('stroke-width', '4')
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
        strokeWidth: 2,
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

function rebuildPageLayout(preserveFocalPosition = true): void {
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

  for (const pageNum of visiblePages) {
    const slot = pageSlots[pageNum - 1]
    if (slot) {
      void renderPageSlot(slot)
    }
  }
}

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

  suppressScrollTrackingUntil = Date.now() + 360
  currentPage = targetPage
  currentScrollRatio = clampedRatio
  updateProgressUI()

  viewportScrollEl.scrollTo({
    top: targetTop,
    behavior: smooth ? 'smooth' : 'auto'
  })
  void renderPageSlot(slot)
  scheduleProgressSave()
}

function flashAnnotationElement(annotationId: string): void {
  setTimeout(() => {
    const els = pagesStageEl.querySelectorAll<HTMLElement>(`[data-annot-id="${annotationId}"]`)
    els.forEach((el) => {
      el.classList.remove('annot-flash')
      void el.offsetWidth
      el.classList.add('annot-flash')
    })
  }, 140)
}

function jumpToAnnotation(ann: PdfAnnotation): void {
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
  scrollToPagePosition(ann.page, ratio, true)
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
  const docWithViewState = orca.document as unknown as {
    setViewState?: (view: unknown) => void
  }
  if (docWithViewState && typeof docWithViewState.setViewState === 'function') {
    try {
      docWithViewState.setViewState({
        page: currentPage,
        scrollRatio: currentScrollRatio,
        zoomMode,
        zoomScale,
        rotation: extraRotation
      })
    } catch {
      // Ignore view-state cap errors.
    }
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
    if (updated) {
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
    }, 320)
  }
}

setInterval(() => {
  if (pdfDoc && docSummary && Date.now() - lastInteractionAt < 45_000) {
    accumulatedActiveSeconds += 5
    if (accumulatedActiveSeconds >= 20) {
      scheduleProgressSave(true)
    }
  }
}, 5_000)

window.addEventListener('pagehide', () => {
  scheduleProgressSave(true)
})

function mergeClientRectsByLine(
  clientRects: DOMRectList,
  slotBounds: DOMRect
): NormalizedRect[] {
  const raw: { left: number; top: number; right: number; bottom: number }[] = []
  for (let i = 0; i < clientRects.length; i += 1) {
    const r = clientRects[i]
    if (r.width < 1.5 || r.height < 1.5) {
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

function hideSelectionPopover(): void {
  selectionPopoverEl.hidden = true
  pendingSelection = null
}

function createTextMarkupFromDraft(
  draft: PendingSelectionDraft,
  kind: 'highlight' | 'underline' | 'strikethrough',
  color: AnnotationColor,
  openCommentEditor = false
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
    openAnnotationModal(ann.id, true)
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
    const rects = mergeClientRectsByLine(range.getClientRects(), slotBounds)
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
    createTextMarkupFromDraft(pendingSelection, 'highlight', activeColor, true)
  }
})

popCopyBtn.addEventListener('mousedown', (e) => e.preventDefault())
popCopyBtn.addEventListener('click', () => {
  if (pendingSelection) {
    copyTextWithGesture(pendingSelection.quote)
    window.getSelection()?.removeAllRanges()
    hideSelectionPopover()
    showToast('已复制选中文字')
  }
})

function openAnnotationModal(annotId: string, newlyCreated: boolean): void {
  const ann = annotations.find((a) => a.id === annotId)
  if (!ann) {
    return
  }
  editingAnnotationId = annotId
  editingModalColor = ann.color
  isNewlyCreatedModalAnnotation = newlyCreated

  noteModalHeading.textContent = `${annotationKindLabel(ann.kind)} · 第 ${ann.page} 页`
  if (
    (ann.kind === 'highlight' || ann.kind === 'underline' || ann.kind === 'strikethrough') &&
    ann.quote.trim()
  ) {
    noteModalQuote.textContent = `“${ann.quote.trim()}”`
    noteModalQuote.hidden = false
  } else {
    noteModalQuote.hidden = true
  }

  const refreshModalSwatches = (): void => {
    renderColorSwatches(modalColorsEl, editingModalColor, (picked) => {
      editingModalColor = picked
      refreshModalSwatches()
    })
  }
  refreshModalSwatches()

  noteModalTextarea.value = ann.comment
  noteModalBackdrop.hidden = false
  setTimeout(() => noteModalTextarea.focus(), 20)
}

function closeAnnotationModal(): void {
  noteModalBackdrop.hidden = true
  editingAnnotationId = null
  isNewlyCreatedModalAnnotation = false
}

btnModalCancel.addEventListener('click', () => {
  if (isNewlyCreatedModalAnnotation && editingAnnotationId) {
    const ann = annotations.find((a) => a.id === editingAnnotationId)
    if (ann && ann.kind === 'note' && !ann.comment.trim() && !noteModalTextarea.value.trim()) {
      closeAnnotationModal()
      void performUndo()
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
  if (!isNewlyCreatedModalAnnotation) {
    pushUndoSnapshot()
  }
  const target = annotations[idx]
  target.comment = noteModalTextarea.value.trim()
  target.color = editingModalColor
  target.updatedAt = Date.now()
  const page = target.page
  closeAnnotationModal()
  const ok = await commitAnnotationsChange([page])
  if (ok) {
    showToast('✓ 批注笔记已自动保存', { durationMs: 2200 })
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
  await commitAnnotationsChange([page])
  showToast('已删除该批注')
})

noteModalTextarea.addEventListener('keydown', (e) => {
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
  // Clicking outside onto the PDF saves any typed note/color change (only removes a blank newly dropped pin).
  if (isNewlyCreatedModalAnnotation && editingAnnotationId) {
    const ann = annotations.find((a) => a.id === editingAnnotationId)
    if (ann && ann.kind === 'note' && !ann.comment.trim() && !noteModalTextarea.value.trim()) {
      closeAnnotationModal()
      void performUndo()
      return
    }
  }
  void saveAndCloseAnnotationModal()
})

async function toggleCurrentPageBookmark(customLabel?: string): Promise<void> {
  if (!docSummary) {
    return
  }
  const existingIdx = bookmarks.findIndex((b) => b.page === currentPage)
  if (existingIdx >= 0 && customLabel === undefined) {
    bookmarks.splice(existingIdx, 1)
    showToast(`已移除第 ${currentPage} 页书签`)
  } else {
    const label = customLabel?.trim() || `第 ${currentPage} 页`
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
    showToast(`已添加书签：${label}`)
  }
  updateProgressUI()
  if (drawerOpen && activeDrawerTab === 'bookmarks') {
    renderDrawerContent()
  }
  setSaveIndicator('saving')
  try {
    const res = await persistDocAnnotations(docSummary.docId, undefined, bookmarks)
    if (res?.summary) {
      docSummary = res.summary
    }
    setSaveIndicator('saved')
  } catch (err) {
    setSaveIndicator('error')
    showToast(`书签保存失败：${err instanceof Error ? err.message : String(err)}`)
  }
}

async function loadPdfOutline(doc: PDFDocumentProxy): Promise<ResolvedOutlineItem[]> {
  const raw = await doc.getOutline().catch(() => null)
  if (!raw || raw.length === 0) {
    return []
  }
  const items: ResolvedOutlineItem[] = []

  async function resolveDestPage(dest: string | unknown[] | null): Promise<number | null> {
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

  async function walk(nodes: OutlineNode[], depth: number): Promise<void> {
    for (const node of nodes) {
      const page = await resolveDestPage(node.dest)
      items.push({
        title: node.title?.trim() || '未命名章节',
        page,
        depth
      })
      if (node.items && node.items.length > 0 && depth < 5) {
        await walk(node.items, depth + 1)
      }
    }
  }

  await walk(raw, 0)
  return items
}

function renderDrawerContent(): void {
  drawerContentEl.replaceChildren()
  drawerFilterRow.hidden = activeDrawerTab !== 'annotations'
  drawerBookmarkRow.hidden = activeDrawerTab !== 'bookmarks'

  if (activeDrawerTab === 'outline') {
    if (outlineItems.length === 0) {
      const empty = document.createElement('div')
      empty.className = 'drawer-empty'
      empty.textContent = '此 PDF 未内置章节目录，可使用「书签」或「批注」快速定位。'
      drawerContentEl.appendChild(empty)
      return
    }
    for (const item of outlineItems) {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'outline-item'
      btn.style.paddingLeft = `${8 + item.depth * 14}px`
      const label = document.createElement('span')
      label.textContent = item.title
      label.style.overflow = 'hidden'
      label.style.textOverflow = 'ellipsis'
      label.style.whiteSpace = 'nowrap'
      btn.appendChild(label)
      if (item.page !== null) {
        const pg = document.createElement('span')
        pg.className = 'outline-page'
        pg.textContent = `p.${item.page}`
        btn.appendChild(pg)
        btn.addEventListener('click', () => scrollToPagePosition(item.page!, 0, true))
      }
      drawerContentEl.appendChild(btn)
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
          `p.${ann.page}`.includes(query)
        )
      })

    if (filtered.length === 0) {
      const empty = document.createElement('div')
      empty.className = 'drawer-empty'
      empty.textContent = query
        ? '没有匹配的批注内容。'
        : '暂无批注。在页面上划选文字即可高亮摘录，或切换顶部「便签 / 框选 / 画笔」工具添加批注。'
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
      leftSpan.textContent = `${annotationKindLabel(ann.kind)} · ${colorDef.label}`
      const rightSpan = document.createElement('span')
      rightSpan.textContent = `第 ${ann.page} 页`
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
        commentDiv.className = 'annot-card-comment'
        commentDiv.textContent = ann.comment.trim()
        card.appendChild(commentDiv)
      }

      const actions = document.createElement('div')
      actions.className = 'annot-card-actions'

      const editBtn = document.createElement('button')
      editBtn.type = 'button'
      editBtn.className = 'mini-btn'
      editBtn.textContent = '编辑'
      editBtn.addEventListener('click', (e) => {
        e.stopPropagation()
        openAnnotationModal(ann.id, false)
      })

      const delBtn = document.createElement('button')
      delBtn.type = 'button'
      delBtn.className = 'mini-btn danger'
      delBtn.textContent = '删除'
      delBtn.addEventListener('click', async (e) => {
        e.stopPropagation()
        pushUndoSnapshot()
        annotations = annotations.filter((x) => x.id !== ann.id)
        await commitAnnotationsChange([ann.page])
      })

      actions.append(editBtn, delBtn)
      card.appendChild(actions)
      card.addEventListener('click', () => jumpToAnnotation(ann))
      drawerContentEl.appendChild(card)
    }
    return
  }

  if (bookmarks.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'drawer-empty'
    empty.textContent = '暂无书签。点击工具栏「☆ 书签」或在上方输入备注快速添加。'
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
    titleSpan.textContent = `★ ${bm.label}`
    const pageSpan = document.createElement('span')
    pageSpan.textContent = `第 ${bm.page} 页`
    row.append(titleSpan, pageSpan)

    const actions = document.createElement('div')
    actions.className = 'annot-card-actions'
    const delBtn = document.createElement('button')
    delBtn.type = 'button'
    delBtn.className = 'mini-btn danger'
    delBtn.textContent = '移除'
    delBtn.addEventListener('click', async (e) => {
      e.stopPropagation()
      bookmarks = bookmarks.filter((x) => x.id !== bm.id)
      updateProgressUI()
      renderDrawerContent()
      if (docSummary) {
        await persistDocAnnotations(docSummary.docId, undefined, bookmarks)
        setSaveIndicator('saved')
      }
    })
    actions.appendChild(delBtn)

    card.append(row, actions)
    card.addEventListener('click', () => scrollToPagePosition(bm.page, 0, true))
    drawerContentEl.appendChild(card)
  }
}

async function runFullTextSearch(rawQuery: string): Promise<void> {
  const seq = ++searchSequence
  const query = rawQuery.trim().toLowerCase()
  searchMatches = []
  activeSearchIndex = -1
  for (const slot of pageSlots) {
    slot.searchLayerEl.replaceChildren()
  }

  if (!query || !pdfDoc) {
    searchStatusEl.textContent = '输入关键词'
    return
  }

  searchStatusEl.textContent = '搜索中…'
  const doc = pdfDoc

  for (let p = 1; p <= doc.numPages; p += 1) {
    if (seq !== searchSequence || pdfDoc !== doc) {
      return
    }
    const page = await doc.getPage(p)
    const unrotViewport = page.getViewport({ scale: 1, rotation: page.rotate || 0 })
    const textContent = await page.getTextContent()
    for (const item of textContent.items) {
      if (!('str' in item) || !item.str) {
        continue
      }
      const lower = item.str.toLowerCase()
      let idx = lower.indexOf(query)
      if (idx === -1) {
        continue
      }
      const tx = item.transform[4]
      const ty = item.transform[5]
      const fontH = Math.max(
        8,
        item.height || Math.hypot(item.transform[2], item.transform[3]) || 12
      )
      const itemW = Math.max(4, item.width || fontH * item.str.length * 0.5)
      const [vx1, vy1] = unrotViewport.convertToViewportPoint(tx, ty)
      const [vx2, vy2] = unrotViewport.convertToViewportPoint(tx + itemW, ty + fontH)
      const boxLeft = Math.min(vx1, vx2)
      const boxTop = Math.min(vy1, vy2)
      const boxW = Math.max(4, Math.abs(vx2 - vx1))
      const boxH = Math.max(6, Math.abs(vy2 - vy1))

      while (idx !== -1) {
        const startFrac = idx / Math.max(1, item.str.length)
        const lenFrac = Math.min(1 - startFrac, query.length / Math.max(1, item.str.length))
        const rect: NormalizedRect = {
          x: clamp((boxLeft + boxW * startFrac) / unrotViewport.width, 0, 1),
          y: clamp(boxTop / unrotViewport.height, 0, 1),
          w: clamp(Math.max(0.008, (boxW * lenFrac) / unrotViewport.width), 0.005, 1),
          h: clamp(Math.max(0.01, boxH / unrotViewport.height), 0.008, 1)
        }
        searchMatches.push({ page: p, rects: [rect] })
        idx = lower.indexOf(query, idx + query.length)
      }
    }
  }

  if (seq !== searchSequence) {
    return
  }

  if (searchMatches.length === 0) {
    searchStatusEl.textContent = '0 个匹配'
    return
  }

  const firstFromCurrent = searchMatches.findIndex((m) => m.page >= currentPage)
  activeSearchIndex = firstFromCurrent >= 0 ? firstFromCurrent : 0
  focusActiveSearchMatch()
}

function focusActiveSearchMatch(): void {
  if (searchMatches.length === 0 || activeSearchIndex < 0) {
    return
  }
  searchStatusEl.textContent = `${activeSearchIndex + 1} / ${searchMatches.length}`
  for (const slot of pageSlots) {
    renderSearchHitsOnSlot(slot)
  }
  const match = searchMatches[activeSearchIndex]
  const vr = transformRect(match.rects[0], unrotatedToVisualPoint, extraRotation)
  scrollToPagePosition(match.page, Math.max(0, vr.y - 0.18), true)
}

function stepSearchMatch(delta: 1 | -1): void {
  if (searchMatches.length === 0) {
    return
  }
  activeSearchIndex = (activeSearchIndex + delta + searchMatches.length) % searchMatches.length
  focusActiveSearchMatch()
}

btnToggleDrawer.addEventListener('click', () => {
  drawerOpen = !drawerOpen
  sideDrawerEl.hidden = !drawerOpen
  btnToggleDrawer.classList.toggle('active', drawerOpen)
  if (drawerOpen) {
    renderDrawerContent()
  }
  if (zoomMode === 'fit-width' || zoomMode === 'fit-page') {
    rebuildPageLayout(true)
  }
})

for (const tabBtn of document.querySelectorAll<HTMLButtonElement>('[data-drawer-tab]')) {
  tabBtn.addEventListener('click', () => {
    const nextTab = tabBtn.dataset.drawerTab as 'outline' | 'annotations' | 'bookmarks'
    activeDrawerTab = nextTab
    for (const b of document.querySelectorAll<HTMLButtonElement>('[data-drawer-tab]')) {
      b.classList.toggle('active', b.dataset.drawerTab === nextTab)
    }
    renderDrawerContent()
  })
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
    scrollToPagePosition(currentPage - 1, 0, false)
  }
})

btnNextPage.addEventListener('click', () => {
  if (pdfDoc && currentPage < pdfDoc.numPages) {
    scrollToPagePosition(currentPage + 1, 0, false)
  }
})

inputPage.addEventListener('change', () => {
  const parsed = Number(inputPage.value)
  if (Number.isFinite(parsed) && pdfDoc) {
    scrollToPagePosition(clamp(parsed, 1, pdfDoc.numPages), 0, false)
  } else {
    inputPage.value = String(currentPage)
  }
})

btnBookmark.addEventListener('click', () => {
  void toggleCurrentPageBookmark()
})

for (const btn of document.querySelectorAll<HTMLButtonElement>('[data-tool]')) {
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
    await persistDocAnnotations(docSummary.docId, annotations, bookmarks)
    scheduleProgressSave(true)
    setSaveIndicator('saved')
    if (showConfirmation) {
      showToast(
        `✓ 已保存 ${annotations.length} 条批注、${bookmarks.length} 个书签与当前阅读进度（下次打开自动恢复）`,
        docController && !docController.readOnly && annotations.length > 0
          ? {
              actionLabel: '同时写回原 PDF',
              onAction: () => actionBakePdf.click(),
              durationMs: 6000
            }
          : { durationMs: 3600 }
      )
    }
  } catch (err) {
    setSaveIndicator('error')
    showToast(`保存失败：${err instanceof Error ? err.message : String(err)}`)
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
  searchBarEl.hidden = false
  inputSearch.focus()
  inputSearch.select()
}

function closeSearchBar(): void {
  searchBarEl.hidden = true
  searchSequence += 1
  searchMatches = []
  activeSearchIndex = -1
  for (const slot of pageSlots) {
    slot.searchLayerEl.replaceChildren()
  }
}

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
  if (searchDebounce) {
    clearTimeout(searchDebounce)
  }
  searchDebounce = setTimeout(() => {
    void runFullTextSearch(inputSearch.value)
  }, 220)
})

inputSearch.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault()
    stepSearchMatch(e.shiftKey ? -1 : 1)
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
    showToast('当前标签页为只读视图，请使用「另存为带批注 PDF...」导出。')
    return
  }
  try {
    const baked = await bakeAnnotationsIntoPdf(masterPdfBytes, annotations)
    const nextHash = await sha256HexFromBytes(baked)
    await registerBakedPdfHash(docSummary.docId, nextHash)
    await docController.applyPdfBytes(baked)
    masterPdfBytes = baked
    currentSha256 = nextHash
    showToast(
      `已将 ${annotations.length} 条批注写入当前 PDF 标签页，按 Cmd/Ctrl+S 即可保存至原文件！`,
      { durationMs: 6500 }
    )
  } catch (err) {
    showToast(`写回 PDF 失败：${err instanceof Error ? err.message : '未知错误'}`)
  }
})

actionExportPdf.addEventListener('click', async () => {
  exportMenuEl.hidden = true
  if (!orca.files || masterPdfBytes.byteLength === 0) {
    showToast('当前客户端不支持文件另存为对话框。')
    return
  }
  try {
    const baked = await bakeAnnotationsIntoPdf(masterPdfBytes, annotations)
    const copy = baked.slice()
    const res = await orca.files.saveAs({
      suggestedName: `${safeDocFileStem()}-annotated.pdf`,
      mimeType: 'application/pdf',
      data: copy.buffer
    })
    if (res.status === 'saved') {
      showToast('已成功导出带原生批注的 PDF 文件！')
    }
  } catch (err) {
    showToast(`导出 PDF 失败：${err instanceof Error ? err.message : '未知错误'}`)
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
  })
  if (orca.files) {
    const res = await orca.files.saveAs({
      suggestedName: `${safeDocFileStem()}-notes.md`,
      mimeType: 'text/markdown',
      data: md
    })
    if (res.status === 'saved') {
      showToast('已导出 Markdown 阅读笔记！')
    }
  } else {
    copyTextWithGesture(md)
    showToast('已将 Markdown 阅读笔记复制到剪贴板！')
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
    showToast('已导出 .annotations.json 备份文件！')
  }
})

actionImportJson.addEventListener('click', () => {
  exportMenuEl.hidden = true
  inputImportJson.value = ''
  inputImportJson.click()
})

inputImportJson.addEventListener('change', async () => {
  const file = inputImportJson.files?.[0]
  if (!file || !docSummary) {
    return
  }
  try {
    const text = await file.text()
    const parsed = JSON.parse(text) as {
      annotations?: PdfAnnotation[]
      bookmarks?: PdfBookmark[]
    }
    const incomingAnnots = Array.isArray(parsed.annotations) ? parsed.annotations : []
    const incomingBookmarks = Array.isArray(parsed.bookmarks) ? parsed.bookmarks : []
    if (incomingAnnots.length === 0 && incomingBookmarks.length === 0) {
      showToast('所选 JSON 文件中未包含有效的批注或书签数据。')
      return
    }
    pushUndoSnapshot()
    const byId = new Map(annotations.map((a) => [a.id, a]))
    for (const item of incomingAnnots) {
      if (item && typeof item.id === 'string' && typeof item.page === 'number') {
        byId.set(item.id, item)
      }
    }
    annotations = [...byId.values()]

    const bmByPage = new Map(bookmarks.map((b) => [b.page, b]))
    for (const bm of incomingBookmarks) {
      if (bm && typeof bm.page === 'number') {
        bmByPage.set(bm.page, bm)
      }
    }
    bookmarks = [...bmByPage.values()].sort((a, b) => a.page - b.page)
    await persistDocAnnotations(docSummary.docId, annotations, bookmarks)
    await commitAnnotationsChange()
    updateProgressUI()
    showToast(`已导入合并 ${incomingAnnots.length} 条批注与 ${incomingBookmarks.length} 个书签！`)
  } catch {
    showToast('导入失败：JSON 格式无效。')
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
      adjustZoomByStep(e.deltaY < 0 ? 1 : -1)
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

document.addEventListener('keydown', (e) => {
  const target = e.target as HTMLElement | null
  const inEditable =
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLSelectElement ||
    Boolean(target?.isContentEditable)

  const mod = e.metaKey || e.ctrlKey
  if (mod && e.key.toLowerCase() === 's') {
    e.preventDefault()
    if (!noteModalBackdrop.hidden) {
      void saveAndCloseAnnotationModal()
    } else {
      void manualFlushAllSaves(true)
    }
    return
  }
  if (mod && e.key.toLowerCase() === 'f') {
    e.preventDefault()
    openSearchBar()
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
    case 'arrowleft':
    case 'pageup':
      if (currentPage > 1) {
        e.preventDefault()
        scrollToPagePosition(currentPage - 1, 0, false)
      }
      break
    case 'arrowright':
    case 'pagedown':
      if (pdfDoc && currentPage < pdfDoc.numPages) {
        e.preventDefault()
        scrollToPagePosition(currentPage + 1, 0, false)
      }
      break
  }
})

async function loadPdfFromBytes(bytes: Uint8Array, isExternalReload = false): Promise<void> {
  centerStateEl.hidden = false
  centerStateTextEl.textContent = '正在解析 PDF 文档…'

  if (pageObserver) {
    pageObserver.disconnect()
    pageObserver = null
  }
  visiblePages.clear()
  for (const slot of pageSlots) {
    releaseSlotCanvas(slot)
  }
  pageSlots = []
  pagesStageEl.replaceChildren()

  if (pdfDoc) {
    await pdfDoc.destroy().catch(() => undefined)
    pdfDoc = null
  }

  masterPdfBytes = bytes.slice()
  currentSha256 = await sha256HexFromBytes(masterPdfBytes)

  try {
    const settings = await orca.settings.get()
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

  const loadingTask = getDocument({
    data: masterPdfBytes.slice(),
    cMapUrl: CMAP_URL,
    cMapPacked: true,
    standardFontDataUrl: STANDARD_FONT_URL,
    CMapReaderFactory: TextEncodedCMapReaderFactory,
    StandardFontDataFactory: TextEncodedStandardFontDataFactory,
    useWorkerFetch: false,
    isEvalSupported: false,
    verbosity: VerbosityLevel.ERRORS
  })

  const loadedDoc = await loadingTask.promise
  pdfDoc = loadedDoc

  const meta = await loadedDoc
    .getMetadata()
    .catch((): { info: PDFMetadataInfo; metadata: unknown } => ({ info: {}, metadata: null }))
  const resolved = await resolveOpenedPdf({
    sha256: currentSha256,
    pdfFingerprint: loadedDoc.fingerprints?.[0] || undefined,
    metadataTitle: meta.info?.Title,
    metadataAuthor: meta.info?.Author,
    totalPages: loadedDoc.numPages
  })

  docSummary = resolved.summary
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

    const annotLayerEl = document.createElement('div')
    annotLayerEl.className = 'annotation-layer'

    const badge = document.createElement('span')
    badge.className = 'page-badge'
    badge.textContent = `${p} / ${loadedDoc.numPages}`

    slotEl.append(searchLayerEl, annotLayerEl, badge)
    frag.appendChild(slotEl)

    const slotState: PageSlotState = {
      pageNumber: p,
      baseWidth: defaultBaseW,
      baseHeight: defaultBaseH,
      slotEl,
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

  const docWithViewState = orca.document as unknown as {
    getViewState?: () => { page?: number; scrollRatio?: number } | null
  }
  const ephemeralView =
    typeof docWithViewState?.getViewState === 'function' ? docWithViewState.getViewState() : null

  if (resolved.pendingJump) {
    const jump = resolved.pendingJump
    scrollToPagePosition(jump.page, jump.scrollRatio ?? 0, false)
    if (jump.annotationId) {
      const targetAnn = annotations.find((a) => a.id === jump.annotationId)
      if (targetAnn) {
        jumpToAnnotation(targetAnn)
      }
    }
  } else if (ephemeralView && typeof ephemeralView.page === 'number') {
    scrollToPagePosition(ephemeralView.page, ephemeralView.scrollRatio ?? 0, false)
  } else if (
    !isExternalReload &&
    autoRestoreEnabled &&
    (docSummary.currentPage > 1 || docSummary.scrollRatio > 0.04)
  ) {
    const savedPage = docSummary.currentPage
    const savedRatio = docSummary.scrollRatio
    scrollToPagePosition(savedPage, savedRatio, false)
    const pct = computeProgressPercent(docSummary)
    showToast(`已自动恢复至上次阅读位置：第 ${savedPage} / ${loadedDoc.numPages} 页 (${pct}%)`, {
      actionLabel: '回到第 1 页',
      onAction: () => scrollToPagePosition(1, 0, true)
    })
  } else {
    currentPage = 1
    currentScrollRatio = 0
    updateProgressUI()
  }

  void loadPdfOutline(loadedDoc).then((items) => {
    outlineItems = items
    if (drawerOpen && activeDrawerTab === 'outline') {
      renderDrawerContent()
    }
  })
}

async function boot(): Promise<void> {
  orca.on('theme', () => {
    applyReadingThemeUI()
  })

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
      scrollToPagePosition(payload.page, payload.scrollRatio ?? 0, true)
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
    centerStateTextEl.textContent = `无法打开此 PDF 文件：${err instanceof Error ? err.message : String(err)}`
  }
}

void boot()

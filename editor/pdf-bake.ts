import { t } from './locale'
// Idempotently writes plugin annotations as standard ISO 32000 PDF /Annots dictionaries
// (/Highlight, /Underline, /StrikeOut, /Text, /Square, /Ink) with full support for intrinsic
// page /Rotate and CropBox origins, plus in-memory stripping so PDF.js never double-renders
// Orca-managed annotations over the interactive annotation layer.
import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFHexString,
  PDFName,
  PDFNumber,
  PDFString
} from '../vendor/pdflib/pdf-lib.mjs'
import {
  ANNOTATION_COLORS,
  type NormalizedPoint,
  type NormalizedRect,
  type PdfAnnotation
} from '../src/types'
import { sanitizeAnnotation } from './validate'
import { clamp, containsAsciiSequence, normalizeRotation, unrotatedToVisualPoint, type PageRotation } from './coords'

const ORCA_ANNOT_PREFIX = 'orca:'

interface PageBox {
  x: number
  y: number
  width: number
  height: number
  rotation: PageRotation
}

function getPageBox(page: import('../vendor/pdflib/pdf-lib.mjs').PDFPage): PageBox {
  const crop = page.getCropBox()
  const fallback = page.getSize()
  const width = crop && crop.width > 0 ? crop.width : fallback.width
  const height = crop && crop.height > 0 ? crop.height : fallback.height
  const x = crop && Number.isFinite(crop.x) ? crop.x : 0
  const y = crop && Number.isFinite(crop.y) ? crop.y : 0
  const rotation = normalizeRotation(page.getRotation()?.angle ?? 0)
  return { x, y, width, height, rotation }
}

function round2(value: number): number {
  return Number(value.toFixed(2))
}

/**
 * Maps a normalized point `(u, v)` in visual page coordinates (already taking intrinsic `/Rotate`
 * into account, with `(0, 0)` at top-left and `(1, 1)` at bottom-right) into PDF user space.
 */
function visualNormToPdfPoint(pt: NormalizedPoint, box: PageBox): [number, number] {
  const u = clamp(pt.x, 0, 1)
  const v = clamp(pt.y, 0, 1)
  let px: number
  let py: number
  switch (box.rotation) {
    case 90:
      px = box.x + v * box.width
      py = box.y + u * box.height
      break
    case 180:
      px = box.x + (1 - u) * box.width
      py = box.y + v * box.height
      break
    case 270:
      px = box.x + (1 - v) * box.width
      py = box.y + (1 - u) * box.height
      break
    default:
      px = box.x + u * box.width
      py = box.y + (1 - v) * box.height
      break
  }
  return [round2(px), round2(py)]
}

function visualNormRectToPdfQuadAndBounds(
  rect: NormalizedRect,
  box: PageBox
): {
  bounds: [number, number, number, number]
  quad: [number, number, number, number, number, number, number, number]
} {
  const x = clamp(rect.x, 0, 1)
  const y = clamp(rect.y, 0, 1)
  const w = Math.max(0.002, Math.min(1 - x, rect.w))
  const h = Math.max(0.002, Math.min(1 - y, rect.h))

  const tl = visualNormToPdfPoint({ x, y }, box)
  const tr = visualNormToPdfPoint({ x: x + w, y }, box)
  const bl = visualNormToPdfPoint({ x, y: y + h }, box)
  const br = visualNormToPdfPoint({ x: x + w, y: y + h }, box)

  const xs = [tl[0], tr[0], bl[0], br[0]]
  const ys = [tl[1], tr[1], bl[1], br[1]]
  return {
    bounds: [
      round2(Math.min(...xs)),
      round2(Math.min(...ys)),
      round2(Math.max(...xs)),
      round2(Math.max(...ys))
    ],
    // Standard Acrobat/Preview QuadPoints vertex order: top-left, top-right, bottom-left, bottom-right
    quad: [tl[0], tl[1], tr[0], tr[1], bl[0], bl[1], br[0], br[1]]
  }
}

function readPdfStringText(obj: unknown): string | null {
  if (obj instanceof PDFString || obj instanceof PDFHexString) {
    try {
      return obj.decodeText()
    } catch {
      return null
    }
  }
  return null
}

// Read the standard PDF fields as well as optional Orca metadata. v1.2.0
// wrote only the standard fields, so recovery cannot depend on the new keys.
function readEmbedded(
  item: PDFDict, id: string, page: number, box: PageBox
): PdfAnnotation | null {
  const field = (name: string) => item.lookup(PDFName.of(name))
  const nums = (v: unknown) => v instanceof PDFArray
    ? v.asArray().map(n => n instanceof PDFNumber ? n.asNumber() : NaN) : []
  const point = (x: number, y: number) => unrotatedToVisualPoint({
    x: (x - box.x) / box.width, y: 1 - (y - box.y) / box.height
  }, box.rotation)
  const rect = (values: number[]) => {
    const points = []
    for (let i = 0; i < values.length; i += 2) points.push(point(values[i], values[i + 1]))
    const xs = points.map(p => p.x)
    const ys = points.map(p => p.y)
    const x = Math.min(...xs), y = Math.min(...ys)
    return { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y }
  }
  const rgb = nums(field('C'))
  const color = Object.entries(ANNOTATION_COLORS).find(([, def]) =>
    def.rgb.every((v, i) => Math.abs(rgb[i] - v) < 0.01)
  )?.[0]
  const subtype = field('Subtype')
  if (!(subtype instanceof PDFName)) return null
  const name = subtype.asString()
  const created = field('OrcaCreated')
  const updated = field('OrcaUpdated')
  const base = {
    id, page, color, comment: readPdfStringText(field('Contents')) ?? '',
    createdAt: created instanceof PDFNumber ? created.asNumber() : 0,
    updatedAt: updated instanceof PDFNumber ? updated.asNumber() : 0
  }
  const bounds = nums(field('Rect'))
  if (bounds.length !== 4 || !bounds.every(Number.isFinite)) return null
  if (name === '/Text') {
    const anchor = nums(field('OrcaPoint'))
    const pin = anchor.length === 2 ? { x: anchor[0], y: anchor[1] }
      : point((bounds[0] + bounds[2]) / 2, (bounds[1] + bounds[3]) / 2)
    return sanitizeAnnotation({ ...base, point: pin, kind: 'note' }, 0)
  }
  if (name === '/Square') {
    return sanitizeAnnotation({ ...base, rect: rect(bounds), kind: 'area' }, 0)
  }
  if (name === '/Ink') {
    const strokes = field('InkList')
    if (!(strokes instanceof PDFArray) || strokes.size() !== 1) return null
    const pairs = nums(strokes.get(0))
    if (pairs.length % 2 || !pairs.every(Number.isFinite)) return null
    const points = []
    for (let i = 0; i < pairs.length; i += 2) points.push(point(pairs[i], pairs[i + 1]))
    const bs = field('BS')
    const width = bs instanceof PDFDict ? bs.lookup(PDFName.of('W')) : null
    const strokeWidth = width instanceof PDFNumber ? width.asNumber() : 2
    return sanitizeAnnotation({ ...base, points, strokeWidth, kind: 'ink' }, 0)
  }
  if (!['/Highlight', '/Underline', '/StrikeOut'].includes(name)) return null
  const quads = nums(field('QuadPoints'))
  if (!quads.length || quads.length % 8 || !quads.every(Number.isFinite)) return null
  const rects = []
  for (let i = 0; i < quads.length; i += 8) rects.push(rect(quads.slice(i, i + 8)))
  return sanitizeAnnotation({
    ...base, rects, quote: readPdfStringText(field('OrcaQuote')) ?? '',
    kind: name === '/Highlight' ? 'highlight' : name === '/Underline' ? 'underline' : 'strikethrough'
  }, 0)
}

// Never remove third-party, malformed or unsupported entries from the PDF.
function extractOrcaAnnots(pdfDoc: PDFDocument, replace?: Set<string>): PdfAnnotation[] {
  const recovered: PdfAnnotation[] = []
  const seen = new Set<string>()
  for (const [index, page] of pdfDoc.getPages().entries()) {
    const entries = page.node.lookup(PDFName.of('Annots'))
    if (!(entries instanceof PDFArray)) continue
    const remove: number[] = []
    for (let i = 0; i < entries.size(); i++) {
      const item = pdfDoc.context.lookup(entries.get(i))
      if (!(item instanceof PDFDict)) continue
      const nm = readPdfStringText(item.lookup(PDFName.of('NM')))
      if (!nm?.startsWith(ORCA_ANNOT_PREFIX)) continue
      const id = nm.slice(ORCA_ANNOT_PREFIX.length)
      if (!id || seen.has(id) || (replace && !replace.has(id))) continue
      const ann = readEmbedded(item, id, index + 1, getPageBox(page))
      if (!ann || ann.id !== id) continue
      seen.add(id)
      recovered.push(ann)
      remove.push(i)
    }
    for (const i of remove.reverse()) entries.remove(i)
  }
  return recovered
}

export async function stripOrcaAnnotationsForDisplay(sourceBytes: Uint8Array) {
  const unchanged = { bytes: sourceBytes, strippedCount: 0, embedded: [] as PdfAnnotation[] }
  if (!containsAsciiSequence(sourceBytes, ORCA_ANNOT_PREFIX)) return unchanged
  try {
    const pdfDoc = await PDFDocument.load(sourceBytes, { ignoreEncryption: true, updateMetadata: false })
    if (pdfDoc.isEncrypted) return unchanged
    const embedded = extractOrcaAnnots(pdfDoc)
    if (!embedded.length) return unchanged
    const bytes = await pdfDoc.save({ useObjectStreams: false })
    return { bytes, strippedCount: embedded.length, embedded }
  } catch {
    return unchanged
  }
}

export async function bakeAnnotationsIntoPdf(
  sourceBytes: Uint8Array | ArrayBuffer,
  annotations: readonly PdfAnnotation[],
  deletedIds?: readonly string[]
): Promise<Uint8Array> {
  const input =
    sourceBytes instanceof Uint8Array ? sourceBytes : new Uint8Array(sourceBytes)
  const pdfDoc = await PDFDocument.load(input, {
    ignoreEncryption: true,
    updateMetadata: false
  })
  if (pdfDoc.isEncrypted) {
    throw new Error(t('该 PDF 文件受加密保护，暂不支持直接写回原生批注；你的批注已安全保存在插件本地存储中。'))
  }

  const pages = pdfDoc.getPages()
  const context = pdfDoc.context
  const annotsKey = PDFName.of('Annots')

  // Step 1: Strip existing Orca-managed /Annots (identified by /NM starting with "orca:")
  // so re-baking never duplicates or leaves stale deleted annotations.
  extractOrcaAnnots(pdfDoc, deletedIds
    ? new Set([...annotations.map(ann => ann.id), ...deletedIds])
    : undefined)

  // Step 2: Write current annotations as standard PDF /Annots with full rotation & CropBox support.
  const nowPdfDate = PDFString.fromDate(new Date())

  for (const ann of annotations) {
    const pageIndex = ann.page - 1
    if (pageIndex < 0 || pageIndex >= pages.length) {
      continue
    }
    const page = pages[pageIndex]
    const box = getPageBox(page)
    const colorDef = ANNOTATION_COLORS[ann.color] ?? ANNOTATION_COLORS.yellow
    const [r, g, b] = colorDef.rgb

    let pageAnnots = page.node.lookup(annotsKey)
    if (!(pageAnnots instanceof PDFArray)) {
      const created = context.obj([]) as PDFArray
      page.node.set(annotsKey, created)
      pageAnnots = created
    }

    const commonEntries: Record<string, unknown> = {
      Type: 'Annot',
      NM: PDFString.of(`${ORCA_ANNOT_PREFIX}${ann.id}`),
      C: [r, g, b],
      OrcaCreated: ann.createdAt,
      OrcaUpdated: ann.updatedAt,
      ...('quote' in ann ? { OrcaQuote: PDFHexString.fromText(ann.quote) } : {}),
      F: 4, // Print flag so annotations render consistently across viewers
      M: nowPdfDate,
      T: PDFHexString.fromText('Orca PDF Reader')
    }

    if (ann.comment.trim()) {
      commonEntries.Contents = PDFHexString.fromText(ann.comment.trim())
    }

    let annotDictObj: PDFObject | null = null

    if (
      ann.kind === 'highlight' ||
      ann.kind === 'underline' ||
      ann.kind === 'strikethrough'
    ) {
      if (ann.rects.length === 0) {
        continue
      }
      const subtype =
        ann.kind === 'highlight'
          ? 'Highlight'
          : ann.kind === 'underline'
            ? 'Underline'
            : 'StrikeOut'

      let minX = Infinity
      let minY = Infinity
      let maxX = -Infinity
      let maxY = -Infinity
      const quadPoints: number[] = []

      for (const rect of ann.rects) {
        const { bounds, quad } = visualNormRectToPdfQuadAndBounds(rect, box)
        minX = Math.min(minX, bounds[0])
        minY = Math.min(minY, bounds[1])
        maxX = Math.max(maxX, bounds[2])
        maxY = Math.max(maxY, bounds[3])
        quadPoints.push(...quad)
      }

      annotDictObj = context.obj({
        ...commonEntries,
        Subtype: subtype,
        Rect: [round2(minX), round2(minY), round2(maxX), round2(maxY)],
        QuadPoints: quadPoints,
        CA: PDFNumber.of(ann.kind === 'highlight' ? 0.42 : 0.9)
      })
    } else if (ann.kind === 'note') {
      const [px, py] = visualNormToPdfPoint(ann.point, box)
      const iconSize = 20
      const llx = clamp(px - iconSize / 2, box.x, box.x + Math.max(0, box.width - iconSize))
      const lly = clamp(py - iconSize / 2, box.y, box.y + Math.max(0, box.height - iconSize))
      annotDictObj = context.obj({
        ...commonEntries,
        Subtype: 'Text',
        Name: 'Comment',
        Open: false,
        OrcaPoint: [ann.point.x, ann.point.y],
        Contents: PDFHexString.fromText(ann.comment.trim()),
        Rect: [round2(llx), round2(lly), round2(llx + iconSize), round2(lly + iconSize)]
      })
    } else if (ann.kind === 'area') {
      const { bounds } = visualNormRectToPdfQuadAndBounds(ann.rect, box)
      annotDictObj = context.obj({
        ...commonEntries,
        Subtype: 'Square',
        Rect: bounds,
        IC: [r, g, b],
        CA: PDFNumber.of(0.28),
        BS: { Type: 'Border', W: 2 }
      })
    } else if (ann.kind === 'ink') {
      if (ann.points.length < 2) {
        continue
      }
      let minX = Infinity
      let minY = Infinity
      let maxX = -Infinity
      let maxY = -Infinity
      const flatPoints: number[] = []

      for (const pt of ann.points) {
        const [px, py] = visualNormToPdfPoint(pt, box)
        minX = Math.min(minX, px)
        minY = Math.min(minY, py)
        maxX = Math.max(maxX, px)
        maxY = Math.max(maxY, py)
        flatPoints.push(px, py)
      }
      const pad = Math.max(4, ann.strokeWidth * 2)
      annotDictObj = context.obj({
        ...commonEntries,
        Subtype: 'Ink',
        Rect: [
          round2(Math.max(box.x, minX - pad)),
          round2(Math.max(box.y, minY - pad)),
          round2(Math.min(box.x + box.width, maxX + pad)),
          round2(Math.min(box.y + box.height, maxY + pad))
        ],
        InkList: [flatPoints],
        CA: PDFNumber.of(0.88),
        BS: { Type: 'Border', W: Math.max(1, ann.strokeWidth) }
      })
    }

    if (annotDictObj) {
      const ref = context.register(annotDictObj)
      ;(pageAnnots as PDFArray).push(ref)
    }
  }

  return pdfDoc.save({ useObjectStreams: false })
}

type PDFObject = import('../vendor/pdflib/pdf-lib.mjs').PDFObject

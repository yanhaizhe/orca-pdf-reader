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
import { clamp, containsAsciiSequence, normalizeRotation, type PageRotation } from './coords'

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

function stripOrcaAnnotsInDoc(pdfDoc: PDFDocument): number {
  const pages = pdfDoc.getPages()
  const context = pdfDoc.context
  const annotsKey = PDFName.of('Annots')
  const nmKey = PDFName.of('NM')
  let removedCount = 0

  for (const page of pages) {
    const rawAnnots = page.node.lookup(annotsKey)
    if (rawAnnots instanceof PDFArray) {
      for (let i = rawAnnots.size() - 1; i >= 0; i -= 1) {
        const item = context.lookup(rawAnnots.get(i))
        if (item instanceof PDFDict) {
          const nmVal = readPdfStringText(context.lookup(item.get(nmKey)))
          if (nmVal && nmVal.startsWith(ORCA_ANNOT_PREFIX)) {
            rawAnnots.remove(i)
            removedCount += 1
          }
        }
      }
    }
  }
  return removedCount
}

/**
 * Strips Orca-managed `/Annots` (NM starting with `"orca:"`) from an in-memory PDF copy used for
 * PDF.js canvas rendering, preventing double-rendering while keeping external annotations visible.
 */
export async function stripOrcaAnnotationsForDisplay(
  sourceBytes: Uint8Array
): Promise<{ bytes: Uint8Array; strippedCount: number }> {
  // Fast path: Orca saves uncompressed `/NM (orca:...)`; skip pdf-lib parsing if absent.
  if (!containsAsciiSequence(sourceBytes, ORCA_ANNOT_PREFIX)) {
    return { bytes: sourceBytes, strippedCount: 0 }
  }
  try {
    const pdfDoc = await PDFDocument.load(sourceBytes, {
      ignoreEncryption: true,
      updateMetadata: false
    })
    if (pdfDoc.isEncrypted) {
      return { bytes: sourceBytes, strippedCount: 0 }
    }
    const strippedCount = stripOrcaAnnotsInDoc(pdfDoc)
    if (strippedCount === 0) {
      return { bytes: sourceBytes, strippedCount: 0 }
    }
    const bytes = await pdfDoc.save({ useObjectStreams: false })
    return { bytes, strippedCount }
  } catch {
    return { bytes: sourceBytes, strippedCount: 0 }
  }
}

export async function bakeAnnotationsIntoPdf(
  sourceBytes: Uint8Array | ArrayBuffer,
  annotations: readonly PdfAnnotation[]
): Promise<Uint8Array> {
  const input =
    sourceBytes instanceof Uint8Array ? sourceBytes : new Uint8Array(sourceBytes)
  const pdfDoc = await PDFDocument.load(input, {
    ignoreEncryption: true,
    updateMetadata: false
  })
  if (pdfDoc.isEncrypted) {
    throw new Error('该 PDF 文件受加密保护，暂不支持直接写回原生批注；你的批注已安全保存在插件本地存储中。')
  }

  const pages = pdfDoc.getPages()
  const context = pdfDoc.context
  const annotsKey = PDFName.of('Annots')

  // Step 1: Strip existing Orca-managed /Annots (identified by /NM starting with "orca:")
  // so re-baking never duplicates or leaves stale deleted annotations.
  stripOrcaAnnotsInDoc(pdfDoc)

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
        Contents: PDFHexString.fromText(ann.comment.trim() || '批注'),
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

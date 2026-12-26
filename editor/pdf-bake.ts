// Idempotently writes plugin annotations as standard ISO 32000 PDF /Annots dictionaries
// (/Highlight, /Underline, /StrikeOut, /Text, /Square, /Ink) so macOS Preview, Acrobat, Chrome,
// and Zotero display interactive annotations & comments, and re-baking updates/deletes cleanly.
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

const ORCA_ANNOT_PREFIX = 'orca:'

function clamp01(value: number): number {
  if (!Number.isFinite(value)) {
    return 0
  }
  return Math.max(0, Math.min(1, value))
}

function normRectToPdfRect(
  rect: NormalizedRect,
  pageWidth: number,
  pageHeight: number
): [number, number, number, number] {
  const x = clamp01(rect.x)
  const y = clamp01(rect.y)
  const w = Math.max(0.002, Math.min(1 - x, rect.w))
  const h = Math.max(0.002, Math.min(1 - y, rect.h))
  const llx = x * pageWidth
  const urx = (x + w) * pageWidth
  const ury = pageHeight - y * pageHeight
  const llY = pageHeight - (y + h) * pageHeight
  return [
    Number(llx.toFixed(2)),
    Number(Math.min(llY, ury).toFixed(2)),
    Number(urx.toFixed(2)),
    Number(Math.max(llY, ury).toFixed(2))
  ]
}

function normPointToPdfPoint(
  pt: NormalizedPoint,
  pageWidth: number,
  pageHeight: number
): [number, number] {
  const px = clamp01(pt.x) * pageWidth
  const py = pageHeight - clamp01(pt.y) * pageHeight
  return [Number(px.toFixed(2)), Number(py.toFixed(2))]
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
  const pages = pdfDoc.getPages()
  const context = pdfDoc.context
  const annotsKey = PDFName.of('Annots')
  const nmKey = PDFName.of('NM')

  // Step 1: Strip existing Orca-managed /Annots (identified by /NM starting with "orca:")
  // so re-baking never duplicates or leaves stale deleted annotations.
  for (const page of pages) {
    const rawAnnots = page.node.lookup(annotsKey)
    if (rawAnnots instanceof PDFArray) {
      for (let i = rawAnnots.size() - 1; i >= 0; i -= 1) {
        const item = context.lookup(rawAnnots.get(i))
        if (item instanceof PDFDict) {
          const nmVal = readPdfStringText(context.lookup(item.get(nmKey)))
          if (nmVal && nmVal.startsWith(ORCA_ANNOT_PREFIX)) {
            rawAnnots.remove(i)
          }
        }
      }
    }
  }

  // Step 2: Group current annotations by 1-based page number and write standard PDF /Annots.
  const nowPdfDate = PDFString.fromDate(new Date())

  for (const ann of annotations) {
    const pageIndex = ann.page - 1
    if (pageIndex < 0 || pageIndex >= pages.length) {
      continue
    }
    const page = pages[pageIndex]
    const { width: pageWidth, height: pageHeight } = page.getSize()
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
        const [llx, lly, urx, ury] = normRectToPdfRect(rect, pageWidth, pageHeight)
        minX = Math.min(minX, llx)
        minY = Math.min(minY, lly)
        maxX = Math.max(maxX, urx)
        maxY = Math.max(maxY, ury)
        // Standard Acrobat/Preview QuadPoints vertex order: top-left, top-right, bottom-left, bottom-right
        quadPoints.push(llx, ury, urx, ury, llx, lly, urx, lly)
      }

      annotDictObj = context.obj({
        ...commonEntries,
        Subtype: subtype,
        Rect: [minX, minY, maxX, maxY],
        QuadPoints: quadPoints,
        CA: PDFNumber.of(ann.kind === 'highlight' ? 0.42 : 0.9)
      })
    } else if (ann.kind === 'note') {
      const [px, py] = normPointToPdfPoint(ann.point, pageWidth, pageHeight)
      const iconSize = 20
      const llx = Math.max(0, Math.min(pageWidth - iconSize, px - iconSize / 2))
      const lly = Math.max(0, Math.min(pageHeight - iconSize, py - iconSize / 2))
      annotDictObj = context.obj({
        ...commonEntries,
        Subtype: 'Text',
        Name: 'Comment',
        Open: false,
        Contents: PDFHexString.fromText(ann.comment.trim() || '批注'),
        Rect: [
          Number(llx.toFixed(2)),
          Number(lly.toFixed(2)),
          Number((llx + iconSize).toFixed(2)),
          Number((lly + iconSize).toFixed(2))
        ]
      })
    } else if (ann.kind === 'area') {
      const [llx, lly, urx, ury] = normRectToPdfRect(ann.rect, pageWidth, pageHeight)
      annotDictObj = context.obj({
        ...commonEntries,
        Subtype: 'Square',
        Rect: [llx, lly, urx, ury],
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
        const [px, py] = normPointToPdfPoint(pt, pageWidth, pageHeight)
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
          Number(Math.max(0, minX - pad).toFixed(2)),
          Number(Math.max(0, minY - pad).toFixed(2)),
          Number(Math.min(pageWidth, maxX + pad).toFixed(2)),
          Number(Math.min(pageHeight, maxY + pad).toFixed(2))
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

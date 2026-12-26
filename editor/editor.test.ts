// Tests for custom editor PDF annotation baking (ISO 32000 /Annots idempotency + Unicode Chinese comments)
// and Orca `contentKind: "bytes"` document edit synchronization.
import { readFile } from 'node:fs/promises'
import { assert, mockEditorHost, test } from 'orca/testing'
import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFHexString,
  PDFName,
  PDFString
} from '../vendor/pdflib/pdf-lib.mjs'
import type { PdfAnnotation } from '../src/types'
import {
  TextEncodedCMapReaderFactory,
  TextEncodedStandardFontDataFactory
} from './pdf-assets'
import { bakeAnnotationsIntoPdf } from './pdf-bake'
import {
  connectPdfBytesDocument,
  persistDocAnnotations,
  resolveOpenedPdf
} from './sync'

/** Recursively asserts a payload has no `undefined` object properties, matching Orca's `z.json()` IPC check. */
function assertStrictJsonValue(value: unknown, path = 'root'): void {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return
  }
  if (typeof value === 'number') {
    assert.ok(Number.isFinite(value), `Non-finite number at ${path}`)
    return
  }
  if (Array.isArray(value)) {
    value.forEach((item, idx) => assertStrictJsonValue(item, `${path}[${idx}]`))
    return
  }
  if (typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      assert.notEqual(
        v,
        undefined,
        `Property ${path}.${k} is undefined, which fails Orca z.json() over Structured Clone IPC!`
      )
      assertStrictJsonValue(v, `${path}.${k}`)
    }
    return
  }
  assert.fail(`Non-JSON value (${typeof value}) at ${path}`)
}

async function createSamplePdfBytes(pageCount = 3): Promise<Uint8Array> {
  const doc = await PDFDocument.create()
  doc.setTitle('Orca PDF Test Fixture')
  for (let i = 0; i < pageCount; i += 1) {
    doc.addPage([612, 792])
  }
  return doc.save({ useObjectStreams: false })
}

function countPageAnnots(doc: PDFDocument, pageIndex: number): { count: number; contents: string[] } {
  const page = doc.getPages()[pageIndex]
  const raw = page.node.lookup(PDFName.of('Annots'))
  if (!(raw instanceof PDFArray)) {
    return { count: 0, contents: [] }
  }
  const contents: string[] = []
  for (let i = 0; i < raw.size(); i += 1) {
    const dict = doc.context.lookup(raw.get(i))
    if (dict instanceof PDFDict) {
      const c = doc.context.lookup(dict.get(PDFName.of('Contents')))
      if (c instanceof PDFHexString || c instanceof PDFString) {
        contents.push(c.decodeText())
      }
    }
  }
  return { count: raw.size(), contents }
}

test('bakes all 6 annotation types into standard PDF /Annots with Chinese comments and re-bakes idempotently', async () => {
  const baseBytes = await createSamplePdfBytes(3)

  const initialAnnotations: PdfAnnotation[] = [
    {
      id: 'a1',
      kind: 'highlight',
      page: 1,
      color: 'yellow',
      rects: [{ x: 0.1, y: 0.15, w: 0.65, h: 0.03 }],
      quote: 'Sample highlighted sentence',
      comment: '第一页中文高亮批注',
      createdAt: 1,
      updatedAt: 1
    },
    {
      id: 'a2',
      kind: 'underline',
      page: 1,
      color: 'green',
      rects: [{ x: 0.1, y: 0.25, w: 0.5, h: 0.025 }],
      quote: 'Underlined key phrase',
      comment: '',
      createdAt: 2,
      updatedAt: 2
    },
    {
      id: 'a3',
      kind: 'note',
      page: 2,
      color: 'blue',
      point: { x: 0.75, y: 0.35 },
      comment: '第二页便签：需要推导公式 (3)',
      createdAt: 3,
      updatedAt: 3
    },
    {
      id: 'a4',
      kind: 'area',
      page: 2,
      color: 'purple',
      rect: { x: 0.15, y: 0.4, w: 0.5, h: 0.28 },
      comment: '架构框图重点区域',
      createdAt: 4,
      updatedAt: 4
    },
    {
      id: 'a5',
      kind: 'ink',
      page: 3,
      color: 'pink',
      strokeWidth: 2,
      points: [
        { x: 0.2, y: 0.2 },
        { x: 0.35, y: 0.25 },
        { x: 0.5, y: 0.22 }
      ],
      comment: '手绘圈出重点',
      createdAt: 5,
      updatedAt: 5
    }
  ]

  const firstBaked = await bakeAnnotationsIntoPdf(baseBytes, initialAnnotations)
  const reloaded1 = await PDFDocument.load(firstBaked)
  const p1 = countPageAnnots(reloaded1, 0)
  const p2 = countPageAnnots(reloaded1, 1)
  const p3 = countPageAnnots(reloaded1, 2)

  assert.equal(p1.count, 2)
  assert.ok(p1.contents.includes('第一页中文高亮批注'))
  assert.equal(p2.count, 2)
  assert.ok(p2.contents.includes('第二页便签：需要推导公式 (3)'))
  assert.equal(p3.count, 1)
  assert.ok(p3.contents.includes('手绘圈出重点'))

  // Re-bake on top of `firstBaked` after deleting 3 annotations and updating comment on a1:
  // previously baked Orca /Annots must be replaced cleanly without duplicates!
  const updatedAnnotations: PdfAnnotation[] = [
    {
      ...initialAnnotations[0],
      comment: '更新后的第一页批注'
    }
  ]
  const secondBaked = await bakeAnnotationsIntoPdf(firstBaked, updatedAnnotations)
  const reloaded2 = await PDFDocument.load(secondBaked)

  assert.equal(countPageAnnots(reloaded2, 0).count, 1)
  assert.deepEqual(countPageAnnots(reloaded2, 0).contents, ['更新后的第一页批注'])
  assert.equal(countPageAnnots(reloaded2, 1).count, 0)
  assert.equal(countPageAnnots(reloaded2, 2).count, 0)
})

test('syncs baked PDF bytes back to Orca custom editor host via applyEdit', async () => {
  const original = await createSamplePdfBytes(2)
  const host = mockEditorHost({ bytes: original }, { fileType: 'pdf' })

  const controller = await connectPdfBytesDocument()
  assert.equal(controller.bytes.byteLength, original.byteLength)
  assert.equal(controller.readOnly, false)

  const baked = await bakeAnnotationsIntoPdf(controller.bytes, [
    {
      id: 'sync_note',
      kind: 'note',
      page: 1,
      color: 'yellow',
      point: { x: 0.5, y: 0.5 },
      comment: '写回 PDF 测试',
      createdAt: 10,
      updatedAt: 10
    }
  ])

  await controller.applyPdfBytes(baked)
  await host.flush()

  assert.equal(host.edits.length, 1)
  assert.equal(host.bytes?.byteLength, baked.byteLength)

  controller.dispose()
  host.dispose()
})

test('persists highlights and notes across close/reopen under strict z.json() IPC validation', async () => {
  const original = await createSamplePdfBytes(2)
  const host = mockEditorHost({ bytes: original }, { fileType: 'pdf' })

  const storedMap = new Map<string, unknown>()
  const recordedRequests: Array<{ name: string; input: unknown }> = []

  // Attach strict z.json()-enforcing plugin.request & storage mocks onto globalThis.orca
  const customOrca = Object.create(globalThis.orca) as typeof globalThis.orca
  Object.defineProperty(customOrca, 'storage', {
    value: {
      get: async (key: string) => storedMap.get(key) ?? null,
      set: async (key: string, val: unknown) => {
        assertStrictJsonValue(val, `storage.set(${key})`)
        storedMap.set(key, val)
      },
      delete: async (key: string) => {
        storedMap.delete(key)
      },
      keys: async () => [...storedMap.keys()],
      onDidChange: () => ({ dispose() {} })
    }
  })
  Object.defineProperty(customOrca, 'plugin', {
    value: {
      request: async (name: string, input?: unknown) => {
        if (input !== undefined) {
          assertStrictJsonValue(input, `plugin.request(${name}).input`)
        }
        recordedRequests.push({ name, input })
        // Force fallback after verifying input is strict JSON so both IPC payload & storage persistence are verified!
        throw Object.assign(new Error('use storage fallback'), { code: 'unavailable' })
      },
      on: () => ({ dispose() {} })
    }
  })
  ;(globalThis as unknown as { orca: typeof customOrca }).orca = customOrca

  // 1. Open PDF with undefined optional metadata fields
  const opened1 = await resolveOpenedPdf({
    sha256: 'abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234',
    pdfFingerprint: undefined,
    metadataTitle: 'AI Agents in Depth',
    metadataAuthor: undefined,
    totalPages: 20
  })
  assertStrictJsonValue(opened1, 'resolveOpenedPdf.output')

  // 2. Save highlight + note with `bookmarks` passed as `undefined` (exact bug scenario!)
  await persistDocAnnotations(
    opened1.summary.docId,
    [
      {
        id: 'hl_persist_1',
        kind: 'highlight',
        page: 3,
        color: 'green',
        rects: [{ x: 0.1, y: 0.2, w: 0.5, h: 0.03 }],
        quote: 'Agent memory persistence',
        comment: '颜色标识与笔记持久化回归测试',
        createdAt: 100,
        updatedAt: 100
      }
    ],
    undefined
  )

  // 3. Save bookmark with `annotations` passed as `undefined`
  await persistDocAnnotations(
    opened1.summary.docId,
    undefined,
    [{ id: 'bm_1', page: 3, label: '第三页书签', createdAt: 101 }]
  )

  // 4. Close and reopen PDF: both highlight+note AND bookmark must be restored!
  const reopened = await resolveOpenedPdf({
    sha256: 'abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234',
    totalPages: 20
  })
  assert.equal(reopened.data.annotations.length, 1)
  assert.equal(reopened.data.annotations[0].comment, '颜色标识与笔记持久化回归测试')
  assert.equal(reopened.data.bookmarks.length, 1)
  assert.equal(reopened.summary.annotationCount, 1)
  assert.equal(reopened.summary.bookmarkCount, 1)
  assert.ok(recordedRequests.some((r) => r.name === 'pdf.saveDocData'))

  host.dispose()
})

test('loads and decodes text-encoded CMap and standard font assets safely', async () => {
  const originalFetch = globalThis.fetch
  const cmapsDir = new URL('../vendor/pdfjs/cmaps/', import.meta.url)
  const fontsDir = new URL('../vendor/pdfjs/standard_fonts/', import.meta.url)

  globalThis.fetch = (async (input: string | URL | Request) => {
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (urlStr.startsWith('https://plugin.local/cmaps/')) {
      const file = urlStr.slice('https://plugin.local/cmaps/'.length)
      const text = await readFile(new URL(file, cmapsDir), 'utf8')
      return new Response(text, { status: 200 })
    }
    if (urlStr.startsWith('https://plugin.local/standard_fonts/')) {
      const file = urlStr.slice('https://plugin.local/standard_fonts/'.length)
      const text = await readFile(new URL(file, fontsDir), 'utf8')
      return new Response(text, { status: 200 })
    }
    return new Response('Not found', { status: 404 })
  }) as typeof fetch

  try {
    const cmapFactory = new TextEncodedCMapReaderFactory({
      baseUrl: 'https://plugin.local/cmaps/',
      isCompressed: true
    })
    const cmap = await cmapFactory.fetch({ name: 'UniGB-UTF16-H' })
    assert.ok(cmap.cMapData instanceof Uint8Array)
    assert.equal(cmap.isCompressed, true)
    assert.ok(cmap.cMapData.byteLength > 1000)

    const fontFactory = new TextEncodedStandardFontDataFactory({
      baseUrl: 'https://plugin.local/standard_fonts/'
    })
    const ttf = await fontFactory.fetch({ filename: 'LiberationSans-Regular.ttf' })
    assert.deepEqual([...ttf.slice(0, 4)], [0x00, 0x01, 0x00, 0x00])

    const pfb = await fontFactory.fetch({ filename: 'FoxitSerif.pfb' })
    assert.deepEqual([...pfb.slice(0, 4)], [0x01, 0x00, 0x04, 0x02])
    assert.equal(pfb.byteLength, 19469)

    let cmapRejected = false
    try {
      await cmapFactory.fetch({ name: '../secret' })
    } catch {
      cmapRejected = true
    }
    assert.equal(cmapRejected, true, 'Expected CMap traversal name to reject')

    let fontRejected = false
    try {
      await fontFactory.fetch({ filename: '../secret' })
    } catch {
      fontRejected = true
    }
    assert.equal(fontRejected, true, 'Expected font traversal name to reject')
  } finally {
    globalThis.fetch = originalFetch
  }
})

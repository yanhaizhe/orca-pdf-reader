// Tests for custom editor PDF annotation baking (ISO 32000 /Annots idempotency + Unicode Chinese comments)
// and Orca `contentKind: "bytes"` document edit synchronization.
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { assert, mockEditorHost, test } from 'orca/testing'
import {
  degrees,
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFHexString,
  PDFName,
  PDFNumber,
  PDFString
} from '../vendor/pdflib/pdf-lib.mjs'
import {
  extractMarkdownHeadings,
  formatAnnotationExcerptForMd,
  hasMarkdownSyntax,
  insertMarkdownSnippet,
  syncMarkdownExcerpt
} from '../src/md-utils'
import { resolveLanguage, translator } from '../src/i18n'
import type { PdfAnnotation } from '../src/types'
import {
  computeWheelZoomScale,
  mergeClientRectsByLine,
  transformRect,
  unrotatedToVisualPoint,
  visualToUnrotatedPoint,
  type PageRotation
} from './coords'
import {
  TextEncodedCMapReaderFactory,
  TextEncodedStandardFontDataFactory
} from './pdf-assets'
import { bakeAnnotationsIntoPdf, stripOrcaAnnotationsForDisplay } from './pdf-bake'
import { JumpHistory, activeChapter, visibleChapters } from './navigation'
import { buildPageTextIndex, searchPageTextIndex } from './search'
import {
  connectPdfBytesDocument,
  persistDocAnnotations,
  resolveOpenedPdf
} from './sync'
import { parseImportedAnnotationsJson } from './validate'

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
      id: 'a2b',
      kind: 'strikethrough',
      page: 1,
      color: 'pink',
      rects: [{ x: 0.1, y: 0.32, w: 0.4, h: 0.025 }],
      quote: 'Deprecated sentence',
      comment: '删除线批注测试',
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
  const recovered = await stripOrcaAnnotationsForDisplay(firstBaked)
  // PDF coordinates are serialized at 0.01 pt precision.
  const rounded = JSON.stringify(recovered.embedded, (_key, value) =>
    typeof value === 'number' ? Number(value.toFixed(4)) : value)
  assert.deepEqual(JSON.parse(rounded), initialAnnotations)
  const protectedCopy = await bakeAnnotationsIntoPdf(firstBaked, [], [])
  assert.equal((await stripOrcaAnnotationsForDisplay(protectedCopy)).embedded.length, 6)
  const reloaded1 = await PDFDocument.load(firstBaked)
  const p1 = countPageAnnots(reloaded1, 0)
  const p2 = countPageAnnots(reloaded1, 1)
  const p3 = countPageAnnots(reloaded1, 2)

  assert.equal(p1.count, 3)
  assert.ok(p1.contents.includes('第一页中文高亮批注'))
  assert.ok(p1.contents.includes('删除线批注测试'))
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
  const originalOrca = globalThis.orca

  // Attach strict z.json()-enforcing plugin.request & storage mocks onto globalThis.orca
  const customOrca = Object.create(originalOrca) as typeof globalThis.orca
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

  try {
    // 1. Open PDF with undefined optional metadata fields
    const opened1 = await resolveOpenedPdf({
      sha256: 'abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234',
      pdfFingerprint: undefined,
      metadataTitle: 'AI Agents in Depth',
      metadataAuthor: undefined,
      totalPages: 20
    })
    assertStrictJsonValue(opened1, 'resolveOpenedPdf.output')
    const source = { summary: opened1.summary, version: 1, bookmarks: [] }
    const parse = (summary: unknown) =>
      parseImportedAnnotationsJson(JSON.stringify({ ...source, summary }), 20, opened1.summary)
    assert.equal(parse(source.summary).verified, true)
    assert.equal(parse(undefined).verified, false)
    for (const summary of [{ sha256: 'wrong' }, { ...source.summary, totalPages: 15 }]) {
      let rejected = false
      try { parse(summary) } catch { rejected = true }
      assert.ok(rejected)
    }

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
  } finally {
    ;(globalThis as unknown as { orca: typeof originalOrca }).orca = originalOrca
    host.dispose()
  }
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

test('bakes annotations accurately with intrinsic /Rotate 90° and non-zero CropBox, and strips only Orca annots for display', async () => {
  const doc = await PDFDocument.create()
  const page = doc.addPage([600, 800])
  page.setRotation(degrees(90))
  page.setCropBox(50, 100, 500, 600)

  // Add one external (non-Orca) annotation that must survive both baking and display stripping.
  const externalAnnot = doc.context.register(
    doc.context.obj({
      Type: 'Annot',
      Subtype: 'Text',
      NM: PDFString.of('zotero:ext1'),
      Contents: PDFHexString.fromText('外部批注'),
      Rect: [60, 110, 80, 130]
    })
  )
  page.node.set(PDFName.of('Annots'), doc.context.obj([externalAnnot]))
  const baseBytes = await doc.save({ useObjectStreams: false })

  // Place a visual highlight at top-left quadrant (u=0.1..0.3, v=0.2..0.4).
  // Under 90° CW rotation with CropBox (50, 100, 500, 600):
  // px = 50 + v*500 => [150, 250], py = 100 + u*600 => [160, 280]
  const baked = await bakeAnnotationsIntoPdf(baseBytes, [
    {
      id: 'rot_hl',
      kind: 'highlight',
      page: 1,
      color: 'yellow',
      rects: [{ x: 0.1, y: 0.2, w: 0.2, h: 0.2 }],
      quote: 'Rotated text',
      comment: '旋转页测试',
      createdAt: 1,
      updatedAt: 1
    }
  ])

  const loaded = await PDFDocument.load(baked)
  const annots = loaded.getPages()[0].node.lookup(PDFName.of('Annots')) as PDFArray
  assert.equal(annots.size(), 2)
  const orcaDict = loaded.context.lookup(annots.get(1)) as PDFDict
  const rectArr = (loaded.context.lookup(orcaDict.get(PDFName.of('Rect'))) as PDFArray)
    .asArray()
    .map((n) => (n as PDFNumber).asNumber())
  assert.deepEqual(rectArr, [150, 160, 250, 280])

  // Display stripping removes only `orca:` annotations while preserving external annotations!
  const stripped = await stripOrcaAnnotationsForDisplay(baked)
  assert.equal(stripped.strippedCount, 1)
  const recovered = stripped.embedded[0]
  assert.ok(recovered.kind === 'highlight')
  if (recovered.kind === 'highlight') {
    assert.equal(recovered.quote, 'Rotated text')
    assert.ok(Math.abs(recovered.rects[0].y - 0.2) < 0.00001)
  }
  orcaDict.delete(PDFName.of('OrcaQuote'))
  orcaDict.delete(PDFName.of('OrcaCreated'))
  orcaDict.delete(PDFName.of('OrcaUpdated'))
  const legacy = await stripOrcaAnnotationsForDisplay(await loaded.save({ useObjectStreams: false }))
  assert.equal(legacy.embedded[0].comment, '旋转页测试')
  const displayDoc = await PDFDocument.load(stripped.bytes)
  const displayAnnots = countPageAnnots(displayDoc, 0)
  assert.equal(displayAnnots.count, 1)
  assert.deepEqual(displayAnnots.contents, ['外部批注'])
})

test('transforms coordinates across all rotations, ignores out-of-page rects, and zooms smoothly', () => {
  const sampleRect = { x: 0.15, y: 0.25, w: 0.35, h: 0.12 }
  for (const rot of [0, 90, 180, 270] as PageRotation[]) {
    const visual = transformRect(sampleRect, unrotatedToVisualPoint, rot)
    const back = transformRect(visual, visualToUnrotatedPoint, rot)
    assert.ok(Math.abs(back.x - sampleRect.x) < 1e-3, `x roundtrip failed at ${rot}`)
    assert.ok(Math.abs(back.y - sampleRect.y) < 1e-3, `y roundtrip failed at ${rot}`)
    assert.ok(Math.abs(back.w - sampleRect.w) < 1e-3, `w roundtrip failed at ${rot}`)
    assert.ok(Math.abs(back.h - sampleRect.h) < 1e-3, `h roundtrip failed at ${rot}`)
  }

  // Cross-page selection: rect #2 is below slotBounds and must be skipped, not squished onto bottom edge.
  const slotBounds = { left: 100, top: 200, right: 700, bottom: 1000, width: 600, height: 800 }
  const merged = mergeClientRectsByLine(
    [
      { left: 160, top: 300, right: 260, bottom: 320, width: 100, height: 20 },
      { left: 264, top: 301, right: 400, bottom: 320, width: 136, height: 19 },
      { left: 160, top: 1050, right: 450, bottom: 1070, width: 290, height: 20 }
    ],
    slotBounds,
    0
  )
  assert.equal(merged.length, 1)
  assert.ok(Math.abs(merged[0].x - 0.1) < 1e-3)
  assert.ok(Math.abs(merged[0].w - 0.4) < 1e-3)

  // Trackpad pinch delta (-4) should produce a gentle zoom increment, not a +0.15 jump.
  const pinched = computeWheelZoomScale(1.0, -4, 0)
  assert.ok(pinched > 1.0 && pinched < 1.05, `Expected gentle pinch zoom, got ${pinched}`)
})

test('matches phrases spanning multiple PDF.js TextItems and validates imported JSON strictly', () => {
  const viewport = {
    width: 600,
    height: 800,
    convertToViewportPoint: (x: number, y: number): [number, number] => [x, 800 - y]
  }
  const index = buildPageTextIndex(1, viewport, {
    styles: {},
    items: [
      { str: 'Trans', dir: 'ltr', transform: [12, 0, 0, 12, 60, 700], width: 32, height: 12, fontName: 'f1', hasEOL: false },
      { str: 'former', dir: 'ltr', transform: [12, 0, 0, 12, 92, 700], width: 40, height: 12, fontName: 'f1', hasEOL: false },
      { str: 'architecture', dir: 'ltr', transform: [12, 0, 0, 12, 140, 700], width: 70, height: 12, fontName: 'f1', hasEOL: true },
      { str: '注意', dir: 'ltr', transform: [12, 0, 0, 12, 60, 670], width: 24, height: 12, fontName: 'f2', hasEOL: false },
      { str: '力机制', dir: 'ltr', transform: [12, 0, 0, 12, 84, 670], width: 36, height: 12, fontName: 'f2', hasEOL: true }
    ]
  })

  const engHits = searchPageTextIndex(index, 'Transformer architecture')
  assert.equal(engHits.length, 1)
  assert.equal(engHits[0].page, 1)

  const cjkHits = searchPageTextIndex(index, '注意力机制')
  assert.equal(cjkHits.length, 1)
  assert.equal(cjkHits[0].page, 1)

  // Validate imported JSON: keeps valid records, clamps colors, drops corrupt & out-of-range items.
  const imported = parseImportedAnnotationsJson(
    JSON.stringify({
      annotations: [
        {
          id: 'ok1',
          kind: 'highlight',
          page: 2,
          color: 'unknown_color',
          rects: [{ x: 0.1, y: 0.2, w: 0.5, h: 0.04 }],
          quote: 'valid',
          comment: 'ok'
        },
        { id: 'bad_page', kind: 'note', page: 99, color: 'blue', point: { x: 0.5, y: 0.5 } },
        { id: 'bad_shape', kind: 'highlight', page: 1, rects: 'not-an-array' }
      ],
      bookmarks: [
        { id: 'bm_ok', page: 3, label: 'Chapter 1' },
        { id: 'bm_bad', page: 0, label: 'Invalid' }
      ]
    }),
    10
  )
  assert.equal(imported.annotations.length, 1)
  assert.equal(imported.annotations[0].color, 'yellow')
  assert.equal(imported.bookmarks.length, 1)
  assert.equal(imported.skipped, 3)
})

test('parses Markdown headings, inserts snippets under target sections, and validates linkedMd safely', () => {
  assert.equal(hasMarkdownSyntax('普通纯文本备注'), false)
  assert.equal(hasMarkdownSyntax('包含 **加粗** 和 `code`'), true)
  assert.equal(hasMarkdownSyntax('- [ ] 待办任务'), true)

  const sampleMd = [
    '# Reading Notes',
    '',
    '## Architecture',
    'Existing note.',
    '```md',
    '## Not a real heading inside fence',
    '```',
    '',
    '## Experiments',
    'Results here.'
  ].join('\n')

  const headings = extractMarkdownHeadings(sampleMd)
  assert.deepEqual(
    headings.map((h) => `${h.level}:${h.text}`),
    ['1:Reading Notes', '2:Architecture', '2:Experiments']
  )

  const updated = insertMarkdownSnippet(sampleMd, '> Key quote\n\nMy thought', 'Architecture')
  const archIdx = updated.indexOf('## Architecture')
  const quoteIdx = updated.indexOf('> Key quote')
  const expIdx = updated.indexOf('## Experiments')
  assert.ok(archIdx < quoteIdx && quoteIdx < expIdx, 'Snippet must be inserted under Architecture before Experiments')

  const excerpt = formatAnnotationExcerptForMd(
    {
      docId: 'sha_demo',
      title: 'Attention',
      relativePath: 'papers/attention.pdf'
    },
    {
      id: 'hl_9',
      kind: 'highlight',
      page: 4,
      color: 'yellow',
      rects: [{ x: 0.1, y: 0.2, w: 0.5, h: 0.03 }],
      quote: 'Self-attention connects all positions.',
      comment: '**关键结论**：常数路径长度',
      createdAt: 1,
      updatedAt: 1
    }
  )
  assert.ok(excerpt.includes('> Self-attention connects all positions.'))
  assert.ok(excerpt.includes('第 4 页'))
  assert.ok(excerpt.includes('**关键结论**'))
  assert.ok(excerpt.includes('<!-- orca-pdf:sha_demo:p4:hl_9 -->'))

  // linkedMd path traversal must be stripped while valid relativePath is preserved
  const imported = parseImportedAnnotationsJson(
    JSON.stringify({
      annotations: [
        {
          id: 'safe_link',
          kind: 'note',
          page: 1,
          color: 'blue',
          point: { x: 0.2, y: 0.3 },
          comment: 'ok',
          linkedMd: { relativePath: 'notes/paper.md', heading: 'Architecture' }
        },
        {
          id: 'unsafe_link',
          kind: 'note',
          page: 1,
          color: 'blue',
          point: { x: 0.2, y: 0.3 },
          comment: 'ok',
          linkedMd: { relativePath: '../secret.md' }
        }
      ]
    }),
    5
  )
  assert.equal(imported.annotations[0].linkedMd?.relativePath, 'notes/paper.md')
  assert.equal(imported.annotations[0].linkedMd?.heading, 'Architecture')
  assert.equal(imported.annotations[1].linkedMd, undefined)
})

test('search normalizes CJK line wraps and English line-end hyphens without losing rectangles', () => {
  const viewport = {
    width: 500, height: 650,
    convertToViewportPoint: (x: number, y: number): [number, number] => [x, 650 - y]
  }
  const items = ['机器', '学习', 'Multi-', 'modal systems'].map((str, i) => ({
    str, width: 8 * str.length, height: 12, transform: [12, 0, 0, 12, 50, 580 - i * 24],
    dir: 'ltr', fontName: 'font', hasEOL: true
  }))
  const index = buildPageTextIndex(4, viewport, { items, styles: {} })
  for (const query of ['机器学习', 'multimodal']) {
    const hits = searchPageTextIndex(index, query)
    assert.equal(hits.length, 1)
    assert.equal(hits[0].rects.length, 2)
    assert.equal(index.displayText.slice(hits[0].start, hits[0].end).toLowerCase(), query)
  }
})

test('history preserves page offsets, ignores identical jumps and clears abandoned forward branches', () => {
  const history = new JumpHistory()
  const first = { page: 1, ratio: 0.4, horizontal: 0.3 }
  const second = { page: 8, ratio: 0.2, horizontal: 0.3 }
  history.record(first, first)
  assert.equal(history.canBack, false)
  history.record(first, second)
  assert.deepEqual(history.move('back', second), first)
  assert.deepEqual(history.move('forward', first), second)
  history.move('back', second)
  history.record(first, { ...first, ratio: 0.8 })
  assert.equal(history.canForward, false)
  assert.deepEqual(history.move('back', first), first)
})

test('outline filtering keeps ancestors without discarding the collapsed state', () => {
  const items = [
    { parent: -1, page: 1, title: 'A', depth: 0, hasChildren: true },
    { parent: 0, page: 2, title: 'B', depth: 1, hasChildren: true },
    { parent: 1, page: 4, title: 'Deep', depth: 2, hasChildren: false },
    { parent: -1, page: 6, title: 'C', depth: 0, hasChildren: false }
  ]
  const collapsed = new Set([0])
  assert.deepEqual(visibleChapters(items, collapsed, 'deep'), [0, 1, 2])
  assert.deepEqual(visibleChapters(items, collapsed, ''), [0, 3])
  assert.equal(activeChapter(items, 5), 2)
  assert.equal(activeChapter(items, 6), 3)
})

test('language fallback, explicit choices and literal user text', () => {
  assert.equal(resolveLanguage('auto', 'zh_Hant_TW'), 'zh-CN')
  assert.equal(resolveLanguage(null, 'en-US'), 'en')
  assert.equal(resolveLanguage('auto'), 'zh-CN')
  assert.equal(resolveLanguage('en', 'zh-CN'), 'en')
  assert.equal(resolveLanguage('zh-CN', 'en'), 'zh-CN')
  assert.equal(translator('en')('《{0}》', '阅读进度 {1}'), '“阅读进度 {1}”')
})

test('changing languages updates one linked excerpt without translating user text', () => {
  const digest = (value: string) => createHash('sha256').update(value).digest('hex')
  const doc = { docId: 'demo', title: '我的论文' }
  const ann: PdfAnnotation = {
    id: 'n1', kind: 'note', page: 4, color: 'green', point: { x: 0.5, y: 0.5 },
    comment: '高亮 {0}', createdAt: 1, updatedAt: 1
  }
  const zh = formatAnnotationExcerptForMd(doc, ann, 'zh-CN')
  const en = formatAnnotationExcerptForMd(doc, ann, 'en')
  const first = syncMarkdownExcerpt('# 笔记', zh, digest)
  const next = syncMarkdownExcerpt(first, en, digest)
  assert.ok(next.startsWith('# 笔记'))
  assert.ok(next.includes('“我的论文” · Page 4'))
  assert.ok(next.includes('高亮 {0}'))
  assert.equal(next.split('<!-- orca-pdf:demo:p4:n1 -->').length, 2)
  assert.equal(syncMarkdownExcerpt(next, zh, digest), first)
  const legacy = '# 笔记\n\n' + zh + '\n'
  assert.equal(syncMarkdownExcerpt(legacy, en, digest, undefined, zh, 'en'), next)
  assert.throws(() => syncMarkdownExcerpt(legacy.replace('高亮', '手工修改'), en, digest, undefined, zh, 'en'),
    /edited manually/)
})

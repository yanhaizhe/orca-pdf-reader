// Unit tests for the background worker: reading progress persistence, furthest-page tracking,
// baked-PDF hash continuity, annotation/bookmark storage, Markdown export, and editor.open jumps.
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as workerMain from './worker'

const SAMPLE_HASH_1 = '1111222233334444555566667777888899990000aaaabbbbccccddddeeeeffff'
const SAMPLE_HASH_2 = 'ffffeeeeddddccccbbbbaaaa0000999988887777666655554444333322221111'

test('persists reading progress, annotations, baked hash continuity, and resumes in editor', async () => {
  const host = mockHost({
    capabilities: ['storage:own', 'settings:own', 'workspace:read', 'workspace:write'],
    results: {
      'workspace.readContext': {
        workspaceId: 'ws-main',
        branch: 'main',
        displayName: 'ai-papers',
        terminals: []
      },
      'workspace.list': {
        workspaces: [],
        truncated: false
      },
      'editor.open': { opened: true }
    }
  })

  const worker = await mountWorker(workerMain, { host })

  // 1. Resolve a newly opened 20-page PDF
  const resolved = await worker.request('pdf.resolveDocument', {
    sha256: SAMPLE_HASH_1,
    pdfFingerprint: 'deadbeefcafebabe12345678',
    metadataTitle: 'Deep Residual Learning',
    totalPages: 20
  })
  assert.equal(resolved.summary.currentPage, 1)
  assert.equal(resolved.summary.totalPages, 20)
  const docId = resolved.summary.docId

  // 2. Advance reading progress to page 12 (scrollRatio 0.65)
  const prog1 = await worker.request('pdf.updateProgress', {
    docId,
    sha256: SAMPLE_HASH_1,
    currentPage: 12,
    scrollRatio: 0.65,
    readingDeltaSeconds: 125
  })
  assert.equal(prog1.summary.currentPage, 12)
  assert.equal(prog1.summary.furthestPage, 12)
  assert.equal(prog1.summary.scrollRatio, 0.65)
  assert.equal(prog1.summary.totalReadingSeconds, 125)

  // Jumping back to page 5 keeps furthestPage at 12
  const prog2 = await worker.request('pdf.updateProgress', {
    docId,
    currentPage: 5,
    scrollRatio: 0.3
  })
  assert.equal(prog2.summary.currentPage, 5)
  assert.equal(prog2.summary.furthestPage, 12)

  // 3. Save highlights, notes, and bookmarks
  const saved = await worker.request('pdf.saveDocData', {
    docId,
    bookmarks: [{ id: 'bm1', page: 5, label: '残差块结构', createdAt: 100 }],
    annotations: [
      {
        id: 'hl1',
        kind: 'highlight',
        page: 5,
        color: 'yellow',
        rects: [{ x: 0.1, y: 0.2, w: 0.6, h: 0.03 }],
        quote: 'We explicitly reformulate the layers as learning residual functions.',
        comment: 'ResNet 最关键的恒等映射动机',
        createdAt: 100,
        updatedAt: 100
      }
    ]
  })
  assert.equal(saved.summary.annotationCount, 1)
  assert.equal(saved.summary.bookmarkCount, 1)

  // 4. Export Markdown notes
  const md = await worker.request('pdf.exportMarkdown', { docId })
  assert.ok(md.markdown.includes('Deep Residual Learning'))
  assert.ok(md.markdown.includes('ResNet 最关键的恒等映射动机'))
  assert.ok(md.markdown.includes('残差块结构'))

  // 5. Register baked PDF hash and re-open with new hash: progress & annotations remain intact!
  await worker.request('pdf.registerBakedHash', {
    docId,
    newSha256: SAMPLE_HASH_2
  })
  const reopened = await worker.request('pdf.resolveDocument', {
    sha256: SAMPLE_HASH_2,
    totalPages: 20
  })
  assert.equal(reopened.summary.docId, docId)
  assert.equal(reopened.summary.currentPage, 5)
  assert.equal(reopened.summary.scrollRatio, 0.3)
  assert.equal(reopened.data.annotations.length, 1)

  // 6. Open from sidebar at specific annotation page
  const openRes = await worker.request('pdf.openDocument', {
    docId,
    workspaceId: 'ws-main',
    relativePath: 'papers/resnet.pdf',
    page: 5,
    annotationId: 'hl1'
  })
  assert.equal(openRes.opened, true)
  assert.equal(host.callsOf('editor.open').length, 1)

  // Next editor load consumes the pendingJump once
  const afterOpen = await worker.request('pdf.resolveDocument', {
    sha256: SAMPLE_HASH_2,
    totalPages: 20
  })
  assert.equal(afterOpen.pendingJump?.page, 5)
  assert.equal(afterOpen.pendingJump?.annotationId, 'hl1')

  // 7. Update custom title, reset progress, and verify snapshot
  const renamed = await worker.request('pdf.updateDocMeta', {
    docId,
    customTitle: 'ResNet 论文精读',
    resetProgress: true
  })
  assert.equal(renamed.summary?.customTitle, 'ResNet 论文精读')
  assert.equal(renamed.summary?.currentPage, 1)
  assert.equal(renamed.summary?.furthestPage, 1)
  assert.equal(renamed.summary?.completed, false)

  const snap = await worker.request('pdf.getSnapshot', { rescan: false })
  assert.equal(snap.recentAnnotations.length, 1)
  assert.equal(snap.recentAnnotations[0].docTitle, 'ResNet 论文精读')

  // 8. Delete record and verify graceful recovery if open editor later sends progress with sha256
  const removed = await worker.request('pdf.removeDocRecord', { docId })
  assert.equal(removed.removed, true)

  const recovered = await worker.request('pdf.updateProgress', {
    docId,
    sha256: SAMPLE_HASH_2,
    currentPage: 3,
    totalPages: 20,
    scrollRatio: 0.2
  })
  assert.equal(recovered.summary.currentPage, 3)

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

// Unit tests for the background worker: reading progress persistence, furthest-page tracking,
// baked-PDF hash continuity, annotation/bookmark storage, Markdown export, and editor.open jumps.
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { diffDoc } from './changes'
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

test('lists workspace Markdown files lazily, reads headings, appends safely, and opens .md files', async () => {
  const wsDir = await mkdtemp(join(tmpdir(), 'orca-pdf-md-test-'))
  try {
    await writeFile(
      join(wsDir, 'notes.md'),
      '# Paper Notes\n\n## Method\nInitial note.\n\n## Results\nPending.\n',
      'utf8'
    )

    const host = mockHost({
      capabilities: ['storage:own', 'settings:own', 'workspace:read', 'workspace:write'],
      results: {
        'workspace.readContext': {
          workspaceId: 'ws-md',
          branch: 'main',
          displayName: 'notes-repo',
          terminals: []
        },
        'workspace.list': {
          workspaces: [
            {
              id: 'ws-md',
              kind: 'folder',
              name: 'notes-repo',
              path: wsDir,
              branch: null,
              hostId: 'local'
            }
          ],
          truncated: false
        },
        'editor.open': { opened: true }
      }
    })

    const worker = await mountWorker(workerMain, { host })

    // 1. Lazily list workspace .md files
    const listed = await worker.request('pdf.listWorkspaceMdFiles', { rescan: true })
    assert.equal(listed.workspaceId, 'ws-md')
    assert.equal(listed.files.length, 1)
    assert.equal(listed.files[0].relativePath, 'notes.md')

    // 2. Read headings from notes.md
    const hRes = await worker.request('pdf.readMdHeadings', {
      workspaceId: 'ws-md',
      relativePath: 'notes.md'
    })
    assert.deepEqual(
      hRes.headings.map((h) => h.text),
      ['Paper Notes', 'Method', 'Results']
    )

    // 3. Append excerpt under "## Method"
    const appendRes = await worker.request('pdf.appendToMd', {
      workspaceId: 'ws-md',
      relativePath: 'notes.md',
      heading: 'Method',
      createIfMissing: false,
      content: '> Quoted theorem\n\nMy **Markdown** remark'
    })
    assert.equal(appendRes.written, true)

    const updatedText = await readFile(join(wsDir, 'notes.md'), 'utf8')
    assert.ok(updatedText.indexOf('> Quoted theorem') > updatedText.indexOf('## Method'))
    assert.ok(updatedText.indexOf('> Quoted theorem') < updatedText.indexOf('## Results'))

    const sync = (comment: string) => worker.request('pdf.appendToMd', {
      relativePath: 'notes.md', heading: 'Method',
      content: '> Quoted theorem\n\n' + comment + '\n<!-- orca-pdf:doc1:p3:a1 -->'
    })
    assert.ok((await sync('first')).written)
    assert.ok((await sync('second')).written)
    const synced = await readFile(join(wsDir, 'notes.md'), 'utf8')
    assert.equal(synced.split('<!-- orca-pdf:doc1:p3:a1 -->').length, 2)
    assert.ok(!synced.includes('first') && synced.includes('second'))
    const manual = synced.replace('second', 'Hand edited')
    await writeFile(join(wsDir, 'notes.md'), manual, 'utf8')
    assert.equal((await sync('third')).written, false)
    assert.equal(await readFile(join(wsDir, 'notes.md'), 'utf8'), manual)

    const legacyExcerpt = '> Initial quote\n\nold\n<!-- orca-pdf:doc2:p1:ref -->'
    await writeFile(join(wsDir, 'legacy.md'), '# Notes\r\n' +
      legacyExcerpt.replace(/\n/g, '\r\n') + '\r\n\r\nKeep me.\r\n', 'utf8')
    const migrated = await worker.request('pdf.appendToMd', {
      relativePath: 'legacy.md',
      previousContent: legacyExcerpt,
      content: legacyExcerpt.replace('old', 'updated')
    })
    assert.ok(migrated.written)
    const afterMigration = await readFile(join(wsDir, 'legacy.md'), 'utf8')
    assert.ok(afterMigration.includes('updated\r\n') && !afterMigration.includes('old'))
    assert.ok(afterMigration.endsWith('\r\n\r\nKeep me.\r\n'))

    // 4. Create new nested .md file when createIfMissing=true
    const createdRes = await worker.request('pdf.appendToMd', {
      workspaceId: 'ws-md',
      relativePath: 'reading/new-note.md',
      createIfMissing: true,
      content: '> First excerpt'
    })
    assert.equal(createdRes.written, true)
    const createdText = await readFile(join(wsDir, 'reading/new-note.md'), 'utf8')
    assert.ok(createdText.includes('# new-note'))
    assert.ok(createdText.includes('> First excerpt'))

    // 5. Reject path traversal attempts
    const badRes = await worker.request('pdf.appendToMd', {
      workspaceId: 'ws-md',
      relativePath: '../escape.md',
      createIfMissing: true,
      content: 'blocked'
    })
    assert.equal(badRes.written, false)

    // 6. Open linked .md file in Orca editor
    const openMdRes = await worker.request('pdf.openMdFile', {
      workspaceId: 'ws-md',
      relativePath: 'notes.md'
    })
    assert.equal(openMdRes.opened, true)
    assert.equal(host.callsOf('editor.open').length, 1)

    await worker.deactivate()
  } finally {
    await rm(wsDir, { recursive: true, force: true })
  }
})

test('recovers embedded notes, merges stale edits and retains explicit deletions', async () => {
  const host = mockHost({
    capabilities: ['storage:own', 'settings:own', 'workspace:read', 'workspace:write'],
    results: { 'workspace.list': { workspaces: [], truncated: false } }
  })
  const worker = await mountWorker(workerMain, { host })
  const pin = (id: string, comment = id) => ({
    id, comment, page: 1, kind: 'note' as const, color: 'green' as const,
    point: { x: 0.1, y: 0.4 }, createdAt: 1, updatedAt: 1
  })
  const open = () => worker.request('pdf.resolveDocument', {
    sha256: SAMPLE_HASH_1, totalPages: 4, embedded: [pin('baked')]
  })
  const { data: base } = await open()
  assert.equal(base.annotations.length, 1)
  const { docId } = base
  const save = (before: typeof base, annotations: typeof base.annotations) =>
    worker.request('pdf.saveDocData', {
      docId, changes: diffDoc(before, { ...before, annotations })
    })
  await save(base, [...base.annotations, pin('one')])
  const both = await save(base, [...base.annotations, pin('two')])
  assert.deepEqual(both.data.annotations.map(a => a.id), ['baked', 'one', 'two'])
  await save(base, [])
  const remaining = (await open()).data
  assert.deepEqual(remaining.annotations.map(a => a.id), ['one', 'two'])
  await save(remaining, [pin('one', 'update A'), pin('two')])
  const conflict = await save(remaining, [pin('one', 'update B'), pin('two')])
  assert.equal(conflict.conflicts, 1)
  assert.deepEqual(conflict.data.annotations.map(a => a.comment), ['update A', 'two', 'update B'])
  await worker.deactivate()
})

test('exports localized Markdown while preserving document titles and user notes', async () => {
  const host = mockHost({ capabilities: ['storage:own', 'settings:own'] })
  const worker = await mountWorker(workerMain, { host })
  const input = { sha256: SAMPLE_HASH_1, metadataTitle: '我的论文', totalPages: 8 }
  const { summary: { docId } } = await worker.request('pdf.resolveDocument', {
    ...input, locale: 'en-US'
  })
  await worker.request('pdf.saveDocData', {
    docId, bookmarks: [{ id: 'user', page: 2, label: '阅读进度', createdAt: 1 }], annotations: []
  })
  const en = await worker.request('pdf.exportMarkdown', { docId })
  assert.ok(en.markdown.includes('我的论文 — Reading notes'))
  assert.ok(en.markdown.includes('**Page 2**: 阅读进度'))
  await worker.request('pdf.resolveDocument', { ...input, locale: 'zh-Hans' })
  const zh = await worker.request('pdf.exportMarkdown', { docId })
  assert.ok(zh.markdown.includes('我的论文 — 阅读笔记'))
  assert.ok(zh.markdown.includes('**第 2 页**：阅读进度'))
})

test('an explicit language overrides the host locale for worker exports', async () => {
  const host = mockHost({ settings: { language: 'en' } })
  const worker = await mountWorker(workerMain, { host })
  const { summary: { docId } } = await worker.request('pdf.resolveDocument', {
    sha256: SAMPLE_HASH_2, metadataTitle: '论文', totalPages: 5, locale: 'zh-CN'
  })
  const { markdown } = await worker.request('pdf.exportMarkdown', { docId })
  assert.ok(markdown.includes('论文 — Reading notes'))
  assert.ok(markdown.includes('Page 1 of 5'))
})

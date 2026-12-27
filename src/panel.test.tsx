// Component tests for the right-sidebar "PDF 书架与笔记" panel.
import { afterEach, assert, mockHost, mount, test, type TestPanel } from 'orca/testing'
import * as panelModule from './panel'
import type { LibrarySnapshot } from './protocol'
import type { DocSummary } from './types'

let view: TestPanel | undefined
afterEach(async () => {
  await view?.unmount()
  view = undefined
})

test('renders reading progress, opens PDF at saved offset, and jumps to annotations', async () => {
  const doc: DocSummary = {
    docId: 'sha_123456',
    sha256: '1234567890abcdef',
    knownHashes: ['1234567890abcdef'],
    title: 'Designing Data-Intensive Applications',
    fileName: 'ddia.pdf',
    relativePath: 'books/ddia.pdf',
    workspaceId: 'ws-books',
    totalPages: 100,
    currentPage: 47,
    furthestPage: 50,
    scrollRatio: 0.42,
    zoomMode: 'fit-width',
    zoomScale: 1,
    rotation: 0,
    readingTheme: 'sepia',
    annotationCount: 1,
    bookmarkCount: 2,
    totalReadingSeconds: 3600,
    lastReadAt: 1_760_000_000_000,
    completed: false
  }

  const openCalls: unknown[] = []
  const openMdCalls: unknown[] = []
  const metaCalls: unknown[] = []
  const removeCalls: unknown[] = []

  const snapshot: LibrarySnapshot = {
    workspaceId: 'ws-books',
    workspaceName: 'tech-books',
    index: {
      version: 1,
      lastActiveDocId: doc.docId,
      pendingJump: null,
      docs: { [doc.docId]: doc }
    },
    workspacePdfs: [
      {
        workspaceId: 'ws-books',
        workspaceName: 'tech-books',
        relativePath: 'books/ddia.pdf',
        fileName: 'ddia.pdf',
        sizeBytes: 4 * 1024 * 1024,
        mtimeMs: 1_760_000_000_000,
        sha256: doc.sha256,
        docId: doc.docId
      }
    ],
    recentAnnotations: [
      {
        docId: doc.docId,
        docTitle: 'ddia.pdf',
        relativePath: 'books/ddia.pdf',
        workspaceId: 'ws-books',
        annotation: {
          id: 'ann_lsm',
          kind: 'highlight',
          page: 47,
          color: 'green',
          rects: [{ x: 0.1, y: 0.3, w: 0.7, h: 0.03 }],
          quote: 'LSM-trees are typically able to sustain higher write throughput than B-trees.',
          comment: '**核心对比**：顺序写追加日志 vs `B-tree` 随机页写',
          linkedMd: {
            workspaceId: 'ws-books',
            relativePath: 'notes/storage-engines.md',
            heading: 'LSM-Tree'
          },
          createdAt: 1_760_000_000_000,
          updatedAt: 1_760_000_000_000
        }
      }
    ]
  }

  const host = mockHost({
    capabilities: ['storage:own', 'settings:own', 'workspace:read', 'workspace:write'],
    requests: {
      'pdf.getSnapshot': () => snapshot,
      'pdf.openDocument': (input) => {
        openCalls.push(input)
        return { opened: true }
      },
      'pdf.openMdFile': (input) => {
        openMdCalls.push(input)
        return { opened: true }
      },
      'pdf.updateDocMeta': (input) => {
        metaCalls.push(input)
        const payload = input as { completed?: boolean; resetProgress?: boolean; customTitle?: string }
        if (payload.completed !== undefined) {
          doc.completed = payload.completed
        }
        if (payload.resetProgress) {
          doc.currentPage = 1
          doc.furthestPage = 1
          doc.scrollRatio = 0
          doc.completed = false
        }
        if (payload.customTitle !== undefined) {
          doc.customTitle = payload.customTitle || undefined
        }
        return { summary: doc }
      },
      'pdf.removeDocRecord': (input) => {
        removeCalls.push(input)
        return { removed: true }
      }
    }
  })

  view = await mount(panelModule, { host, locale: 'zh-CN' })
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])

  // Press hero "继续阅读" button
  await view.press({ role: 'button', text: '继续阅读' })
  assert.equal(openCalls.length, 1)
  assert.deepEqual(openCalls[0], {
    docId: 'sha_123456',
    workspaceId: 'ws-books',
    relativePath: 'books/ddia.pdf',
    page: 47,
    scrollRatio: 0.42
  })

  // Switch to annotations tab, open linked MD, and jump to annotation
  await view.select({ label: 'PDF 管理标签页' }, 'notes')
  await view.press({ role: 'button', text: '打开 MD' })
  assert.equal(openMdCalls.length, 1)
  assert.deepEqual(openMdCalls[0], {
    workspaceId: 'ws-books',
    relativePath: 'notes/storage-engines.md'
  })

  await view.press({ role: 'button', text: '跳转定位' })
  assert.equal(openCalls.length, 2)
  assert.deepEqual(openCalls[1], {
    docId: 'sha_123456',
    workspaceId: 'ws-books',
    relativePath: 'books/ddia.pdf',
    page: 47,
    annotationId: 'ann_lsm'
  })

  // Switch to MD 关联 tab: open linked MD page and jump back to PDF
  await view.select({ label: 'PDF 管理标签页' }, 'links')
  await view.press({ role: 'button', text: '打开 MD 页面' })
  assert.equal(openMdCalls.length, 2)
  await view.press({ role: 'button', text: '回到 PDF' })
  assert.equal(openCalls.length, 3)

  // Switch back to progress tab and mark completed
  await view.select({ label: 'PDF 管理标签页' }, 'progress')
  await view.press({ role: 'button', text: '标记读完' })
  assert.equal(metaCalls.length, 1)

  // Reset progress button works
  await view.press({ label: '重置 ddia.pdf 进度' })
  assert.equal(metaCalls.length, 2)

  // Delete requires two-step confirmation (first click must NOT call removeDocRecord)
  await view.press({ label: '删除 ddia.pdf 记录' })
  assert.equal(removeCalls.length, 0)
  await view.press({ role: 'button', text: '确认删除' })
  assert.equal(removeCalls.length, 1)

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
})

test('follows the host locale and switches the library language in place', async () => {
  const host = mockHost({
    capabilities: ['storage:own', 'settings:own', 'workspace:read', 'workspace:write'],
    requests: {
      'pdf.getSnapshot': () => ({
        workspaceId: null,
        workspaceName: null,
        index: { version: 1, lastActiveDocId: null, pendingJump: null, docs: {} },
        workspacePdfs: [],
        recentAnnotations: []
      })
    }
  })
  view = await mount(panelModule, { host, locale: 'en-US' })
  await view.select({ label: 'PDF library tabs' }, 'notes')
  await view.select({ label: 'Interface language' }, 'zh-CN')
  await view.select({ label: 'PDF 管理标签页' }, 'progress')
  await view.select({ label: '界面语言' }, 'auto')
  await view.select({ label: 'PDF library tabs' }, 'notes')
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
})

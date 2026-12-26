// Scenarios exercised by `orca plugin check . --json` against the real worker on a mock host.
import { defineCheck } from 'orca/testing'
import { STORAGE_INDEX_KEY, docStorageKey, type DocAnnotationsData, type LibraryIndex } from './types'

const sampleDocId = 'sha_a1b2c3d4e5f60718293a4b5c'

const populatedIndex: LibraryIndex = {
  version: 1,
  lastActiveDocId: sampleDocId,
  pendingJump: null,
  docs: {
    [sampleDocId]: {
      docId: sampleDocId,
      sha256: 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90',
      knownHashes: ['a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90'],
      title: 'Attention Is All You Need',
      fileName: 'Attention-Is-All-You-Need.pdf',
      relativePath: 'papers/Attention-Is-All-You-Need.pdf',
      workspaceId: 'ws-1',
      totalPages: 15,
      currentPage: 7,
      furthestPage: 9,
      scrollRatio: 0.38,
      zoomMode: 'fit-width',
      zoomScale: 1,
      rotation: 0,
      readingTheme: 'original',
      annotationCount: 2,
      bookmarkCount: 1,
      totalReadingSeconds: 1920,
      lastReadAt: 1_760_000_000_000,
      completed: false
    }
  }
}

const populatedAnnotations: DocAnnotationsData = {
  docId: sampleDocId,
  bookmarks: [
    {
      id: 'bm_1',
      page: 4,
      label: 'Scaled Dot-Product Attention 结构图',
      createdAt: 1_760_000_000_000
    }
  ],
  annotations: [
    {
      id: 'hl_1',
      kind: 'highlight',
      page: 3,
      color: 'yellow',
      rects: [{ x: 0.12, y: 0.25, w: 0.72, h: 0.025 }],
      quote: 'The Transformer relies entirely on self-attention to compute representations.',
      comment: '完全抛弃 RNN 循环结构的核心设计思想。',
      createdAt: 1_760_000_000_000,
      updatedAt: 1_760_000_000_000
    },
    {
      id: 'note_1',
      kind: 'note',
      page: 7,
      color: 'blue',
      point: { x: 0.82, y: 0.44 },
      comment: '对比多头注意力复杂度 O(n^2 · d)',
      createdAt: 1_760_000_000_100,
      updatedAt: 1_760_000_000_100
    }
  ]
}

export default defineCheck({
  empty: {
    results: {
      'workspace.readContext': null
    }
  },
  activeReading: {
    results: {
      'workspace.readContext': {
        workspaceId: 'ws-1',
        branch: 'main',
        displayName: 'research-papers',
        terminals: []
      },
      'workspace.list': {
        workspaces: [],
        truncated: false
      }
    },
    storage: {
      [STORAGE_INDEX_KEY]: populatedIndex as unknown as import('orca/host').JsonValue,
      [docStorageKey(sampleDocId)]: populatedAnnotations as unknown as import('orca/host').JsonValue
    }
  }
})

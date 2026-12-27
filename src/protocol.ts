import type { DocChanges } from './changes'
// Shared typed RPC & event contract between the PDF custom editor, the sidebar panel, and the worker.
import type {
  AnnotationSummaryItem,
  DocAnnotationsData,
  DocSummary,
  LibraryIndex,
  MdHeadingItem,
  PdfAnnotation,
  PdfBookmark,
  PendingJump,
  ReadingTheme,
  WorkspaceMdFile,
  WorkspacePdfFile,
  ZoomMode
} from './types'

export interface LibrarySnapshot {
  workspaceId: string | null
  workspaceName: string | null
  index: LibraryIndex
  workspacePdfs: WorkspacePdfFile[]
  recentAnnotations: AnnotationSummaryItem[]
}

export interface ResolveDocumentInput {
  locale?: string
  embedded?: PdfAnnotation[]
  sha256: string
  pdfFingerprint?: string
  metadataTitle?: string
  metadataAuthor?: string
  totalPages: number
}

export interface ResolveDocumentOutput {
  summary: DocSummary
  data: DocAnnotationsData
  pendingJump: PendingJump | null
}

export interface UpdateProgressInput {
  docId: string
  sha256?: string
  currentPage: number
  totalPages?: number
  scrollRatio: number
  zoomMode?: ZoomMode
  zoomScale?: number
  rotation?: 0 | 90 | 180 | 270
  readingTheme?: ReadingTheme
  readingDeltaSeconds?: number
  completed?: boolean
}

declare module 'orca' {
  interface PluginRequests {
    /** Sidebar: fetch workspace PDFs, reading progress index, and recent annotations. */
    'pdf.getSnapshot': {
      input: { rescan?: boolean; locale?: string } | undefined
      output: LibrarySnapshot
    }
    /** Editor: resolve or register an opened PDF by sha256 + fingerprint and return saved progress & annotations. */
    'pdf.resolveDocument': {
      input: ResolveDocumentInput
      output: ResolveDocumentOutput
    }
    /** Editor: persist reading progress and update status bar & open panels. */
    'pdf.updateProgress': {
      input: UpdateProgressInput
      output: { summary: DocSummary }
    }
    /** Editor / Panel: save updated annotations and/or bookmarks for a document. */
    'pdf.saveDocData': {
      input: {
        docId: string
        changes?: DocChanges
        annotations?: PdfAnnotation[]
        bookmarks?: PdfBookmark[]
      }
      output: { summary: DocSummary; data: DocAnnotationsData; conflicts: number }
    }
    /** Editor: register a new SHA-256 hash for an existing docId right before baking annotations into PDF bytes. */
    'pdf.registerBakedHash': {
      input: { docId: string; newSha256: string }
      output: { summary: DocSummary | null }
    }
    /** Panel: rename a document's display title or mark it completed / reset progress. */
    'pdf.updateDocMeta': {
      input: {
        docId: string
        customTitle?: string
        completed?: boolean
        resetProgress?: boolean
      }
      output: { summary: DocSummary | null }
    }
    /** Panel: delete saved progress and annotations record for a document from plugin storage. */
    'pdf.removeDocRecord': {
      input: { docId: string }
      output: { removed: boolean }
    }
    /** Panel: open a workspace PDF in Orca's editor tab, optionally jumping to a page or annotation. */
    'pdf.openDocument': {
      input: {
        docId?: string
        workspaceId?: string
        relativePath?: string
        page?: number
        scrollRatio?: number
        annotationId?: string
      }
      output: { opened: boolean; reason?: string }
    }
    /** Panel: export Markdown notes for one document or all documents. */
    'pdf.exportMarkdown': {
      input: { docId?: string }
      output: { markdown: string; suggestedName: string }
    }
    /** Editor: lazily list Markdown (.md) files in the focused workspace for linking. */
    'pdf.listWorkspaceMdFiles': {
      input: { rescan?: boolean } | undefined
      output: {
        workspaceId: string | null
        workspaceName: string | null
        files: WorkspaceMdFile[]
      }
    }
    /** Editor: read Markdown headings (# .. ###) from one selected .md file. */
    'pdf.readMdHeadings': {
      input: { workspaceId?: string; relativePath: string }
      output: { headings: MdHeadingItem[] }
    }
    /** Editor: append or insert a PDF excerpt/note under a heading in a workspace .md file. */
    'pdf.appendToMd': {
      input: {
        workspaceId?: string
        relativePath: string
        heading?: string
        createIfMissing?: boolean
        previousContent?: string
        content: string
      }
      output: {
        written: boolean
        relativePath: string
        workspaceId?: string
        reason?: string
      }
    }
    /** Editor / Panel: open a workspace .md file in an Orca editor tab. */
    'pdf.openMdFile': {
      input: { workspaceId?: string; relativePath: string }
      output: { opened: boolean; reason?: string }
    }
  }

  interface PluginPanelEvents {
    /** Broadcast whenever library progress, annotations, or workspace PDF list changes. */
    'pdf.libraryChanged': {
      lastActiveDocId: string | null
      updatedDocId?: string
      kind?: 'progress' | 'annotations' | 'meta' | 'workspace'
    }
    /** Broadcast to open PDF editor frames to navigate immediately to a specific page / annotation. */
    'pdf.navigate': {
      docId?: string
      sha256?: string
      page: number
      scrollRatio?: number
      annotationId?: string
    }
  }
}

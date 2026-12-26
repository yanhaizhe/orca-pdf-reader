// Minimal TypeScript declarations for vendored pdfjs-dist v4.10.38 ESM bundle.

export interface PageViewport {
  width: number
  height: number
  scale: number
  rotation: number
  viewBox: number[]
  transform: number[]
  clone(params?: { scale?: number; rotation?: number }): PageViewport
  convertToViewportPoint(x: number, y: number): [number, number]
  convertToPdfPoint(x: number, y: number): [number, number]
}

export interface TextItem {
  str: string
  dir: string
  transform: number[]
  width: number
  height: number
  fontName: string
  hasEOL: boolean
}

export interface TextContent {
  items: Array<TextItem | { type: string; id?: string }>
  styles: Record<string, unknown>
}

export interface RenderTask {
  promise: Promise<void>
  cancel(): void
}

export interface PDFAnnotationData {
  id?: string
  subtype?: string
  rect?: [number, number, number, number]
  url?: string
  unsafeUrl?: string
  dest?: string | unknown[] | null
  titleObj?: { str?: string }
  contentsObj?: { str?: string }
}

export interface PDFPageProxy {
  pageNumber: number
  rotate: number
  view: number[]
  getViewport(params: { scale: number; rotation?: number }): PageViewport
  render(params: {
    canvasContext: CanvasRenderingContext2D
    viewport: PageViewport
    transform?: number[]
    annotationMode?: number
  }): RenderTask
  getTextContent(): Promise<TextContent>
  getAnnotations(params?: { intent?: string }): Promise<PDFAnnotationData[]>
  cleanup(): void
}

export interface OutlineNode {
  title: string
  bold: boolean
  italic: boolean
  color: Uint8ClampedArray
  dest: string | unknown[] | null
  url: string | null
  items: OutlineNode[]
}

export interface PDFMetadataInfo {
  Title?: string
  Author?: string
  Subject?: string
  Keywords?: string
  Creator?: string
  Producer?: string
}

export interface PDFDocumentProxy {
  numPages: number
  fingerprints: [string, string | null]
  getPage(pageNumber: number): Promise<PDFPageProxy>
  getMetadata(): Promise<{ info: PDFMetadataInfo; metadata: unknown }>
  getOutline(): Promise<OutlineNode[] | null>
  getDestination(dest: string): Promise<unknown[] | null>
  getPageIndex(ref: unknown): Promise<number>
  destroy(): Promise<void>
}

export interface PDFDocumentLoadingTask {
  promise: Promise<PDFDocumentProxy>
  destroy(): Promise<void>
}

export const GlobalWorkerOptions: {
  workerSrc: string
}

export function getDocument(params: {
  data: Uint8Array | ArrayBuffer
  password?: string
  cMapUrl?: string
  cMapPacked?: boolean
  standardFontDataUrl?: string
  CMapReaderFactory?: new (params: {
    baseUrl?: string | null
    isCompressed?: boolean
  }) => {
    fetch(params: { name: string }): Promise<{ cMapData: Uint8Array; isCompressed: boolean }>
  }
  StandardFontDataFactory?: new (params: {
    baseUrl?: string | null
  }) => {
    fetch(params: { filename: string }): Promise<Uint8Array>
  }
  useWorkerFetch?: boolean
  isEvalSupported?: boolean
  verbosity?: number
}): PDFDocumentLoadingTask

export const AnnotationMode: {
  DISABLE: number
  ENABLE: number
  ENABLE_FORMS: number
  ENABLE_STORAGE: number
}

export const PasswordResponses: {
  NEED_PASSWORD: number
  INCORRECT_PASSWORD: number
}

export class TextLayer {
  constructor(params: {
    textContentSource: ReadableStream | Promise<TextContent> | TextContent
    container: HTMLElement
    viewport: PageViewport
  })
  render(): Promise<void>
  cancel(): void
}

export function setLayerDimensions(
  div: HTMLElement,
  viewport: PageViewport | { rawDims: { pageWidth: number; pageHeight: number } },
  mustFlip?: boolean,
  mustRotate?: boolean
): void

export const VerbosityLevel: {
  ERRORS: number
  WARNINGS: number
  INFOS: number
}

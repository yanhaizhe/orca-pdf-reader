// Minimal TypeScript declarations for vendored pdf-lib v1.17.1 ESM bundle.

export class PDFObject {}

export class PDFRef extends PDFObject {
  readonly objectNumber: number
  readonly generationNumber: number
}

export class PDFName extends PDFObject {
  static of(name: string): PDFName
  asString(): string
}

export class PDFString extends PDFObject {
  static of(value: string): PDFString
  static fromDate(date: Date): PDFString
  decodeText(): string
}

export class PDFHexString extends PDFObject {
  static fromText(value: string): PDFHexString
  decodeText(): string
}

export class PDFNumber extends PDFObject {
  static of(value: number): PDFNumber
  asNumber(): number
}

export class PDFBool extends PDFObject {
  static readonly True: PDFBool
  static readonly False: PDFBool
}

export class PDFArray extends PDFObject {
  size(): number
  get(index: number): PDFObject
  push(object: PDFObject): void
  remove(index: number): void
  asArray(): PDFObject[]
}

export class PDFDict extends PDFObject {
  get(key: PDFName): PDFObject | undefined
  set(key: PDFName, value: PDFObject): void
  delete(key: PDFName): boolean
  lookup(key: PDFName): PDFObject | undefined
}

export class PDFContext {
  obj(literal: unknown): PDFObject
  register(object: PDFObject): PDFRef
  lookup(ref: PDFObject | undefined): PDFObject | undefined
}

export class PDFPage {
  readonly node: PDFDict
  getSize(): { width: number; height: number }
  getRotation(): { angle: number }
  setRotation(rotation: { type: unknown; angle: number }): void
  getCropBox(): { x: number; y: number; width: number; height: number }
  getMediaBox(): { x: number; y: number; width: number; height: number }
  setCropBox(x: number, y: number, width: number, height: number): void
}

export class PDFDocument {
  readonly context: PDFContext
  readonly isEncrypted: boolean
  static load(
    pdf: Uint8Array | ArrayBuffer | string,
    options?: { ignoreEncryption?: boolean; updateMetadata?: boolean }
  ): Promise<PDFDocument>
  static create(): Promise<PDFDocument>
  getPages(): PDFPage[]
  getPageCount(): number
  addPage(size?: [number, number]): PDFPage
  setTitle(title: string): void
  save(options?: { useObjectStreams?: boolean }): Promise<Uint8Array>
}

export function rgb(red: number, green: number, blue: number): unknown
export function degrees(degreeAngle: number): { type: unknown; angle: number }

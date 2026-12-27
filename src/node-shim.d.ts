// Minimal Node built-in declarations for the build-less plugin worker (no @types/node required).
declare module 'node:fs' {
  export interface ReadStream {
    on(event: 'data', listener: (chunk: Uint8Array) => void): this
    on(event: 'end', listener: () => void): this
    on(event: 'error', listener: (err: Error) => void): this
    destroy(): void
  }
  export function createReadStream(path: string): ReadStream
}

declare module 'node:fs/promises' {
  export interface Dirent {
    name: string
    isDirectory(): boolean
    isFile(): boolean
    isSymbolicLink(): boolean
  }
  export interface Stats {
    size: number
    mtimeMs: number
    isFile(): boolean
    isDirectory(): boolean
  }
  export function readdir(
    path: string,
    options: { withFileTypes: true }
  ): Promise<Dirent[]>
  export function readdir(path: string): Promise<string[]>
  export function stat(path: string | URL): Promise<Stats>
  export function readFile(path: string | URL): Promise<Uint8Array>
  export function readFile(path: string | URL, encoding: 'utf8'): Promise<string>
  export function writeFile(path: string | URL, data: string | Uint8Array, encoding?: 'utf8'): Promise<void>
  export function mkdir(path: string | URL, options?: { recursive?: boolean }): Promise<string | undefined>
  export function mkdtemp(prefix: string): Promise<string>
  export function rm(path: string | URL, options?: { recursive?: boolean; force?: boolean }): Promise<void>
}

declare module 'node:os' {
  export function tmpdir(): string
}

declare module 'node:path' {
  export const sep: string
  export function join(...paths: string[]): string
  export function relative(from: string, to: string): string
  export function basename(path: string, ext?: string): string
  export function dirname(path: string): string
  export function extname(path: string): string
  export function resolve(...paths: string[]): string
}

declare module 'node:crypto' {
  export interface Hash {
    update(data: Uint8Array | string): Hash
    digest(encoding: 'hex'): string
  }
  export function createHash(algorithm: 'sha256'): Hash
}

import { t } from './locale'

// Pure-Web asset loaders for base64-encoded PDF.js CMap and standard font `.txt` files.
// Runs inside Orca's isolated frame without Node.js built-ins or external network access.

const SAFE_ASSET_NAME = /^[A-Za-z0-9._-]+$/

function assertSafeAssetName(name: string, label: string): void {
  if (!name || name.includes('..') || !SAFE_ASSET_NAME.test(name)) {
    throw new Error(t('{0} 文件名无效：{1}', label, name))
  }
}

export function decodeBase64ToBytes(base64: string): Uint8Array {
  const normalized = base64.replace(/\s+/g, '')
  const binary = atob(normalized)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i)
  }
  return bytes
}

export class TextEncodedCMapReaderFactory {
  private readonly baseUrl: string | null
  private readonly isCompressed: boolean

  constructor({
    baseUrl = null,
    isCompressed = true
  }: { baseUrl?: string | null; isCompressed?: boolean } = {}) {
    this.baseUrl = baseUrl
    this.isCompressed = isCompressed
  }

  async fetch({ name }: { name: string }): Promise<{ cMapData: Uint8Array; isCompressed: boolean }> {
    if (!this.baseUrl) {
      throw new Error(t('请设置 cMapUrl 和 cMapPacked 参数。'))
    }
    assertSafeAssetName(name, 'CMap')
    const url = `${this.baseUrl}${name}${this.isCompressed ? '.bcmap.txt' : '.txt'}`
    const response = await fetch(url)
    if (!response.ok) {
      throw new Error(t('无法加载 CMap 文件 {0}（HTTP {1}）', url, response.status))
    }
    const cMapData = decodeBase64ToBytes(await response.text())
    return { cMapData, isCompressed: this.isCompressed }
  }
}

export class TextEncodedStandardFontDataFactory {
  private readonly baseUrl: string | null

  constructor({ baseUrl = null }: { baseUrl?: string | null } = {}) {
    this.baseUrl = baseUrl
  }

  async fetch({ filename }: { filename: string }): Promise<Uint8Array> {
    if (!this.baseUrl) {
      throw new Error(t('请设置 standardFontDataUrl 参数。'))
    }
    assertSafeAssetName(filename, t('标准字体'))
    const url = `${this.baseUrl}${filename}.txt`
    const response = await fetch(url)
    if (!response.ok) {
      throw new Error(t('无法加载字体文件 {0}（HTTP {1}）', url, response.status))
    }
    return decodeBase64ToBytes(await response.text())
  }
}

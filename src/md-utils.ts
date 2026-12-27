import { translator, type Language } from './i18n'
// Pure Markdown utilities shared across worker, editor, and panel:
// heading extraction, section-aware insertion, excerpt formatting, and fast MD syntax detection.
import type { DocSummary, MdHeadingItem, PdfAnnotation } from './types'

/** Fast O(n) heuristic to check whether a comment actually uses Markdown formatting. */
export function hasMarkdownSyntax(text: string): boolean {
  if (!text) {
    return false
  }
  return /(^|\n)\s*(#{1,6}\s|[-*+]\s|\d+\.\s|>\s|```)|(\*\*|__|~~|`|\[[^\]]+\]\([^)]+\))/.test(
    text
  )
}

/** Extracts ATX headings (`#` .. `######`) outside fenced code blocks in O(n) single pass. */
export function extractMarkdownHeadings(markdown: string, maxHeadings = 120): MdHeadingItem[] {
  const lines = markdown.split(/\r?\n/)
  const headings: MdHeadingItem[] = []
  let inFence = false
  let fenceChar = ''

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/)
    if (fenceMatch) {
      const ch = fenceMatch[1][0]
      if (!inFence) {
        inFence = true
        fenceChar = ch
      } else if (ch === fenceChar) {
        inFence = false
        fenceChar = ''
      }
      continue
    }
    if (inFence) {
      continue
    }
    const match = line.match(/^(#{1,6})\s+(.+?)\s*#*\s*$/)
    if (match) {
      headings.push({
        level: match[1].length,
        text: match[2].trim(),
        line: i + 1
      })
      if (headings.length >= maxHeadings) {
        break
      }
    }
  }
  return headings
}

/**
 * Inserts `snippet` into `existingContent` under a matching ATX heading (before the next heading
 * of equal or higher level), or appends cleanly to EOF if no heading is specified / matched.
 */
export function insertMarkdownSnippet(
  existingContent: string,
  snippet: string,
  targetHeading?: string
): string {
  const cleanSnippet = snippet.trim()
  if (!cleanSnippet) {
    return existingContent
  }
  if (!existingContent.trim()) {
    if (targetHeading?.trim()) {
      return `## ${targetHeading.trim()}\n\n${cleanSnippet}\n`
    }
    return `${cleanSnippet}\n`
  }

  const normalizedHeading = targetHeading?.trim()
  if (!normalizedHeading) {
    const trimmedEnd = existingContent.replace(/\s+$/, '')
    return `${trimmedEnd}\n\n${cleanSnippet}\n`
  }

  const lines = existingContent.split(/\r?\n/)
  const headings = extractMarkdownHeadings(existingContent, 500)
  const targetIdx = headings.findIndex(
    (h) => h.text.toLowerCase() === normalizedHeading.toLowerCase()
  )

  if (targetIdx === -1) {
    const trimmedEnd = existingContent.replace(/\s+$/, '')
    return `${trimmedEnd}\n\n${cleanSnippet}\n`
  }

  const target = headings[targetIdx]
  let insertLineIdx = lines.length
  for (let j = targetIdx + 1; j < headings.length; j += 1) {
    if (headings[j].level <= target.level) {
      insertLineIdx = headings[j].line - 1
      break
    }
  }

  // Trim trailing blank lines right before the insertion point so spacing stays tidy.
  let splitIdx = insertLineIdx
  while (splitIdx > target.line && lines[splitIdx - 1].trim() === '') {
    splitIdx -= 1
  }

  const before = lines.slice(0, splitIdx).join('\n').replace(/\s+$/, '')
  const after = lines.slice(insertLineIdx).join('\n').replace(/^\s+/, '')
  return after ? `${before}\n\n${cleanSnippet}\n\n${after}\n` : `${before}\n\n${cleanSnippet}\n`
}

/** Formats a PDF highlight/annotation as a clean Markdown excerpt block for pasting or syncing into .md. */
export function formatAnnotationExcerptForMd(
  doc: Pick<DocSummary, 'docId' | 'customTitle' | 'fileName' | 'title' | 'relativePath'>,
  ann: PdfAnnotation,
  language: Language = 'zh-CN'
): string {
  const t = translator(language)
  const sep = language === 'en' ? ': ' : '：'
  const title = doc.customTitle || doc.fileName || doc.title || t('PDF 文档')
  const sourceRef = doc.relativePath ? `\`${doc.relativePath}\`` : t('《{0}》', title)
  const lines: string[] = []

  if (
    (ann.kind === 'highlight' || ann.kind === 'underline' || ann.kind === 'strikethrough') &&
    ann.quote.trim()
  ) {
    const quoted = ann.quote
      .trim()
      .split(/\r?\n/)
      .map((l) => `> ${l}`)
      .join('\n')
    lines.push(quoted)
    lines.push('>')
    lines.push('> — ' + t('来源') + sep + sourceRef + ' · ' + t('第 {0} 页', ann.page))
  } else {
    lines.push('- **' + t('来源') + '**' + sep + sourceRef + ' · ' + t('第 {0} 页', ann.page))
  }

  if (ann.comment.trim()) {
    lines.push('')
    lines.push(ann.comment.trim())
  }
  lines.push(`<!-- orca-pdf:${doc.docId}:p${ann.page}:${ann.id} -->`)
  return lines.join('\n')
}

// Keep the v1.2.0 end marker so previously exported excerpts remain addressable.
// The start marker records a digest of the last generated body, never user notes.
export function syncMarkdownExcerpt(
  existing: string, content: string, digest: (value: string) => string,
  heading?: string, previousContent?: string, language: Language = 'zh-CN'
): string {
  const t = translator(language)
  const eol = existing.includes('\r\n') ? '\r\n' : '\n'
  const normalize = (s: string) => s.replace(/\r\n/g, '\n')
  const snippet = normalize(content).trim()
  const marker = snippet.match(/\n(<!-- orca-pdf:([\w.-]+:p\d+:[\w.:-]+) -->)$/)
  if (!marker) {
    if (snippet.includes('<!-- orca-pdf:')) throw new Error(t('摘录标识无效，已保留原文件。'))
    return insertMarkdownSnippet(existing, content, heading)
  }
  const [, end, key] = marker
  const prefix = '<!-- orca-pdf-start:' + key + ' '
  const body = snippet.slice(0, -marker[0].length)
  if (body.includes('<!-- orca-pdf')) throw new Error(t('摘录中包含保留标识，已取消同步。'))
  const start = prefix + digest(body) + ' -->'
  const block = [start, body, end].join('\n')
  const text = normalize(existing)
  const endAt = text.indexOf(end)
  const startAt = text.indexOf(prefix)
  let replaceAt = startAt
  const conflict = () => new Error(t('摘录已被手动修改或存在重复标识，未覆盖原文。请打开 MD 核对。'))
  if (endAt < 0) {
    if (startAt >= 0) throw conflict()
    return normalize(insertMarkdownSnippet(text, block, heading)).replace(/\n/g, eol)
  }
  if (endAt !== text.lastIndexOf(end)) throw conflict()
  if (startAt < 0) {
    // A legacy excerpt has no start marker. Only migrate an exact known copy.
    const prev = normalize(previousContent ?? '').trim()
    const beforeEnd = text.slice(0, endAt + end.length)
    const found = [snippet, prev].find(s => s.endsWith(end) && beforeEnd.endsWith(s))
    if (!found) throw conflict()
    replaceAt = beforeEnd.length - found.length
  } else {
    const lineEnd = text.indexOf('\n', startAt)
    if (lineEnd < 0 || lineEnd >= endAt || startAt !== text.lastIndexOf(prefix)) throw conflict()
    const prior = text.slice(lineEnd + 1, endAt - 1)
    if (text.slice(startAt, lineEnd) !== prefix + digest(prior) + ' -->') throw conflict()
  }
  return (text.slice(0, replaceAt) + block + text.slice(endAt + end.length)).replace(/\n/g, eol)
}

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
  ann: PdfAnnotation
): string {
  const title = doc.customTitle || doc.fileName || doc.title || 'PDF 文档'
  const sourceRef = doc.relativePath ? `\`${doc.relativePath}\`` : `《${title}》`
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
    lines.push(`> — 来源：${sourceRef} · 第 ${ann.page} 页`)
  } else {
    lines.push(`- **来源**：${sourceRef} · 第 ${ann.page} 页`)
  }

  if (ann.comment.trim()) {
    lines.push('')
    lines.push(ann.comment.trim())
  }
  lines.push(`<!-- orca-pdf:${doc.docId}:p${ann.page}:${ann.id} -->`)
  return lines.join('\n')
}

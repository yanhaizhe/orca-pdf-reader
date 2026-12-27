import { t } from './locale'
// Lightweight, zero-dependency, XSS-safe Markdown-to-DOM renderer for annotation comments.
// Uses pure DOM construction (never innerHTML) with a fast plain-text path and linear scanning.
import { hasMarkdownSyntax } from '../src/md-utils'

export interface RenderMarkdownOptions {
  onOpenLink?: (url: string) => void
}

const SAFE_LINK_PROTOCOL = /^(https?:|mailto:)/i

function appendInlineMarkdown(
  parent: Node,
  text: string,
  options?: RenderMarkdownOptions
): void {
  // Single non-backtracking alternation for inline code, links, bold, strike, italic.
  const tokenRe =
    /`([^`\n]+)`|\[([^\]\n]+)\]\(([^)\s]+)\)|\*\*([^*\n]+)\*\*|~~([^~\n]+)~~|\*([^*\n]+)\*/g
  let lastIndex = 0
  let match: RegExpExecArray | null

  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIndex) {
      parent.appendChild(document.createTextNode(text.slice(lastIndex, match.index)))
    }

    if (match[1] !== undefined) {
      const code = document.createElement('code')
      code.className = 'md-inline-code'
      code.textContent = match[1]
      parent.appendChild(code)
    } else if (match[2] !== undefined && match[3] !== undefined) {
      const label = match[2]
      const url = match[3]
      if (SAFE_LINK_PROTOCOL.test(url)) {
        const a = document.createElement('a')
        a.className = 'md-link'
        a.href = url
        a.textContent = label
        a.title = url
        a.addEventListener('click', (e) => {
          e.preventDefault()
          e.stopPropagation()
          options?.onOpenLink?.(url)
        })
        parent.appendChild(a)
      } else {
        parent.appendChild(document.createTextNode(match[0]))
      }
    } else if (match[4] !== undefined) {
      const strong = document.createElement('strong')
      strong.textContent = match[4]
      parent.appendChild(strong)
    } else if (match[5] !== undefined) {
      const del = document.createElement('del')
      del.textContent = match[5]
      parent.appendChild(del)
    } else if (match[6] !== undefined) {
      const em = document.createElement('em')
      em.textContent = match[6]
      parent.appendChild(em)
    }

    lastIndex = tokenRe.lastIndex
  }

  if (lastIndex < text.length) {
    parent.appendChild(document.createTextNode(text.slice(lastIndex)))
  }
}

/**
 * Renders Markdown text into a DocumentFragment using safe DOM nodes.
 * Fast-paths plain text without Markdown syntax to minimize layout/GC overhead.
 */
export function renderMarkdownToFragment(
  source: string,
  options?: RenderMarkdownOptions
): DocumentFragment {
  const frag = document.createDocumentFragment()
  const trimmed = source.trim()
  if (!trimmed) {
    return frag
  }

  // Fast path for plain text notes without Markdown tokens
  if (!hasMarkdownSyntax(trimmed)) {
    const p = document.createElement('p')
    p.className = 'md-p'
    p.textContent = trimmed
    frag.appendChild(p)
    return frag
  }

  const lines = trimmed.split(/\r?\n/)
  let i = 0

  while (i < lines.length) {
    const line = lines[i]
    const trimmedLine = line.trim()

    if (!trimmedLine) {
      i += 1
      continue
    }

    // 1. Fenced code block ```
    const fenceStart = line.match(/^\s*```(.*)$/)
    if (fenceStart) {
      const codeLines: string[] = []
      i += 1
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) {
        codeLines.push(lines[i])
        i += 1
      }
      if (i < lines.length) {
        i += 1
      }
      const pre = document.createElement('pre')
      pre.className = 'md-pre'
      const code = document.createElement('code')
      code.textContent = codeLines.join('\n')
      pre.appendChild(code)
      frag.appendChild(pre)
      continue
    }

    // 2. ATX Heading (# .. ######)
    const headingMatch = line.match(/^\s*(#{1,6})\s+(.+?)\s*#*\s*$/)
    if (headingMatch) {
      const level = Math.min(4, Math.max(1, headingMatch[1].length))
      const h = document.createElement(`h${level + 2}`)
      h.className = `md-h md-h${level}`
      appendInlineMarkdown(h, headingMatch[2], options)
      frag.appendChild(h)
      i += 1
      continue
    }

    // 3. Blockquote (> ...)
    if (/^\s*>\s?/.test(line)) {
      const quoteLines: string[] = []
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ''))
        i += 1
      }
      const bq = document.createElement('blockquote')
      bq.className = 'md-quote'
      quoteLines.forEach((ql, idx) => {
        if (idx > 0) {
          bq.appendChild(document.createElement('br'))
        }
        appendInlineMarkdown(bq, ql, options)
      })
      frag.appendChild(bq)
      continue
    }

    // 4. Unordered or task list (- / * / +)
    if (/^\s*[-*+]\s+/.test(line)) {
      const ul = document.createElement('ul')
      ul.className = 'md-list'
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        const itemText = lines[i].replace(/^\s*[-*+]\s+/, '')
        const li = document.createElement('li')
        const taskMatch = itemText.match(/^\[( |x|X)\]\s+(.*)$/)
        if (taskMatch) {
          li.className = 'md-task-item'
          const box = document.createElement('span')
          box.className = taskMatch[1].toLowerCase() === 'x' ? 'md-checkbox checked' : 'md-checkbox'
          box.textContent = taskMatch[1].toLowerCase() === 'x' ? '☑' : '☐'
          li.appendChild(box)
          li.appendChild(document.createTextNode(' '))
          appendInlineMarkdown(li, taskMatch[2], options)
        } else {
          appendInlineMarkdown(li, itemText, options)
        }
        ul.appendChild(li)
        i += 1
      }
      frag.appendChild(ul)
      continue
    }

    // 5. Ordered list (1. ...)
    if (/^\s*\d+\.\s+/.test(line)) {
      const ol = document.createElement('ol')
      ol.className = 'md-list md-ol'
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        const itemText = lines[i].replace(/^\s*\d+\.\s+/, '')
        const li = document.createElement('li')
        appendInlineMarkdown(li, itemText, options)
        ol.appendChild(li)
        i += 1
      }
      frag.appendChild(ol)
      continue
    }

    // 6. Regular paragraph (merge consecutive non-special lines)
    const paraLines: string[] = []
    while (
      i < lines.length &&
      lines[i].trim() !== '' &&
      !/^\s*(```|#{1,6}\s|>\s?|[-*+]\s+|\d+\.\s+)/.test(lines[i])
    ) {
      paraLines.push(lines[i])
      i += 1
    }
    const p = document.createElement('p')
    p.className = 'md-p'
    paraLines.forEach((pl, idx) => {
      if (idx > 0) {
        p.appendChild(document.createElement('br'))
      }
      appendInlineMarkdown(p, pl, options)
    })
    frag.appendChild(p)
  }

  return frag
}

export type MdFormatAction = 'bold' | 'italic' | 'code' | 'codeblock' | 'list' | 'task' | 'quote' | 'link'

/** Applies quick Markdown formatting around the current textarea selection. */
export function applyMarkdownFormatToTextarea(
  ta: HTMLTextAreaElement,
  action: MdFormatAction
): void {
  const start = ta.selectionStart ?? 0
  const end = ta.selectionEnd ?? start
  const value = ta.value
  const selected = value.slice(start, end)

  let replacement = ''
  let nextStart = start
  let nextEnd = end

  switch (action) {
    case 'bold': {
      const inner = selected || t('加粗内容')
      replacement = `**${inner}**`
      nextStart = start + 2
      nextEnd = nextStart + inner.length
      break
    }
    case 'italic': {
      const inner = selected || t('斜体内容')
      replacement = `*${inner}*`
      nextStart = start + 1
      nextEnd = nextStart + inner.length
      break
    }
    case 'code': {
      const inner = selected || 'code'
      replacement = `\`${inner}\``
      nextStart = start + 1
      nextEnd = nextStart + inner.length
      break
    }
    case 'codeblock': {
      const inner = selected || '// code'
      const prefix = start > 0 && value[start - 1] !== '\n' ? '\n' : ''
      replacement = `${prefix}\`\`\`\n${inner}\n\`\`\`\n`
      nextStart = start + prefix.length + 4
      nextEnd = nextStart + inner.length
      break
    }
    case 'list': {
      const inner = selected || t('列表项')
      replacement = inner
        .split('\n')
        .map((l) => `- ${l}`)
        .join('\n')
      nextStart = start + 2
      nextEnd = start + replacement.length
      break
    }
    case 'task': {
      const inner = selected || t('待办事项')
      replacement = inner
        .split('\n')
        .map((l) => `- [ ] ${l}`)
        .join('\n')
      nextStart = start + 6
      nextEnd = start + replacement.length
      break
    }
    case 'quote': {
      const inner = selected || t('引用内容')
      replacement = inner
        .split('\n')
        .map((l) => `> ${l}`)
        .join('\n')
      nextStart = start + 2
      nextEnd = start + replacement.length
      break
    }
    case 'link': {
      const inner = selected || t('链接文字')
      replacement = `[${inner}](https://)`
      nextStart = start + inner.length + 3
      nextEnd = nextStart + 8
      break
    }
  }

  ta.value = value.slice(0, start) + replacement + value.slice(end)
  ta.focus()
  ta.setSelectionRange(nextStart, nextEnd)
}

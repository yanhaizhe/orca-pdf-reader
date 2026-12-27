import { isMessage, translator, type Language, type Translate } from '../src/i18n'

export let language: Language = 'zh-CN'
export let t = translator(language)

// Bind only the initial markup. Text loaded from PDFs, notes and the file tree
// is never scanned, even when switching languages with a document open.
export function bindEditorLanguage(root: HTMLElement) {
  const bindings: Array<(translate: Translate) => void> = []
  for (const element of root.querySelectorAll('*')) {
    for (const attr of ['title', 'placeholder', 'aria-label']) {
      const value = element.getAttribute(attr)
      if (value && isMessage(value)) bindings.push(tr => element.setAttribute(attr, tr(value)))
    }
    for (const node of element.childNodes) {
      if (node.nodeType !== Node.TEXT_NODE) continue
      const value = node.textContent?.trim()
      if (value && isMessage(value)) bindings.push(tr => { node.textContent = tr(value) })
    }
  }
  return (next: Language) => {
    language = next
    t = translator(next)
    document.documentElement.lang = next
    for (const bind of bindings) bind(t)
  }
}

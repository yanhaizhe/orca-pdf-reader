import { t } from './locale'
import type { PDFDocumentProxy, RenderTask } from '../vendor/pdfjs/pdf.mjs'

// The grid keeps lightweight page buttons, but canvases exist only inside
// the visible range plus one screen of overscan. Never cancel main page renders.
export function createThumbnails(
  root: HTMLElement, doc: PDFDocumentProxy, rotation: number, jump: (page: number) => void
) {
  const buttons: HTMLButtonElement[] = []
  const pending = new Set<HTMLButtonElement>()
  const nearby = new Set<HTMLButtonElement>()
  const running = new Map<HTMLButtonElement, RenderTask | null>()
  let disposed = false
  let selected: HTMLButtonElement | undefined

  async function draw(btn: HTMLButtonElement) {
    running.set(btn, null)
    try {
      const page = await doc.getPage(Number(btn.dataset.page))
      if (disposed || !nearby.has(btn)) return
      const angle = (page.rotate + rotation) % 360
      const base = page.getViewport({ scale: 1, rotation: angle })
      const scale = Math.min(112 / base.width, 144 / base.height) * Math.min(devicePixelRatio || 1, 2)
      const viewport = page.getViewport({ scale, rotation: angle })
      const canvas = document.createElement('canvas')
      canvas.width = Math.max(1, Math.ceil(viewport.width))
      canvas.height = Math.max(1, Math.ceil(viewport.height))
      const ctx = canvas.getContext('2d', { alpha: false })
      if (!ctx) return
      const task = page.render({ canvasContext: ctx, viewport })
      running.set(btn, task)
      await task.promise
      if (!disposed && nearby.has(btn)) btn.firstElementChild!.replaceChildren(canvas)
    } catch (err) {
      if (!disposed && nearby.has(btn) && (err as Error).name !== 'RenderingCancelledException') {
        btn.firstElementChild!.textContent = t('预览不可用')
      }
    } finally {
      running.delete(btn)
      pump()
    }
  }

  function pump() {
    if (disposed) return
    for (const btn of pending) {
      if (running.size >= 2) break
      if (running.has(btn)) continue
      pending.delete(btn)
      if (!btn.querySelector('canvas')) void draw(btn)
    }
  }

  const observer = new IntersectionObserver(entries => {
    for (const entry of entries) {
      const button = entry.target as HTMLButtonElement
      if (entry.isIntersecting) {
        nearby.add(button)
        pending.add(button)
      } else {
        nearby.delete(button)
        pending.delete(button)
        running.get(button)?.cancel()
        const canvas = button.querySelector('canvas')
        if (canvas) {
          canvas.width = canvas.height = 0
          canvas.remove()
        }
      }
    }
    pump()
  }, { root, rootMargin: '320px 0px' })

  const grid = document.createElement('div')
  grid.className = 'thumbnail-grid'
  for (let page = 1; page <= doc.numPages; page++) {
    const btn = document.createElement('button')
    btn.className = 'thumbnail'
    btn.type = 'button'
    btn.dataset.page = String(page)
    btn.setAttribute('aria-label', t('跳到第 {0} 页', page))
    const preview = document.createElement('span')
    preview.className = 'thumbnail-preview'
    btn.append(preview, String(page))
    btn.addEventListener('click', () => jump(page))
    grid.appendChild(btn)
    buttons.push(btn)
    observer.observe(btn)
  }
  root.appendChild(grid)
  // Changing window or language can change the number of columns.
  const resize = new ResizeObserver(() => selected?.scrollIntoView({ block: 'nearest' }))
  resize.observe(grid)
  return {
    select(page: number) {
      const next = buttons[page - 1]
      if (!next || selected === next) return
      selected?.removeAttribute('aria-current')
      selected = next
      selected.setAttribute('aria-current', 'page')
      selected.scrollIntoView({ block: 'nearest' })
    },
    destroy() {
      disposed = true
      observer.disconnect()
      resize.disconnect()
      pending.clear()
      nearby.clear()
      for (const task of running.values()) task?.cancel()
      for (const canvas of grid.querySelectorAll('canvas')) canvas.width = canvas.height = 0
      grid.remove()
    }
  }
}

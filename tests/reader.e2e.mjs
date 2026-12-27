// Standalone smoke test. All requests are fulfilled in memory, including a
// generated PDF and an isolated Orca frame host with cross-tab local storage.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createRequire, stripTypeScriptTypes } from 'node:module'
import { PDFDocument, PDFName, PDFHexString } from '../vendor/pdflib/pdf-lib.mjs'

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || 'playwright')
const pdf = await PDFDocument.create()
const pages = Array.from({ length: 24 }, (_, i) => {
  const page = pdf.addPage([500, 650])
  page.drawText('Research chapter ' + (i + 1), { x: 50, y: 550, size: 20 })
  return page
})
const ctx = pdf.context
const outline = ctx.obj({ Type: 'Outlines', Count: 2 })
const root = ctx.register(outline)
const chapter = ctx.obj({
  Title: PDFHexString.fromText('Methods'), Parent: root, Count: 1,
  Dest: [pages[2].ref, 'Fit']
})
const chapterRef = ctx.register(chapter)
const section = ctx.register(ctx.obj({
  Title: PDFHexString.fromText('Details'), Parent: chapterRef,
  Dest: [pages[7].ref, 'Fit']
}))
for (const key of ['First', 'Last']) {
  outline.set(PDFName.of(key), chapterRef)
  chapter.set(PDFName.of(key), section)
}
pdf.catalog.set(PDFName.of('Outlines'), root)
const source = Buffer.from(await pdf.save())
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN })
const errors = []
try {
  const context = await browser.newContext({ viewport: { width: 1240, height: 820 } })
  await context.route('**/*', async route => {
    const { pathname } = new URL(route.request().url())
    if (pathname === '/sample.pdf') return route.fulfill({ body: source, contentType: 'application/pdf' })
    if (!/^\/(editor|src|vendor)\//.test(pathname)) return route.abort()
    const path = /\.\w+$/.test(pathname) ? pathname : pathname + '.ts'
    const file = new URL('..' + path, import.meta.url)
    const data = await readFile(file)
    const contentType = path.endsWith('.css') ? 'text/css' :
      path.endsWith('.html') ? 'text/html' : 'text/javascript'
    const body = path.endsWith('.ts') ? stripTypeScriptTypes(data.toString()) : data
    await route.fulfill({ contentType: contentType + ';charset=utf-8', body })
  })
  await context.addInitScript(() => {
    const noop = () => ({ dispose() {} })
    const listeners = new Set()
    const notify = () => listeners.forEach(fn => fn({ key: 'language' }))
    window.addEventListener('storage', event => {
      if (event.key === 'pref') notify()
    })
    window.orca = {
      locale: new URL(location.href).searchParams.get('locale'),
      on: noop,
      settings: {
        get: async key => {
          const language = localStorage.getItem('pref') || 'auto'
          return key ? language : { language }
        },
        set: async (key, value) => {
          if (key !== 'language') throw new Error(key)
          localStorage.setItem('pref', value)
          notify()
        },
        onDidChange: fn => { listeners.add(fn); return noop() }
      },
      files: { saveAs: async ({ data }) => { window.exported = data; return { status: 'saved' } } },
      document: {
        get: async () => ({
          version: 1, readOnly: false, content: {
            kind: 'bytes', bytes: await (await fetch('/sample.pdf')).arrayBuffer()
          }
        }),
        onDidChange: noop,
        applyEdit: async ({ content }) => { window.baked = content.bytes }
      },
      storage: {
        get: async key => JSON.parse(localStorage.getItem(key)),
        set: async (key, value) => localStorage.setItem(key, JSON.stringify(value)),
        onDidChange: handler => window.addEventListener('storage', handler)
      }
    }
  })
  const open = async (locale = 'zh-CN') => {
    const tab = await context.newPage()
    tab.setDefaultTimeout(6000)
    tab.on('pageerror', err => { errors.push(err); console.error(err) })
    await tab.goto('https://reader.test/editor/index.html?locale=' + locale)
    await tab.locator('.pdf-canvas').first().waitFor()
    return tab
  }
  const tab = await open()
  const upload = async input => tab.locator('#input-import-json').setInputFiles({
    name: 'backup.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(input))
  })
  const backup = {
    version: 1,
    annotations: [{ kind: 'note', id: 'pin1', point: { x: .4, y: .4 }, page: 1, comment: 'Hello' }],
    bookmarks: [{ page: 1, label: 'A bookmark' }]
  }
  await upload({ ...backup, summary: { sha256: 'unrelated' } })
  await tab.getByText(/指纹或页数与当前 PDF 不符/).waitFor()
  await upload(backup)
  await tab.getByRole('button', { name: '确认合并' }).click()
  const pin = tab.locator('[data-annot-id="pin1"]').first()
  await pin.waitFor()
  assert.match(await tab.locator('#btn-bookmark').innerText(), /已签/)
  await tab.locator('#btn-undo').click()
  await pin.waitFor({ state: 'detached' })
  assert.match(await tab.locator('#btn-bookmark').innerText(), /书签/)
  await tab.locator('#btn-redo').click()
  await pin.waitFor()
  const conflicts = {
    ...backup, annotations: [{ ...backup.annotations[0], comment: 'Replacing' }],
    bookmarks: [{ page: 1, label: 'Alternate' }]
  }
  await upload(conflicts)
  await tab.getByText(/冲突 2 项/).waitFor()
  await tab.getByRole('button', { name: '确认合并' }).click()
  assert.match(await pin.getAttribute('title'), /Hello/)
  await upload(conflicts)
  await tab.locator('#import-overwrite').check()
  await tab.getByRole('button', { name: '确认合并' }).click()
  await tab.locator('[title*="Replacing"]').waitFor()
  await tab.locator('#btn-undo').click()
  await tab.locator('[title*="Hello"]').waitFor()
  await tab.locator('#btn-export-menu').click()
  await tab.locator('#action-bake-pdf').click()
  await tab.waitForFunction(() => window.baked)
  const baked = await tab.evaluate(() => Array.from(new Uint8Array(window.baked)))
  await tab.evaluate(() => localStorage.clear())
  await context.route('**/sample.pdf', route => route.fulfill({ body: Buffer.from(baked) }))
  await tab.reload()
  await pin.waitFor()
  const other = await open()
  await Promise.all([tab, other].map(async (t, i) => {
    await t.locator('#tool-note').click()
    await t.locator('.pdf-page-slot').first().click({ position: { x: 120 + 100 * i, y: 120 } })
    await t.locator('#note-modal-textarea').fill('tab ' + i)
    await t.locator('#btn-modal-save').click()
  }))
  for (const t of [tab, other]) {
    await t.waitForFunction(() => document.querySelector('#tab-btn-annots').textContent.includes('(3)'))
  }
  // Edit the same record from two stale dialogs. Both texts must survive.
  for (const [i, t] of [tab, other].entries()) {
    await t.locator('#tool-select').click()
    await t.locator('[data-annot-id="pin1"]').click()
    await t.locator('#note-modal-textarea').fill('simultaneous ' + i)
  }
  for (const t of [tab, other]) await t.locator('#btn-modal-save').click()
  for (const t of [tab, other]) {
    await t.locator('[title*="simultaneous 0"]').waitFor()
    await t.locator('[title*="simultaneous 1"]').waitFor()
  }
  await other.close()
  console.log('OK: import, undo, redo, embedded recovery and concurrent edits')
  const expectPage = async n => tab.waitForFunction(page => {
    const viewport = document.querySelector('#viewport-scroll').getBoundingClientRect()
    const canvas = document.querySelector('.pdf-page-slot[data-page="' + page + '"] canvas.pdf-canvas')
    if (!canvas) return false
    const rect = canvas.getBoundingClientRect()
    const focalPoint = viewport.top + Math.min(140, viewport.height * 0.28)
    return Number(document.querySelector('#input-page').value) === page &&
      rect.top < focalPoint && rect.bottom > focalPoint
  }, n)
  const screenshot = async name => {
    if (process.env.PDF_SHOTS) await tab.screenshot({ path: process.env.PDF_SHOTS + '/' + name + '.png' })
  }
  await tab.locator('#btn-toggle-drawer').click()
  await tab.getByText('Details', { exact: true }).waitFor()
  await tab.getByRole('button', { name: '折叠 Methods' }).click()
  assert.equal(await tab.getByText('Details', { exact: true }).count(), 0)
  await tab.locator('#input-outline').fill('det')
  await tab.getByText('Details', { exact: true }).click()
  await expectPage(8)
  await tab.locator('#btn-outline-current').click()
  assert.match(await tab.locator('[aria-current=location]').innerText(), /Details/)
  await tab.locator('#btn-back').click()
  await expectPage(1)
  await tab.keyboard.press('Alt+ArrowRight')
  await expectPage(8)
  await tab.getByRole('tab', { name: '缩略图' }).click()
  await tab.locator('.thumbnail[aria-current] canvas').waitFor()
  assert.ok(await tab.locator('.thumbnail canvas').count() < pages.length)
  await tab.getByRole('button', { name: '跳到第 6 页', exact: true }).click()
  await expectPage(6)
  await screenshot('thumbnails')
  await tab.locator('#btn-rotate').click()
  await tab.waitForFunction(() => {
    const canvas = document.querySelector('.thumbnail[aria-current] canvas')
    return canvas && canvas.width > canvas.height
  })
  for (let i = 0; i < 3; i++) await tab.locator('#btn-rotate').click()
  await expectPage(6)
  await tab.keyboard.press('i')
  await tab.locator('#btn-exit-immersive').waitFor()
  assert.ok(!await tab.locator('.toolbar').isVisible())
  assert.ok(!await tab.locator('#side-drawer').isVisible())
  if (await tab.locator('#btn-fullscreen').isVisible()) {
    await tab.locator('#btn-fullscreen').click()
    await tab.waitForFunction(() => document.fullscreenElement !== null)
    await tab.locator('#btn-fullscreen').click()
    await tab.waitForFunction(() => !document.fullscreenElement)
  }
  await tab.keyboard.press('Escape')
  await tab.locator('.thumbnail[aria-current] canvas').waitFor()
  await expectPage(6)
  await tab.keyboard.press('Control+f')
  await tab.locator('#input-search').fill('research')
  await tab.locator('[data-match="23"]').waitFor()
  await tab.locator('[data-match="11"]').click()
  await expectPage(12)
  await tab.locator('#btn-search-next').click()
  await expectPage(13)
  await screenshot('results')
  await tab.locator('#input-search').fill('no such text')
  await tab.locator('#input-search').press('Enter')
  await tab.getByText(/没有匹配的文字/).waitFor()
  await tab.locator('#input-search').fill('chapter 24')
  await tab.locator('#input-search').press('Escape')
  assert.ok(!await tab.locator('#search-bar').isVisible())
  await tab.locator('.thumbnail[aria-current] canvas').waitFor()
  await tab.locator('#btn-back').click()
  await expectPage(12)
  await tab.setViewportSize({ width: 450, height: 720 })
  await tab.getByRole('tab', { name: '目录', exact: true }).click()
  await tab.waitForFunction(() =>
    document.querySelector('#viewport-scroll').scrollWidth <= document.querySelector('#viewport-scroll').clientWidth)
  await screenshot('narrow')
  assert.ok(await tab.locator('.toolbar').evaluate(el => el.scrollWidth <= el.clientWidth))
  console.log('OK: outline, history, lazy thumbnails, immersive mode, search and narrow layout')
  await tab.locator('#btn-bookmark').click()
  await tab.getByRole('tab', { name: '书签 (1)' }).click()
  await tab.getByText('★ 第 12 页', { exact: true }).waitFor()
  await tab.selectOption('#select-language', 'en')
  await tab.getByText('★ Page 12', { exact: true }).waitFor()
  await tab.waitForFunction(() => document.documentElement.lang === 'en')
  await expectPage(12)
  await tab.getByRole('tab', { name: 'Thumbnails' }).click()
  await tab.locator('.thumbnail[aria-current] canvas').waitFor()
  await screenshot('english-narrow')
  assert.ok(await tab.locator('.toolbar').evaluate(el => el.scrollWidth <= el.clientWidth))
  await tab.setViewportSize({ width: 1240, height: 820 })
  await expectPage(12)
  await tab.waitForFunction(() => document.querySelector('.pdf-canvas')?.clientWidth > 500)
  await expectPage(12)
  await tab.locator('.thumbnail[aria-current] canvas').waitFor()
  assert.ok(await tab.locator('.thumbnail[aria-current]').evaluate(button => {
    const rect = button.getBoundingClientRect()
    return rect.top >= 0 && rect.bottom <= innerHeight
  }))
  await screenshot('english')
  const untranslated = await tab.evaluate(() =>
    Array.from(document.querySelectorAll('[title], [placeholder], [aria-label]'))
      .flatMap(el => ['title', 'aria-label', 'placeholder'].map(a => el.getAttribute(a)))
      .filter(text => text && /[\u4e00-\u9fff]/.test(text)))
  assert.deepEqual(untranslated, [])
  await tab.locator('#btn-export-menu').click()
  await tab.locator('#action-export-md').click()
  await tab.waitForFunction(() => window.exported)
  const notes = await tab.evaluate(() => window.exported)
  assert.match(notes, /Reading notes/)
  assert.match(notes, /### Page 1/)
  assert.match(notes, /- \*\*Page 12\*\*\n/)
  assert.match(notes, /simultaneous 0/)
  await tab.getByRole('button', { name: 'Go to page 1', exact: true }).click()
  await expectPage(1)
  await tab.locator('.annot-pin[title*="tab 0"]').click()
  await tab.locator('#note-modal-textarea').fill('简体中文 · My draft {0}')
  await screenshot('english-note')
  await tab.setViewportSize({ width: 360, height: 720 })
  await tab.locator('#btn-toggle-md-picker').click()
  await screenshot('english-note-narrow')
  assert.ok(await tab.locator('.note-modal').evaluate(el => el.scrollWidth <= el.clientWidth))
  await tab.locator('#btn-toggle-md-picker').click()
  const second = await open('en-US')
  assert.equal(await second.locator('#select-language').inputValue(), 'en')
  const leftovers = await second.evaluate(() => {
    // Check initial markup including hidden menus and dialogs, excluding language names.
    const root = document.getElementById('reader-shell').cloneNode(true)
    root.querySelector('#select-language').remove()
    return root.textContent.match(/[\u4e00-\u9fff]+/g) || []
  })
  assert.deepEqual(leftovers, [])
  await second.selectOption('#select-language', 'zh-CN')
  await tab.getByText('选择 MD ▾').waitFor()
  assert.equal(await tab.locator('#note-modal-textarea').inputValue(), '简体中文 · My draft {0}')
  await second.selectOption('#select-language', 'auto')
  await second.waitForFunction(() => document.documentElement.lang === 'en')
  await tab.waitForFunction(() => document.getElementById('select-language').value === 'auto')
  assert.equal(await tab.locator('html').getAttribute('lang'), 'zh-CN')
  await second.close()
  console.log('OK: English UI, Markdown export, language preferences and draft preservation')
  assert.deepEqual(errors, [])
} finally {
  await browser.close()
}

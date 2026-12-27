import { languageSetting, resolveLanguage, translator, type LanguageSetting, type Translate } from './i18n'
// Right-sidebar components panel ("PDF 书架与笔记"): displays reading progress across documents,
// continues reading at exact saved page/scroll offset, lists workspace PDFs, and browses/exports annotations.
import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Card,
  EmptyState,
  env,
  Select,
  settings,
  files,
  Heading,
  IconButton,
  Input,
  Markdown,
  on,
  plugin,
  Progress,
  read,
  RelativeTime,
  Row,
  Separator,
  set,
  Spinner,
  Stack,
  Tab,
  Tabs,
  Text,
  ui,
  type PanelContext
} from 'orca'
import { hasMarkdownSyntax } from './md-utils'
import type { LibrarySnapshot } from './protocol'
import {
  colorLabelFor,
  annotationKindLabel,
  cleanJson,
  computeProgressPercent,
  createEmptyLibraryIndex,
  formatReadingDuration,
  type AnnotationSummaryItem,
  type DocSummary,
  type MdLinkRef,
  type WorkspacePdfFile
} from './types'

const languageAtom = atom<LanguageSetting>('auto')
const panelLanguage = () => resolveLanguage(read(languageAtom), env.locale)
const t: Translate = (key, ...values) => translator(panelLanguage())(key, ...values)

async function chooseLanguage(value: string) {
  const pref = languageSetting(value)
  try {
    await settings.set('language', pref)
    set(languageAtom, pref)
    set(bannerAtom, null)
  } catch {
    set(bannerAtom, { tone: 'danger', message: t('无法保存语言设置。') })
  }
}

const snapshotAtom = atom<LibrarySnapshot>({
  workspaceId: null,
  workspaceName: null,
  index: createEmptyLibraryIndex(),
  workspacePdfs: [],
  recentAnnotations: []
})

const loadingAtom = atom<boolean>(true)
const activeTabAtom = atom('activeTab', 'progress', { persist: 'plugin' })
const searchQueryAtom = atom('searchQuery', '')
const confirmDeleteDocIdAtom = atom<string | null>(null)
const renamingDocIdAtom = atom<string | null>(null)
const renameDraftAtom = atom<string>('')
const bannerAtom = atom<{
  tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger'
  message: string
} | null>(null)

function formatFileSize(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

async function refreshSnapshot(rescan = false, silent = false): Promise<void> {
  if (!silent) {
    set(loadingAtom, true)
  }
  try {
    const snap = await plugin.request('pdf.getSnapshot', { rescan, locale: env.locale })
    set(snapshotAtom, snap)
  } catch (err) {
    set(bannerAtom, {
      tone: 'danger',
      message: err instanceof Error ? err.message : t('加载 PDF 书架数据失败')
    })
  } finally {
    if (!silent) {
      set(loadingAtom, false)
    }
  }
}

async function openDocInEditor(params: {
  docId?: string
  workspaceId?: string
  relativePath?: string
  page?: number
  scrollRatio?: number
  annotationId?: string
}): Promise<void> {
  set(bannerAtom, null)
  const res = await plugin.request('pdf.openDocument', cleanJson(params))
  if (!res.opened && res.reason) {
    set(bannerAtom, { tone: 'warning', message: res.reason })
  }
}

async function openMdInEditor(link: MdLinkRef): Promise<void> {
  set(bannerAtom, null)
  const res = await plugin.request(
    'pdf.openMdFile',
    cleanJson({
      ...(link.workspaceId ? { workspaceId: link.workspaceId } : {}),
      relativePath: link.relativePath
    })
  )
  if (!res.opened && res.reason) {
    set(bannerAtom, { tone: 'warning', message: res.reason })
  }
}

async function toggleCompleted(doc: DocSummary): Promise<void> {
  await plugin.request(
    'pdf.updateDocMeta',
    cleanJson({
      docId: doc.docId,
      completed: !doc.completed
    })
  )
  await refreshSnapshot(false, true)
}

async function resetDocProgress(doc: DocSummary): Promise<void> {
  await plugin.request(
    'pdf.updateDocMeta',
    cleanJson({
      docId: doc.docId,
      resetProgress: true
    })
  )
  set(bannerAtom, { tone: 'accent', message: t('已重置阅读进度至第 1 页（批注与书签已保留）') })
  await refreshSnapshot(false, true)
}

async function saveRename(docId: string): Promise<void> {
  const nextTitle = read(renameDraftAtom).trim()
  await plugin.request(
    'pdf.updateDocMeta',
    cleanJson({
      docId,
      customTitle: nextTitle
    })
  )
  set(renamingDocIdAtom, null)
  set(renameDraftAtom, '')
  await refreshSnapshot(false, true)
}

async function removeRecord(docId: string): Promise<void> {
  set(confirmDeleteDocIdAtom, null)
  await plugin.request('pdf.removeDocRecord', { docId })
  set(bannerAtom, { tone: 'neutral', message: t('已移除该文档的阅读进度与批注记录') })
  await refreshSnapshot(false, true)
}

async function exportMarkdownNotes(docId?: string): Promise<void> {
  try {
    const { markdown, suggestedName } = await plugin.request(
      'pdf.exportMarkdown',
      cleanJson(docId ? { docId } : {})
    )
    const res = await files.saveAs({
      suggestedName,
      mimeType: 'text/markdown',
      data: markdown
    })
    if (res.status === 'saved') {
      set(bannerAtom, { tone: 'success', message: t('已导出阅读笔记：{0}', suggestedName) })
    }
  } catch (err) {
    set(bannerAtom, {
      tone: 'warning',
      message: err instanceof Error ? err.message : t('导出笔记失败')
    })
  }
}

export function setup(ctx: PanelContext): () => void {
  let debounceTimer: ReturnType<typeof setTimeout> | null = null

  const scheduleRefresh = (delayMs: number): void => {
    if (debounceTimer) {
      clearTimeout(debounceTimer)
    }
    debounceTimer = setTimeout(() => {
      debounceTimer = null
      void refreshSnapshot(false, true)
    }, delayMs)
  }

  async function refreshLanguage() {
    const value = await settings.get('language').catch(() => 'auto')
    if (!ctx.signal.aborted) {
      set(languageAtom, languageSetting(value))
      set(bannerAtom, null)
    }
  }
  void refreshLanguage()
  ctx.subscriptions.push(
    settings.onDidChange(({ key }) => {
      if (key === 'language') void refreshLanguage()
    }),
    plugin.on('pdf.libraryChanged', (payload) => {
      if (payload?.kind === 'progress') {
        scheduleRefresh(600)
      } else {
        scheduleRefresh(80)
      }
    }),
    on('workspace.changed', () => {
      void refreshSnapshot(true)
    })
  )
  void refreshSnapshot(false)

  return () => {
    if (debounceTimer) {
      clearTimeout(debounceTimer)
      debounceTimer = null
    }
  }
}

function renderContinueHero(doc: DocSummary) {
  const title = doc.customTitle || doc.fileName || doc.title || t('PDF 文档')
  const pct = computeProgressPercent(doc)
  return (
    <Card
      title={t('最近阅读：{0}', title)}
      description={doc.relativePath ? doc.relativePath : t('共 {0} 页', doc.totalPages)}
    >
      <Stack gap="sm">
        <Row justify="between" align="center">
          <Text size="xs" muted>
            {t('第 {0} / {1} 页（最远第 {2} 页）', doc.currentPage, doc.totalPages, doc.furthestPage)}
          </Text>
          <Badge tone={doc.completed ? 'success' : 'accent'}>
            {doc.completed ? t('已读完') : `${pct}%`}
          </Badge>
        </Row>
        {ui.has('Progress') ? <Progress label={t('阅读进度')} labelHidden value={pct} /> : null}
        <Row justify="between" align="center" wrap>
          <Text size="xs" muted>
            {t('批注 {0} · 书签 {1}', doc.annotationCount, doc.bookmarkCount)} · {t('累计')}{' '}
            {formatReadingDuration(doc.totalReadingSeconds, panelLanguage())} ·{' '}
            <RelativeTime at={doc.lastReadAt} muted />
          </Text>
          <Button
            size="xs"
            variant="solid"
            tone="accent"
            icon="play"
            onPress={() =>
              void openDocInEditor({
                docId: doc.docId,
                workspaceId: doc.workspaceId,
                relativePath: doc.relativePath,
                page: doc.currentPage,
                scrollRatio: doc.scrollRatio
              })
            }
          >
            {t('继续阅读')}
          </Button>
        </Row>
      </Stack>
    </Card>
  )
}

function renderProgressDocCard(
  doc: DocSummary,
  confirmDeleteDocId: string | null,
  renamingDocId: string | null,
  renameDraft: string
) {
  const title = doc.customTitle || doc.fileName || doc.title || t('PDF 文档')
  const pct = computeProgressPercent(doc)
  const isConfirmingDelete = confirmDeleteDocId === doc.docId
  const isRenaming = renamingDocId === doc.docId

  return (
    <Box
      key={doc.docId}
      direction="column"
      gap="xs"
      padding="sm"
      border
      radius="md"
      background="card"
    >
      <Row justify="between" align="center">
        <Text weight="semibold" truncate>
          {title}
        </Text>
        <Badge tone={doc.completed ? 'success' : 'accent'}>
          {doc.completed ? t('已读完') : `${doc.currentPage}/${doc.totalPages} (${pct}%)`}
        </Badge>
      </Row>
      {isRenaming ? (
        <Row gap="xs" align="center">
          <Input
            label={t('自定义书名')}
            labelHidden
            placeholder={t('留空则恢复默认文件名')}
            value={renameDraft}
            onChange={(val) => set(renameDraftAtom, val)}
            onSubmit={() => void saveRename(doc.docId)}
          />
          <Button
            size="xs"
            variant="solid"
            tone="accent"
            onPress={() => void saveRename(doc.docId)}
          >
            {t('保存')}
          </Button>
          <Button
            size="xs"
            variant="ghost"
            onPress={() => {
              set(renamingDocIdAtom, null)
              set(renameDraftAtom, '')
            }}
          >
            {t('取消')}
          </Button>
        </Row>
      ) : null}
      {doc.relativePath ? (
        <Text size="xs" muted truncate>
          {doc.relativePath}
        </Text>
      ) : null}
      {ui.has('Progress') ? <Progress label={t('进度')} labelHidden value={pct} /> : null}
      <Text size="xs" muted>
        {t('批注 {0} · 书签 {1}', doc.annotationCount, doc.bookmarkCount)} ·{' '}
        {formatReadingDuration(doc.totalReadingSeconds, panelLanguage())} · <RelativeTime at={doc.lastReadAt} muted />
      </Text>
      {isConfirmingDelete ? (
        <Callout tone="danger" icon="warning">
          <Stack gap="xs">
            <Text size="xs">
              {t('确认删除此记录？将永久清空 {0} 条批注与 {1} 个书签（不影响原 PDF 文件）。', doc.annotationCount, doc.bookmarkCount)}
            </Text>
            <Row justify="end" gap="xs">
              <Button
                size="xs"
                variant="ghost"
                onPress={() => set(confirmDeleteDocIdAtom, null)}
              >
                {t('取消')}
              </Button>
              <Button
                size="xs"
                variant="solid"
                tone="danger"
                onPress={() => void removeRecord(doc.docId)}
              >
                {t('确认删除')}
              </Button>
            </Row>
          </Stack>
        </Callout>
      ) : null}
      <Row justify="between" align="center" wrap>
        <Row gap="xs">
          <Button
            size="xs"
            variant="outline"
            icon="play"
            onPress={() =>
              void openDocInEditor({
                docId: doc.docId,
                workspaceId: doc.workspaceId,
                relativePath: doc.relativePath,
                page: doc.currentPage,
                scrollRatio: doc.scrollRatio
              })
            }
          >
            {t('打开续读')}
          </Button>
          <Button
            size="xs"
            variant="ghost"
            icon="check"
            onPress={() => void toggleCompleted(doc)}
          >
            {doc.completed ? t('设为在读') : t('标记读完')}
          </Button>
        </Row>
        <Row gap="xs">
          <IconButton
            size="xs"
            variant="ghost"
            icon="edit"
            label={t('重命名 {0}', title)}
            tooltip={t('自定义文档显示名称')}
            onPress={() => {
              set(confirmDeleteDocIdAtom, null)
              set(renamingDocIdAtom, isRenaming ? null : doc.docId)
              set(renameDraftAtom, doc.customTitle ?? title)
            }}
          />
          <IconButton
            size="xs"
            variant="ghost"
            icon="refresh"
            label={t('重置 {0} 进度', title)}
            tooltip={t('重置阅读进度到第 1 页（保留批注）')}
            onPress={() => void resetDocProgress(doc)}
          />
          <IconButton
            size="xs"
            variant="ghost"
            icon="download"
            label={t('导出 {0} 笔记', title)}
            tooltip={t('导出 Markdown 阅读笔记')}
            onPress={() => void exportMarkdownNotes(doc.docId)}
          />
          <IconButton
            size="xs"
            variant="ghost"
            tone="danger"
            icon="delete"
            label={t('删除 {0} 记录', title)}
            tooltip={t('移除此文档的进度与批注记录')}
            onPress={() => {
              set(renamingDocIdAtom, null)
              set(confirmDeleteDocIdAtom, isConfirmingDelete ? null : doc.docId)
            }}
          />
        </Row>
      </Row>
    </Box>
  )
}

function renderWorkspacePdfRow(file: WorkspacePdfFile, docs: Record<string, DocSummary>) {
  const tracked = file.docId ? docs[file.docId] : undefined
  const pct = tracked ? computeProgressPercent(tracked) : 0
  return (
    <Box
      key={`${file.workspaceId}:${file.relativePath}`}
      direction="column"
      gap="xs"
      padding="sm"
      border
      radius="md"
      background="card"
    >
      <Row justify="between" align="center">
        <Text weight="medium" truncate>
          {file.fileName}
        </Text>
        {tracked ? (
          <Badge tone={tracked.completed ? 'success' : 'accent'}>
            {tracked.completed ? t('已读完') : t('在读 {0}%', pct)}
          </Badge>
        ) : (
          <Badge tone="neutral">{t('未读')}</Badge>
        )}
      </Row>
      <Text size="xs" muted truncate>
        {file.relativePath} · {formatFileSize(file.sizeBytes)}
      </Text>
      {tracked && ui.has('Progress') ? <Progress label={t('进度')} labelHidden value={pct} /> : null}
      <Row justify="between" align="center">
        <Text size="xs" muted>
          {tracked
            ? t('第 {0}/{1} 页 · 批注 {2}', tracked.currentPage, tracked.totalPages, tracked.annotationCount)
            : t('点击即可在 Orca 标签页中阅读与批注')}
        </Text>
        <Button
          size="xs"
          variant="outline"
          icon="book"
          onPress={() =>
            void openDocInEditor({
              docId: tracked?.docId,
              workspaceId: file.workspaceId,
              relativePath: file.relativePath,
              page: tracked?.currentPage ?? 1,
              scrollRatio: tracked?.scrollRatio ?? 0
            })
          }
        >
          {tracked ? t('继续阅读') : t('开始阅读')}
        </Button>
      </Row>
    </Box>
  )
}

function renderAnnotationRow(item: AnnotationSummaryItem) {
  const { annotation } = item
  const colorLabel = colorLabelFor(annotation.color, panelLanguage())
  const kindLabel = annotationKindLabel(annotation.kind, panelLanguage())
  const quote =
    annotation.kind === 'highlight' ||
    annotation.kind === 'underline' ||
    annotation.kind === 'strikethrough'
      ? annotation.quote.trim()
      : ''

  return (
    <Box
      key={`${item.docId}:${annotation.id}`}
      direction="column"
      gap="xs"
      padding="sm"
      border
      radius="md"
      background="card"
    >
      <Row justify="between" align="center">
        <Text size="xs" weight="semibold" truncate>
          {item.docTitle}
        </Text>
        <Badge tone="accent">{t('第 {0} 页', annotation.page)}</Badge>
      </Row>
      <Row justify="between" align="center">
        <Badge tone="neutral">
          {kindLabel} · {colorLabel}
        </Badge>
        <RelativeTime at={annotation.updatedAt} muted />
      </Row>
      {quote ? (
        <Box padding="xs" background="muted" radius="sm">
          <Text size="xs">“{quote}”</Text>
        </Box>
      ) : null}
      {annotation.comment.trim() ? (
        ui.has('Markdown') && hasMarkdownSyntax(annotation.comment) ? (
          <Markdown content={annotation.comment.trim()} />
        ) : (
          <Text size="sm">{annotation.comment.trim()}</Text>
        )
      ) : null}
      {annotation.linkedMd?.relativePath ? (
        <Row justify="between" align="center" wrap>
          <Badge tone="success">
            {annotation.linkedMd.relativePath}
            {annotation.linkedMd.heading ? ` · ${annotation.linkedMd.heading}` : ''}
          </Badge>
          <Button
            size="xs"
            variant="ghost"
            icon="link"
            onPress={() => void openMdInEditor(annotation.linkedMd!)}
          >
            {t('打开 MD')}
          </Button>
        </Row>
      ) : null}
      <Row justify="end">
        <Button
          size="xs"
          variant="ghost"
          icon="next"
          onPress={() =>
            void openDocInEditor({
              docId: item.docId,
              workspaceId: item.workspaceId,
              relativePath: item.relativePath,
              page: annotation.page,
              annotationId: annotation.id
            })
          }
        >
          {t('跳转定位')}
        </Button>
      </Row>
    </Box>
  )
}

function renderLinkedMdGroupCard(
  mdPath: string,
  items: AnnotationSummaryItem[]
) {
  const firstLink = items[0]?.annotation.linkedMd
  return (
    <Box
      key={mdPath}
      direction="column"
      gap="xs"
      padding="sm"
      border
      radius="md"
      background="card"
    >
      <Row justify="between" align="center">
        <Text size="sm" weight="semibold" truncate>
          {mdPath}
        </Text>
        <Badge tone="success">{t('{0} 条摘录', items.length)}</Badge>
      </Row>
      {firstLink ? (
        <Row justify="end">
          <Button
            size="xs"
            variant="outline"
            icon="file-text"
            onPress={() => void openMdInEditor(firstLink)}
          >
            {t('打开 MD 页面')}
          </Button>
        </Row>
      ) : null}
      <Separator />
      <Stack gap="xs">
        {items.map((item) => {
          const { annotation } = item
          const quote =
            annotation.kind === 'highlight' ||
            annotation.kind === 'underline' ||
            annotation.kind === 'strikethrough'
              ? annotation.quote.trim()
              : ''
          return (
            <Box
              key={`${item.docId}:${annotation.id}`}
              direction="column"
              gap="xs"
              padding="xs"
              background="muted"
              radius="sm"
            >
              <Row justify="between" align="center">
                <Text size="xs" weight="medium" truncate>
                  {item.docTitle} · {t('第 {0} 页', annotation.page)}
                </Text>
                <Button
                  size="xs"
                  variant="ghost"
                  icon="next"
                  onPress={() =>
                    void openDocInEditor({
                      docId: item.docId,
                      workspaceId: item.workspaceId,
                      relativePath: item.relativePath,
                      page: annotation.page,
                      annotationId: annotation.id
                    })
                  }
                >
                  {t('回到 PDF')}
                </Button>
              </Row>
              {quote ? (
                <Text size="xs" muted truncate>
                  “{quote}”
                </Text>
              ) : null}
              {annotation.comment.trim() ? (
                <Text size="xs" truncate>
                  {annotation.comment.trim()}
                </Text>
              ) : null}
            </Box>
          )
        })}
      </Stack>
    </Box>
  )
}

export default function PdfLibraryPanel() {
  const snap = read(snapshotAtom)
  const isLoading = read(loadingAtom)
  const tab = read(activeTabAtom)
  const query = read(searchQueryAtom).trim().toLowerCase()
  const banner = read(bannerAtom)
  const confirmDeleteDocId = read(confirmDeleteDocIdAtom)
  const renamingDocId = read(renamingDocIdAtom)
  const renameDraft = read(renameDraftAtom)

  const allDocs = Object.values(snap.index.docs).sort((a, b) => b.lastReadAt - a.lastReadAt)
  const heroDoc =
    (snap.index.lastActiveDocId ? snap.index.docs[snap.index.lastActiveDocId] : undefined) ??
    allDocs[0]

  const filteredDocs = query
    ? allDocs.filter((d) => {
        const name = `${d.customTitle ?? ''} ${d.fileName ?? ''} ${d.title} ${d.relativePath ?? ''}`.toLowerCase()
        return name.includes(query)
      })
    : allDocs

  const filteredWorkspacePdfs = query
    ? snap.workspacePdfs.filter((f) =>
        `${f.fileName} ${f.relativePath}`.toLowerCase().includes(query)
      )
    : snap.workspacePdfs

  const filteredAnnotations = query
    ? snap.recentAnnotations.filter((item) => {
        const quote =
          item.annotation.kind === 'highlight' ||
          item.annotation.kind === 'underline' ||
          item.annotation.kind === 'strikethrough'
            ? item.annotation.quote
            : ''
        return `${item.docTitle} ${quote} ${item.annotation.comment} ${item.annotation.linkedMd?.relativePath ?? ''}`
          .toLowerCase()
          .includes(query)
      })
    : snap.recentAnnotations

  const linkedMdGroups = new Map<string, AnnotationSummaryItem[]>()
  for (const item of filteredAnnotations) {
    const mdPath = item.annotation.linkedMd?.relativePath
    if (!mdPath) {
      continue
    }
    const list = linkedMdGroups.get(mdPath) ?? []
    list.push(item)
    linkedMdGroups.set(mdPath, list)
  }
  const linkedMdEntries = [...linkedMdGroups.entries()]

  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Heading level={2}>{t('PDF 书架与笔记')}</Heading>
        <Row gap="xs">
          <IconButton
            icon="download"
            label={t('导出全部笔记')}
            tooltip={t('将全部 PDF 阅读进度与批注导出为 Markdown')}
            variant="ghost"
            size="sm"
            disabled={allDocs.length === 0}
            onPress={() => void exportMarkdownNotes()}
          />
          <IconButton
            icon="refresh"
            label={t('扫描工作区 PDF')}
            tooltip={t('重新扫描当前工作区的 PDF 文件')}
            variant="ghost"
            size="sm"
            onPress={() => void refreshSnapshot(true)}
          />
        </Row>
      </Row>

      <Select
        label={t('界面语言')}
        labelHidden
        value={read(languageAtom)}
        options={[
          { value: 'auto', label: t('跟随 Orca') },
          { value: 'zh-CN', label: '简体中文' },
          { value: 'en', label: 'English' }
        ]}
        onChange={value => void chooseLanguage(value)}
      />
      {banner ? (
        <Callout tone={banner.tone} icon="info">
          <Row justify="between" align="center">
            <Text size="xs">{banner.message}</Text>
            <IconButton
              size="xs"
              variant="ghost"
              icon="close"
              label={t('关闭提示')}
              onPress={() => set(bannerAtom, null)}
            />
          </Row>
        </Callout>
      ) : null}

      {heroDoc ? renderContinueHero(heroDoc) : null}

      <Input
        label={t('搜索 PDF 或批注')}
        labelHidden
        type="search"
        placeholder={t('搜索书名、文件路径或批注摘录...')}
        value={read(searchQueryAtom)}
        onChange={(val) => set(searchQueryAtom, val)}
      />

      <Tabs
        label={t('PDF 管理标签页')}
        value={tab}
        onChange={(next) => set(activeTabAtom, next)}
      >
        <Tab value="progress" label={t('在读 ({0})', allDocs.length)} icon="book">
          <Stack gap="sm">
            {isLoading && allDocs.length === 0 ? (
              <Row gap="xs" align="center">
                <Spinner label={t('加载中')} />
                <Text size="xs" muted>
                  {t('正在读取阅读记录…')}
                </Text>
              </Row>
            ) : filteredDocs.length === 0 ? (
              <EmptyState
                icon="book"
                title={query ? t('没有匹配的阅读记录') : t('暂无阅读记录')}
                description={t('在 Orca 文件树中点击任意 .pdf 文件，即可开启自动进度追踪与多色高亮批注。')}
              />
            ) : (
              filteredDocs.map((doc) =>
                renderProgressDocCard(doc, confirmDeleteDocId, renamingDocId, renameDraft)
              )
            )}
          </Stack>
        </Tab>

        <Tab
          value="workspace"
          label={t('工作区 ({0})', snap.workspacePdfs.length)}
          icon="folder"
        >
          <Stack gap="sm">
            {snap.workspaceName ? (
              <Text size="xs" muted>
                {t('当前工作区：{0}', snap.workspaceName)}
              </Text>
            ) : null}
            {filteredWorkspacePdfs.length === 0 ? (
              <EmptyState
                icon="folder"
                title={query ? t('未找到匹配的 PDF 文件') : t('当前工作区未发现 PDF 文件')}
                description={t('将 .pdf 文档放入当前工作区目录后，点击右上角刷新即可在此一键打开。')}
              />
            ) : (
              filteredWorkspacePdfs.map((file) =>
                renderWorkspacePdfRow(file, snap.index.docs)
              )
            )}
          </Stack>
        </Tab>

        <Tab
          value="notes"
          label={t('批注 ({0})', snap.recentAnnotations.length)}
          icon="file-text"
        >
          <Stack gap="sm">
            {filteredAnnotations.length === 0 ? (
              <EmptyState
                icon="file-text"
                title={query ? t('未找到匹配的批注') : t('暂无批注摘录')}
                description={t('阅读 PDF 时划选文字即可高亮，或使用便签、框选与画笔工具记录 Markdown 批注。')}
              />
            ) : (
              filteredAnnotations.map((item) => renderAnnotationRow(item))
            )}
          </Stack>
        </Tab>

        <Tab
          value="links"
          label={t('MD 关联 ({0})', linkedMdEntries.length)}
          icon="link"
        >
          <Stack gap="sm">
            {linkedMdEntries.length === 0 ? (
              <EmptyState
                icon="link"
                title={query ? t('未找到匹配的 MD 关联') : t('暂无关联的 Markdown 页面')}
                description={t('在 PDF 中划选语句点击「🔗 关联 MD」，即可把原文摘录绑定到工作区 .md 笔记并实现双向跳转。')}
              />
            ) : (
              linkedMdEntries.map(([mdPath, items]) => renderLinkedMdGroupCard(mdPath, items))
            )}
          </Stack>
        </Tab>
      </Tabs>

      <Separator />
      <Text size="xs" muted>
        {t('提示：阅读进度与批注默认实时无感保存；如需写回原 PDF，可在阅读器右上角点击「导出 / 写回」。')}
      </Text>
    </Stack>
  )
}

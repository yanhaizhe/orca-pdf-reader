import type { DocAnnotationsData, PdfAnnotation, PdfBookmark } from './types'

interface Change<T> {
  before?: T
  after?: T
}

export interface DocChanges {
  baseRevision: number
  annotations: Change<PdfAnnotation>[]
  bookmarks: Change<PdfBookmark>[]
}

export function equalRecords(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false
  const keys = Object.keys(a)
  return keys.length === Object.keys(b).length && keys.every(key =>
    Object.hasOwn(b, key) && equalRecords(Reflect.get(a, key), Reflect.get(b, key))
  )
}

function diff<T, K>(base: T[], items: T[], key: (item: T) => K): Change<T>[] {
  const old = new Map(base.map(item => [key(item), item]))
  const changes: Change<T>[] = []
  for (const after of items) {
    const before = old.get(key(after))
    old.delete(key(after))
    if (!equalRecords(before, after)) changes.push(before ? { before, after } : { after })
  }
  for (const before of old.values()) changes.push({ before })
  return changes
}

export function diffDoc(base: DocAnnotationsData, next: DocAnnotationsData): DocChanges {
  return {
    baseRevision: base.revision ?? 0,
    annotations: diff(base.annotations, next.annotations, a => a.id),
    bookmarks: diff(base.bookmarks, next.bookmarks, b => b.page)
  }
}

// Compare only touched records against the editor's original values. A stale
// snapshot must never remove a different editor's additions or revive its deletions.
export function mergeDocChanges(current: DocAnnotationsData, changes: DocChanges) {
  if (!changes.annotations.length && !changes.bookmarks.length) {
    return { data: current, conflicts: 0 }
  }
  const annotations = new Map(current.annotations.map(a => [a.id, a]))
  const bookmarks = new Map(current.bookmarks.map(b => [b.page, b]))
  const deleted = new Set(current.deletedAnnotationIds)
  let conflicts = 0
  for (const { before, after } of changes.annotations) {
    const id = (before ?? after)!.id
    const saved = annotations.get(id)
    if (equalRecords(saved, after)) continue
    const deletedSinceRead = !before && deleted.has(id) && changes.baseRevision < (current.revision ?? 0)
    if (deletedSinceRead || !equalRecords(saved, before)) {
      conflicts++
      // Keep both edits, including an edit concurrent with a deletion.
      if (after) {
        const copyId = 'conflict_' + crypto.randomUUID()
        const copy = { ...after, id: copyId }
        delete copy.linkedMd
        annotations.set(copyId, copy)
      }
    } else if (after) {
      annotations.set(id, after)
      deleted.delete(id)
    } else {
      annotations.delete(id)
      deleted.add(id)
    }
  }
  for (const { before, after } of changes.bookmarks) {
    const page = (before ?? after)!.page
    const saved = bookmarks.get(page)
    if (equalRecords(saved, after)) continue
    if (!equalRecords(saved, before)) {
      conflicts++
      if (saved && after && saved.label !== after.label) {
        bookmarks.set(page, { ...saved, label: [saved.label, after.label].filter(Boolean).join(' / ') })
      } else if (after) bookmarks.set(page, after)
    } else if (after) bookmarks.set(page, after)
    else bookmarks.delete(page)
  }
  const data: DocAnnotationsData = {
    docId: current.docId,
    revision: (current.revision ?? 0) + 1,
    deletedAnnotationIds: [...deleted],
    annotations: [...annotations.values()],
    bookmarks: [...bookmarks.values()].sort((a, b) => a.page - b.page)
  }
  return { data, conflicts }
}

export function restoreEmbedded(data: DocAnnotationsData, embedded: PdfAnnotation[] = []) {
  if (!embedded.length) return data
  const known = new Set([...data.annotations.map(a => a.id), ...(data.deletedAnnotationIds ?? [])])
  const additions: PdfAnnotation[] = []
  for (const ann of embedded) {
    if (known.has(ann.id)) continue
    known.add(ann.id)
    additions.push(ann)
  }
  return additions.length
    ? { ...data, annotations: [...data.annotations, ...additions], revision: (data.revision ?? 0) + 1 }
    : data
}

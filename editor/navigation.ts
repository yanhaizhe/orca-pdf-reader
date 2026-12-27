export interface ReadingPosition {
  page: number
  ratio: number
  horizontal: number
}

export class JumpHistory {
  private past: ReadingPosition[] = []
  private future: ReadingPosition[] = []

  get canBack() { return this.past.length > 0 }
  get canForward() { return this.future.length > 0 }

  record(from: ReadingPosition, to: ReadingPosition): void {
    if (from.page === to.page && Math.abs(from.ratio - to.ratio) < 0.001 &&
        Math.abs(from.horizontal - to.horizontal) < 0.001) return
    this.past.push(from)
    if (this.past.length > 100) this.past.shift()
    this.future.length = 0
  }

  move(direction: 'back' | 'forward', current: ReadingPosition): ReadingPosition | undefined {
    const [source, target] = direction === 'back'
      ? [this.past, this.future] : [this.future, this.past]
    const position = source.pop()
    if (position) target.push(current)
    return position
  }
}

export interface OutlineEntry {
  title: string
  page: number | null
  depth: number
  parent: number
  hasChildren: boolean
}

export function activeChapter(items: OutlineEntry[], page: number): number {
  let best = -1
  let bestPage = 0
  for (const [index, item] of items.entries()) {
    if (item.page !== null && item.page <= page && item.page >= bestPage) {
      bestPage = item.page
      best = index
    }
  }
  return best
}

// Show matched headings with their ancestors, without changing saved expansion.
export function visibleChapters(items: OutlineEntry[], collapsed: Set<number>, filter: string) {
  const query = filter.trim().toLowerCase()
  const visible = new Set<number>()
  for (const [index, item] of items.entries()) {
    if (query) {
      if (!item.title.toLowerCase().includes(query)) continue
      for (let i = index; i >= 0 && !visible.has(i); i = items[i].parent) visible.add(i)
    } else if (item.parent < 0 || (visible.has(item.parent) && !collapsed.has(item.parent))) {
      visible.add(index)
    }
  }
  return items.map((_, i) => i).filter(i => visible.has(i))
}

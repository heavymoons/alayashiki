/**
 * Keeping the reader's place when the body under them is replaced (#329).
 *
 * A background read can put a newer body on a page somebody is in the middle
 * of. The text they were looking at is found before the change and put back
 * at the same height after it, so lines added or removed above it do not move
 * what is being read. When that text is no longer there, nothing is moved:
 * guessing a place is worse than leaving the window where it is.
 */
export type ScrollAnchor = { index: number; text: string; top: number }

const BLOCKS = 'p, li, h1, h2, h3, h4, h5, h6, pre, blockquote, tr'
const textOf = (element: Element): string => (element.textContent ?? '').slice(0, 200)

/**
 * Which of `texts` is the block the anchor named: the one with the same text
 * nearest to where it was, or null when none has it.
 */
export const anchorIndex = (texts: readonly string[], anchor: Pick<ScrollAnchor, 'index' | 'text'>): number | null => {
  let found: number | null = null
  for (let i = 0; i < texts.length; i += 1) {
    if (texts[i] !== anchor.text) continue
    if (found === null || Math.abs(i - anchor.index) < Math.abs(found - anchor.index)) found = i
  }
  return found
}

/** The first block of `root` in view, and how far down the window it is. Null when none is. */
export const takeAnchor = (root: Element | null): ScrollAnchor | null => {
  if (!root) return null
  const blocks = [...root.querySelectorAll(BLOCKS)]
  for (let index = 0; index < blocks.length; index += 1) {
    const rect = blocks[index]!.getBoundingClientRect()
    if (rect.bottom > 0 && rect.top < window.innerHeight) return { index, text: textOf(blocks[index]!), top: rect.top }
  }
  return null
}

/** Scrolls so the block the anchor named is where it was. Does nothing when it is gone. */
export const restoreAnchor = (root: Element | null, anchor: ScrollAnchor | null): void => {
  if (!root || !anchor) return
  const blocks = [...root.querySelectorAll(BLOCKS)]
  const index = anchorIndex(blocks.map(textOf), anchor)
  if (index === null) return
  const moved = blocks[index]!.getBoundingClientRect().top - anchor.top
  if (moved !== 0) window.scrollBy(0, moved)
}

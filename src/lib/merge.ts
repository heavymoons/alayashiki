/**
 * Two edits of one body put together, when — and only when — they changed
 * different lines (#329).
 *
 * The edit screen works a conflict through field by field and never merges on
 * its own (`edit.ts`). This does not change that: it works out a body a person
 * may choose to take, shown to them first, and declines whenever it would have
 * to guess.
 *
 * Both sides are compared with the version they started from by `diffLines`,
 * under its budget. Each difference is a run of that version's lines replaced
 * by other lines. The two sets are put together only if no run of one side
 * overlaps or touches a run of the other: two changes to the same line, or an
 * insertion at the very place the other side changed, have no order anybody
 * could defend. The one exception is the same change made by both, which is
 * taken once.
 */
import { diffLines, MAX_DIFF_CELLS } from './diff'

export type LineMerge =
  /** Both edits applied to the version they started from. */
  | { kind: 'merged'; content: string }
  /** The edits overlap or touch: a person has to choose. */
  | { kind: 'overlap' }
  /** Over the diff's budget: nothing was worked out. */
  | { kind: 'tooLarge' }

/** Lines `start` up to `end` of the base, replaced by `lines`. `start === end` is an insertion before `start`. */
type Change = { start: number; end: number; lines: string[] }

const changesOf = (base: string, edited: string, limit: number): Change[] | null => {
  const diff = diffLines(base, edited, limit)
  if (diff.kind === 'tooLarge') return null
  const changes: Change[] = []
  let at = 0
  let open: Change | null = null
  for (const line of diff.lines) {
    if (line.op === 'same') {
      open = null
      at += 1
      continue
    }
    if (!open) {
      open = { start: at, end: at, lines: [] }
      changes.push(open)
    }
    if (line.op === 'removed') {
      at += 1
      open.end = at
    } else {
      open.lines.push(line.text)
    }
  }
  return changes
}

const sameChange = (a: Change, b: Change): boolean =>
  a.start === b.start && a.end === b.end && a.lines.length === b.lines.length && a.lines.every((line, i) => line === b.lines[i])

/** Whether two changes meet: they share a line, or one begins or ends exactly where the other does. */
const meets = (a: Change, b: Change): boolean => a.start <= b.end && b.start <= a.end

/** As `diffLines` reads a body: an empty one has no lines. */
const linesOf = (text: string): string[] => (text === '' ? [] : text.split('\n'))

export const mergeLines = (base: string, mine: string, theirs: string, limit: number = MAX_DIFF_CELLS): LineMerge => {
  // Nothing to put together when one side did not change, or both made the same body.
  if (mine === theirs || theirs === base) return { kind: 'merged', content: mine }
  if (mine === base) return { kind: 'merged', content: theirs }

  const ours = changesOf(base, mine, limit)
  const others = changesOf(base, theirs, limit)
  if (ours === null || others === null) return { kind: 'tooLarge' }

  const taken: Change[] = [...ours]
  for (const other of others) {
    if (ours.some((one) => sameChange(one, other))) continue
    if (ours.some((one) => meets(one, other))) return { kind: 'overlap' }
    taken.push(other)
  }

  const lines = linesOf(base)
  const merged: string[] = []
  let cursor = 0
  for (const change of taken.sort((a, b) => a.start - b.start)) {
    while (cursor < change.start) merged.push(lines[cursor++]!)
    for (const line of change.lines) merged.push(line)
    cursor = change.end
  }
  while (cursor < lines.length) merged.push(lines[cursor++]!)
  return { kind: 'merged', content: merged.join('\n') }
}

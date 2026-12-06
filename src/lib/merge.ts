/**
 * The latest version's changes taken into a draft (#329): two edits of one
 * body put together line by line, and — where they cannot be — set side by
 * side for the person to settle.
 *
 * Both sides are compared with the version they started from by `diffLines`,
 * under its budget. Each difference is a run of that version's lines replaced
 * by other lines.
 *
 * - Changes to different lines are both applied, neighbouring lines included:
 *   one side rewriting a line and the other the next is two edits, as a
 *   line-based merge reads them.
 * - The same change made by both is taken once.
 * - Changes that share a line collide. So does an insertion at the very place
 *   the other side inserted or edited: there is no order to give them that
 *   anybody could defend. Whatever collides, with everything it collides with,
 *   becomes one conflict: this side's lines and the latest version's, between
 *   markers, in the body itself.
 *
 * Nothing here saves or chooses. The screen asks before it puts the result in
 * the draft, and a body that still holds a marker is not saved
 * (`hasConflictMarkers`).
 *
 * **The markers are this product's own**, not Git's: a page that shows Git's
 * conflict markers in an example is an ordinary page and saves as one.
 */
import { diffLines, MAX_DIFF_CELLS } from './diff'

export const CONFLICT_MINE = '<<<<<<< alayashiki:mine'
export const CONFLICT_SPLIT = '======= alayashiki'
export const CONFLICT_LATEST = '>>>>>>> alayashiki:latest'
const MARKERS: readonly string[] = [CONFLICT_MINE, CONFLICT_SPLIT, CONFLICT_LATEST]

/** Whether a body still holds a conflict marker on a line of its own. */
export const hasConflictMarkers = (content: string): boolean => {
  if (!content.includes('alayashiki')) return false
  return content.split('\n').some((line) => MARKERS.includes(line.trim()))
}

export type Integration =
  /** Both sides' changes applied; `conflicts` ranges were left between markers, none when it is zero. */
  | { kind: 'integrated'; content: string; conflicts: number }
  /** Over the diff's budget: nothing was worked out, and the two versions are compared by hand. */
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

/**
 * Whether two changes collide. Two that replace lines collide when they share
 * one. An insertion takes no line, so it collides with whatever begins, ends
 * or lies where it goes in.
 */
const collides = (a: Change, b: Change): boolean =>
  a.start === a.end || b.start === b.end ? a.start <= b.end && b.start <= a.end : a.start < b.end && b.start < a.end

/** As `diffLines` reads a body: an empty one has no lines. */
const linesOf = (text: string): string[] => (text === '' ? [] : text.split('\n'))

/** Lines `from` up to `to` of the base with one side's changes within them applied. */
const applied = (base: readonly string[], from: number, to: number, changes: readonly Change[]): string[] => {
  const out: string[] = []
  let cursor = from
  for (const change of changes) {
    while (cursor < change.start) out.push(base[cursor++]!)
    for (const line of change.lines) out.push(line)
    cursor = change.end
  }
  while (cursor < to) out.push(base[cursor++]!)
  return out
}

/** One stretch of the result: a change of one side, or a conflict between changes of both. */
type Piece = { start: number; end: number; mine: Change[]; theirs: Change[] }

export const integrateLines = (
  base: string,
  mine: string,
  theirs: string,
  limit: number = MAX_DIFF_CELLS,
): Integration => {
  // Nothing to put together when one side did not change, or both made the same body.
  if (mine === theirs || theirs === base) return { kind: 'integrated', content: mine, conflicts: 0 }
  if (mine === base) return { kind: 'integrated', content: theirs, conflicts: 0 }

  const ours = changesOf(base, mine, limit)
  const others = changesOf(base, theirs, limit)
  if (ours === null || others === null) return { kind: 'tooLarge' }

  // Both lists are in order and each is apart from its own neighbours, so one
  // pass puts every change into the piece it collides into, or a piece of its own.
  const pieces: Piece[] = []
  let i = 0
  let j = 0
  while (i < ours.length || j < others.length) {
    const fromMine = j >= others.length || (i < ours.length && ours[i]!.start <= others[j]!.start)
    const next = fromMine ? ours[i++]! : others[j++]!
    const last = pieces.at(-1)
    const rivals = last ? (fromMine ? last.theirs : last.mine) : []
    if (last && rivals.some((rival) => collides(rival, next))) {
      last.end = Math.max(last.end, next.end)
      ;(fromMine ? last.mine : last.theirs).push(next)
    } else {
      pieces.push({ start: next.start, end: next.end, mine: fromMine ? [next] : [], theirs: fromMine ? [] : [next] })
    }
  }

  const lines = linesOf(base)
  // A body written with CRLF keeps it on the marker lines too.
  const ending = lines.length > 1 && lines[0]!.endsWith('\r') ? '\r' : ''
  const merged: string[] = []
  let conflicts = 0
  let cursor = 0
  for (const piece of pieces) {
    while (cursor < piece.start) merged.push(lines[cursor++]!)
    const both = piece.mine.length > 0 && piece.theirs.length > 0
    const same =
      both &&
      piece.mine.length === piece.theirs.length &&
      piece.mine.every((change, index) => sameChange(change, piece.theirs[index]!))
    if (!both || same) {
      for (const line of applied(lines, piece.start, piece.end, both ? piece.mine : [...piece.mine, ...piece.theirs])) {
        merged.push(line)
      }
    } else {
      conflicts += 1
      merged.push(CONFLICT_MINE + ending)
      for (const line of applied(lines, piece.start, piece.end, piece.mine)) merged.push(line)
      merged.push(CONFLICT_SPLIT + ending)
      for (const line of applied(lines, piece.start, piece.end, piece.theirs)) merged.push(line)
      merged.push(CONFLICT_LATEST + ending)
    }
    cursor = piece.end
  }
  while (cursor < lines.length) merged.push(lines[cursor++]!)
  return { kind: 'integrated', content: merged.join('\n'), conflicts }
}

/** A selection in the body's box and how far the box is scrolled. */
export type BodyPlace = { start: number; end: number; scrollTop: number }

/**
 * Where a selection and the scroll are once `before` has become `after`: both
 * ends moved with their lines (`mapOffset`), and the scroll moved by as many
 * lines as now stand above the caret, so the line being worked on stays where
 * it was in the box.
 */
export const placeAfter = (before: string, after: string, place: BodyPlace, lineHeight: number): BodyPlace => {
  const start = mapOffset(before, after, place.start)
  const end = Math.max(start, mapOffset(before, after, place.end))
  const linesTo = (text: string, offset: number) => text.slice(0, Math.max(0, offset)).split('\n').length
  const moved = linesTo(after, start) - linesTo(before, Math.min(place.start, before.length))
  return { start, end, scrollTop: Math.max(0, place.scrollTop + moved * lineHeight) }
}

/**
 * Where a place in `before` is in `after`: the same line and column when the
 * line is in both, otherwise the start of the next line that is — or the end.
 * For keeping a caret and a selection where they were when lines are added or
 * removed around them. Past the diff's budget the place is only kept in range.
 */
export const mapOffset = (before: string, after: string, offset: number, limit: number = MAX_DIFF_CELLS): number => {
  const at = Math.max(0, Math.min(offset, before.length))
  if (before === after) return at
  const diff = diffLines(before, after, limit)
  if (diff.kind === 'tooLarge') return Math.min(at, after.length)
  let old = 0
  let now = 0
  for (const line of diff.lines) {
    const length = line.text.length + 1
    if (line.op === 'added') {
      now += length
    } else if (line.op === 'removed') {
      // A place in a line that is gone goes to where the next kept line begins.
      if (at < old + length) return Math.min(now, after.length)
      old += length
    } else {
      if (at < old + length) return Math.min(now + (at - old), after.length)
      old += length
      now += length
    }
  }
  return after.length
}

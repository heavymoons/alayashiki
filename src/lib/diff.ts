/**
 * What changed between two versions of a page, line by line, worked out in the
 * browser (#117 §6.3) — and the point at which it declines to.
 *
 * A body may be 384 KiB (`MAX_PAGE_CONTENT_BYTES`), and that is a lot of lines:
 * `"a\n"` ten thousand times is twenty kilobytes. The longest common
 * subsequence of two ten-thousand-line bodies is a hundred million cells, which
 * is the tab of whoever opened the history frozen. So the work has a budget.
 *
 * 1. The lines the two share at the start and at the end are set aside first.
 *    An edit to one paragraph of a long page leaves almost everything there,
 *    and what is left is small.
 * 2. Only when what remains is at most {@link MAX_DIFF_CELLS} (old lines × new
 *    lines) is the table built: one `Uint32Array` of exactly that many cells,
 *    eight megabytes at most.
 * 3. Past that, nothing is computed, and the screen shows the two versions side
 *    by side instead and says why.
 */

export const MAX_DIFF_CELLS = 2_000_000

export type DiffLine = { op: 'same' | 'removed' | 'added'; text: string }

export type LineDiff =
  | { kind: 'diff'; lines: DiffLine[] }
  /** Over budget: `cells` is what the table would have needed. */
  | { kind: 'tooLarge'; cells: number; limit: number }

/** An empty body has no lines, rather than one empty one. */
const linesOf = (text: string): string[] => (text === '' ? [] : text.split('\n'))

export const diffLines = (
  before: string,
  after: string,
  limit: number = MAX_DIFF_CELLS,
): LineDiff => {
  const a = linesOf(before)
  const b = linesOf(after)

  let start = 0
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1
  let endA = a.length
  let endB = b.length
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA -= 1
    endB -= 1
  }

  const n = endA - start
  const m = endB - start
  const cells = n * m
  if (cells > limit) return { kind: 'tooLarge', cells, limit }

  const lines: DiffLine[] = []
  for (let i = 0; i < start; i += 1) lines.push({ op: 'same', text: a[i]! })

  if (n === 0 || m === 0) {
    for (let i = start; i < endA; i += 1) lines.push({ op: 'removed', text: a[i]! })
    for (let j = start; j < endB; j += 1) lines.push({ op: 'added', text: b[j]! })
  } else {
    // Lines as numbers, so the table compares integers rather than strings.
    const ids = new Map<string, number>()
    const id = (line: string) => {
      let found = ids.get(line)
      if (found === undefined) {
        found = ids.size
        ids.set(line, found)
      }
      return found
    }
    const x = Int32Array.from({ length: n }, (_, i) => id(a[start + i]!))
    const y = Int32Array.from({ length: m }, (_, j) => id(b[start + j]!))

    // table[i * m + j] is the length of the longest common subsequence of
    // x[i..] and y[j..]. Past either end it is zero, which is read as such
    // rather than stored, so the table is n × m and not (n + 1) × (m + 1).
    const table = new Uint32Array(cells)
    const at = (i: number, j: number) => (i < n && j < m ? table[i * m + j]! : 0)
    for (let i = n - 1; i >= 0; i -= 1) {
      for (let j = m - 1; j >= 0; j -= 1) {
        table[i * m + j] = x[i] === y[j] ? at(i + 1, j + 1) + 1 : Math.max(at(i + 1, j), at(i, j + 1))
      }
    }

    let i = 0
    let j = 0
    while (i < n && j < m) {
      if (x[i] === y[j]) {
        lines.push({ op: 'same', text: a[start + i]! })
        i += 1
        j += 1
      } else if (at(i + 1, j) >= at(i, j + 1)) {
        lines.push({ op: 'removed', text: a[start + i]! })
        i += 1
      } else {
        lines.push({ op: 'added', text: b[start + j]! })
        j += 1
      }
    }
    for (; i < n; i += 1) lines.push({ op: 'removed', text: a[start + i]! })
    for (; j < m; j += 1) lines.push({ op: 'added', text: b[start + j]! })
  }

  for (let i = endA; i < a.length; i += 1) lines.push({ op: 'same', text: a[i]! })
  return { kind: 'diff', lines }
}

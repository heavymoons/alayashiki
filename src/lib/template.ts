/**
 * What a new page starts from, given the body of its template page (#153).
 *
 * A template page's body is what a new page starts as (#129 §1b-2 5), and a
 * workspace may write its template however it likes — code blocks included, a
 * `sh` block of commands to run is an ordinary thing for an issue to carry. So
 * a code block is not, by itself, a sign of anything.
 *
 * The seeded templates (`Template:issue`, `Template:主題`) are different only
 * because they say so: they explain a format, then write "copy what is in the
 * box below" (`下の枠の中を写して`) and hold the format in a fenced block. Only
 * then is the box taken out, and only the first box after that sentence. A
 * template that does not say it — a seed rewritten, or one written from scratch
 * — is offered whole, as it was before this existed. So is a box that never
 * closes: that is not a box.
 */

/** The sentence a template uses to say its format is the box below it. The seeds' own wording. */
export const COPY_THE_BOX = '下の枠の中を写して'

const OPENING = /^\s{0,3}(`{3,}|~{3,})/

export const templateSkeleton = (body: string): string => {
  const lines = body.split('\n')
  const said = lines.findIndex((line) => line.includes(COPY_THE_BOX))
  if (said === -1) return body
  const open = lines.findIndex((line, at) => at > said && OPENING.test(line))
  if (open === -1) return body
  const fence = OPENING.exec(lines[open]!)![1]!
  // Closed by a run of the same character at least as long, and nothing after it.
  const closer = new RegExp(`^\\s{0,3}${fence[0] === '`' ? '`' : '~'}{${fence.length},}\\s*$`)
  const close = lines.findIndex((line, at) => at > open && closer.test(line))
  if (close === -1) return body
  return `${lines.slice(open + 1, close).join('\n')}\n`
}

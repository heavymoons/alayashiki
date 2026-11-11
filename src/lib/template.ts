/**
 * What a new page starts from, given the body of its template page (#153).
 *
 * The seeded templates (`Template:issue`, `Template:主題`) are pages that
 * explain a format and then hold it in a fenced block, saying "copy what is in
 * the box below". The box is what a new page starts as; the explanation around
 * it is for the reader of the template, and a new page that started from the
 * whole body would open with "this is the format of an issue" and show its
 * skeleton as a code block.
 *
 * A template is a convention, and a workspace may rewrite it without a box. Then
 * there is nothing to pick out, and the whole body is what it offers — as it was
 * before this existed. So is a box that is never closed: that is not a box.
 */
export const templateSkeleton = (body: string): string => {
  const lines = body.split('\n')
  const open = lines.findIndex((line) => /^\s{0,3}(`{3,}|~{3,})/.test(line))
  if (open === -1) return body
  const fence = /^\s{0,3}(`{3,}|~{3,})/.exec(lines[open]!)![1]!
  // Closed by a run of the same character at least as long, and nothing after it.
  const closer = new RegExp(`^\\s{0,3}${fence[0] === '`' ? '`' : '~'}{${fence.length},}\\s*$`)
  const close = lines.findIndex((line, at) => at > open && closer.test(line))
  if (close === -1) return body
  const inside = lines.slice(open + 1, close).join('\n')
  return `${inside}\n`
}

/**
 * What a new page starts from, given the body of its template page (#153).
 *
 * A template page's body is what a new page starts as (#129 §1b-2 5), and a
 * workspace may write its template however it likes — code blocks included, a
 * `sh` block of commands to run is an ordinary thing for an issue to carry. So
 * a code block is not, by itself, a sign of anything.
 *
 * The seeded templates (`Template:issue`, and `Template:主題` or
 * `Template:subject`) are different only because they say so: they explain a
 * format, then write "copy what is in the box below" — `下の枠の中を写して` in
 * the Japanese seeds, `copy what is in the box below` in the English ones
 * (#174) — and hold the format in a fenced block. Only
 * then is the box taken out, and only the first box after that sentence. A
 * template that does not say it — a seed rewritten, or one written from scratch
 * — is offered whole, as it was before this existed. So is a box that never
 * closes: that is not a box.
 */

/** The sentence a template uses to say its format is the box below it, in each seed language. The seeds' own wording. */
export const COPY_THE_BOX = ['下の枠の中を写して', 'copy what is in the box below'] as const

const saysCopyTheBox = (line: string): boolean => {
  const lower = line.toLowerCase()
  return COPY_THE_BOX.some((sentence) => lower.includes(sentence))
}

const OPENING = /^\s{0,3}(`{3,}|~{3,})/

export const templateSkeleton = (body: string): string => {
  const lines = body.split('\n')
  const said = lines.findIndex(saysCopyTheBox)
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

/**
 * The titles a new page's template is looked for under, in order (#174).
 *
 * An issue's template has one title in every seed language. A document's is
 * `Template:主題` in a workspace seeded in Japanese and `Template:subject` in
 * one seeded in English, and the screen does not know which a workspace has —
 * its seed language is not the reader's — so it looks under both, the reader's
 * language first, which is the likelier one and costs a second read only when
 * the first title is not there.
 */
export const templateTitles = (type: 'issue' | 'document', locale: 'en' | 'ja'): readonly string[] => {
  if (type === 'issue') return ['Template:issue']
  return locale === 'ja' ? ['Template:主題', 'Template:subject'] : ['Template:subject', 'Template:主題']
}

/** What an XML attribute or text may not hold as itself. */
const xmlText = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

/**
 * What a new SVG page starts as (#339): a small drawing in the shape the
 * notation guide recommends — its title in `<title>`, a `<desc>` for the
 * keywords it links, and each part someone will change under an id that says
 * what it is. Not read from a template page: a workspace's templates are
 * Markdown, and a drawing that started from one would not draw.
 */
export const svgStarter = (title: string): string =>
  [
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 360">',
    `  <title>${xmlText(title)}</title>`,
    '  <desc></desc>',
    '  <rect id="background" width="640" height="360" fill="#f4f4f4"/>',
    '  <text id="headline" x="40" y="190" font-size="40" fill="#222">Text</text>',
    '</svg>',
    '',
  ].join('\n')

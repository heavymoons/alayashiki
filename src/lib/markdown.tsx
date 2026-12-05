'use client'

/**
 * The wiki's Markdown renderer: GitHub Flavored Markdown, read by
 * `react-markdown` and `remark-gfm`, with this workspace's own links on top
 * (#277, #288).
 *
 * It was a small hand-written renderer, and every rule GFM has that it did not
 * — nested and ordered lists, quotations, emphasis, strikethrough, autolinks —
 * was one more thing an agent wrote and a reader saw as raw marks. Agents write
 * GFM because that is what they were taught on, so the page now reads it as
 * GitHub would. Nobody used the old rules yet, so nothing is kept for their
 * sake.
 *
 * What is this workspace's own, and drawn here on top of GFM:
 *
 * - `[[target|label]]` and `#12`, links into the workspace, read by the
 *   index's grammar (`amplify/shared/wikitext.ts`) out of the text GFM leaves
 *   as text (`linkified`);
 * - `alayashiki-file:<id>`, a file of the workspace, drawn as a button or a
 *   picture that asks for its URL only when needed (`file-view.tsx`);
 * - fences whose info string is `mermaid`, drawn as diagrams (#253);
 * - task boxes that can be ticked, writing the body back at the very `[` of
 *   the marker (#276).
 *
 * **Nothing is ever parsed as HTML.** It emits React elements: no
 * `dangerouslySetInnerHTML`, no `rehype-raw`, no sanitiser to keep correct.
 * There is no access control inside a workspace, so embedded HTML in a note
 * would be stored XSS against every member, on this app's own origin. HTML
 * GFM finds is shown as the text it is. A link is drawn only to http(s) or to
 * a file of the workspace; any other address — `javascript:`, `mailto:`, a
 * relative path — leaves its words as text. And no picture is ever fetched
 * from an address somebody wrote: an external image is a link to it.
 */

import { isValidElement } from 'react'
import type { ReactNode } from 'react'
import ReactMarkdown from 'react-markdown'
import type { Components, Options } from 'react-markdown'
import remarkGfm from 'remark-gfm'

import { issueKeyword } from '../../amplify/shared/keys'
import { wikiLinkAt, issueAt, maskWikiLinks } from '../../amplify/shared/markdown-links'
import { isMermaidInfo } from './diagram'
import { MermaidDiagram } from './diagram-view'
import { fileIdOfHref, localIdOfHref } from './file-links'
import { FileImage, FileLink, QueuedFile } from './file-view'
// A link in a preview leaves the edit it previews: it asks first, as the header does.
import { GuardedLink as Link } from './leave-guard'
import { titleTrail } from './page-tree'
import { pageHref } from './pages'

/**
 * The part of an mdast node this file reads and writes. The `mdast` types are
 * a dependency of a dependency here, and not importable on their own under
 * pnpm; this is what is used of them.
 */
type Point = { offset?: number }
type MdNode = {
  type: string
  value?: string
  url?: string
  alt?: string | null
  title?: string | null
  lang?: string | null
  meta?: string | null
  label?: string | null
  depth?: number
  checked?: boolean | null
  children?: MdNode[]
  position?: { start: Point; end: Point }
  data?: { hName?: string; hProperties?: Record<string, unknown> }
}

/** Blocks that hold blocks: text put straight into one of these becomes a paragraph. */
const FLOW_PARENTS = new Set(['root', 'blockquote', 'listItem', 'footnoteDefinition'])

/** Nodes whose text is never read for `[[...]]` or `#12`: a link cannot hold a second one. */
const UNLINKED = new Set(['link', 'linkReference'])

type Settings = {
  /** The body as stored: tasks are found in it, and nothing in it is moved. */
  text: string
  restore: (value: string) => string
  missing?: ReadonlySet<string>
  pendingTask?: number | null
}

const textNode = (value: string): MdNode => ({ type: 'text', value })

/**
 * What a `[[...]]` shows. A label somebody wrote is shown as written. Without
 * one, a title with parents is shown as the page's heading is (#318, #319):
 * the parents quiet, the page's own name strong — still one run of text, the
 * title as written, so the link is read out by its whole title. The parents
 * are found by the sidebar's rule (`titleTrail`), so a blank segment or a
 * fullwidth slash divides here exactly where it does there.
 */
const wikiLinkWords = ({ label, hasLabel }: { label: string; hasLabel: boolean }): MdNode[] => {
  if (hasLabel) return [textNode(label)]
  const { ancestors, name } = titleTrail(label)
  if (ancestors.length === 0) return [textNode(label)]
  return [
    {
      type: 'wikiParents',
      data: { hName: 'span', hProperties: { className: 'wiki-parents' } },
      children: [textNode(label.slice(0, label.length - name.length))],
    },
    { type: 'wikiName', data: { hName: 'span', hProperties: { className: 'wiki-name' } }, children: [textNode(name)] },
  ]
}

/**
 * A run of text, with each `[[...]]` and `#12` in it as a link into the
 * workspace (#129) — the index's grammar, read over what GFM left as text.
 *
 * GFM has read everything else by now, so what is code is no longer text
 * (the index leaves code out too), and the inside of `**...**` or a heading or
 * a table cell is text like any other. Inside an external link's label
 * (`UNLINKED`) nothing is drawn as a second link, since a link cannot hold
 * one; `markdown.test.ts` names that and the other places the two part.
 */
const linkified = (value: string, settings: Settings): MdNode[] => {
  const nodes: MdNode[] = []
  let literal = ''
  let at = 0
  const flush = () => {
    if (literal !== '') nodes.push(textNode(literal))
    literal = ''
  }
  while (at < value.length) {
    const char = value[at]
    if (char === '[') {
      const link = wikiLinkAt(value, at)
      if (link) {
        flush()
        nodes.push({
          type: 'wikiLink',
          data: {
            hName: 'wiki-link',
            hProperties: {
              href: pageHref({ by: 'title', title: link.target }),
              className: settings.missing?.has(link.keyword) ? 'wiki missing' : 'wiki',
              dataKeyword: link.keyword,
            },
          },
          children: wikiLinkWords(link),
        })
        at = link.end
        continue
      }
    }
    if (char === '#') {
      const issue = issueAt(value, at)
      if (issue) {
        flush()
        nodes.push({
          type: 'issueRef',
          data: {
            hName: 'issue-ref',
            hProperties: {
              href: pageHref({ by: 'issue', issueNumber: issue.issueNumber }),
              className: 'issue',
              dataKeyword: issueKeyword(issue.issueNumber),
            },
          },
          children: [textNode(value.slice(at, issue.end))],
        })
        at = issue.end
        continue
      }
    }
    literal += char
    at += 1
  }
  flush()
  return nodes
}

/** What a node says, as words: the name a task's box is announced by. */
const wordsOf = (node: MdNode): string => {
  if (typeof node.value === 'string') return node.value
  if (node.type === 'image') return node.alt ?? ''
  if (node.type === 'break') return ' '
  return (node.children ?? []).map(wordsOf).join('')
}

/** A marker as `toggleTask` reads one: `[ ]`, `[x]` or `[X]`, three characters at `at`. */
const markerAt = (text: string, at: number): boolean =>
  at >= 0 && (text.slice(at, at + 3) === '[ ]' || text.slice(at, at + 3) === '[x]' || text.slice(at, at + 3) === '[X]')

/**
 * Where a task's `[` is in the stored body, or undefined when it cannot be
 * found for certain — and then the box is drawn and cannot be pressed, since
 * pressing it would flip whatever stands at a guessed place.
 *
 * GFM moves the item's first paragraph to start after the marker and the
 * space after it (`mdast-util-gfm-task-list-item`), or leaves it at the `[`
 * when nothing but the marker and a space came before the next inline. So the
 * `]` is the last thing before the paragraph but spaces, or the `[` is at its
 * start — looked for in that order, because in `- [ ] [ ] two` the paragraph
 * starts at the second `[ ]`, which is words and no marker. Failing both, it
 * is read forward from the item's bullet: spaces,
 * the bullet (`-`, `*`, `+`, or digits and `.` or `)`), spaces, the marker.
 * Offsets are the parser's, in the body as stored — CRLF and the stand-ins
 * for `|` (`unusedStandIn`) included — so nothing has to be added back.
 */
const taskOffsetOf = (text: string, item: MdNode, paragraph: MdNode | undefined): number | undefined => {
  const start = paragraph?.position?.start.offset
  if (start !== undefined) {
    let back = start - 1
    while (back >= 0 && (text[back] === ' ' || text[back] === '\t')) back -= 1
    if (text[back] === ']' && markerAt(text, back - 2)) return back - 2
    if (markerAt(text, start)) return start
  }
  let at = item.position?.start.offset
  if (at === undefined) return undefined
  while (text[at] === ' ' || text[at] === '\t') at += 1
  if (text[at] === '-' || text[at] === '*' || text[at] === '+') at += 1
  else {
    const digits = at
    while (text[at]! >= '0' && text[at]! <= '9') at += 1
    if (at === digits || (text[at] !== '.' && text[at] !== ')')) return undefined
    at += 1
  }
  while (text[at] === ' ' || text[at] === '\t') at += 1
  return markerAt(text, at) ? at : undefined
}

/**
 * A GFM task item as this screen draws it: a `task-box` in front of its
 * words, where GFM would put its `<input>`, and the item marked `task` (or
 * `task pending` while its change is being saved). `checked` is cleared so
 * that `mdast-util-to-hast` adds no box and no class of its own.
 */
const drawTask = (item: MdNode, settings: Settings) => {
  if (typeof item.checked !== 'boolean') return
  const checked = item.checked
  item.checked = null
  const children = item.children ?? (item.children = [])
  let paragraph = children[0]?.type === 'paragraph' ? children[0] : undefined
  const found = taskOffsetOf(settings.text, item, paragraph)
  // And it says what GFM read there, or it is some other box.
  const offset = found !== undefined && (settings.text[found + 1] !== ' ') === checked ? found : undefined
  if (!paragraph) {
    paragraph = { type: 'paragraph', children: [] }
    children.unshift(paragraph)
  }
  const label = wordsOf(paragraph).trim()
  const pending = offset !== undefined && settings.pendingTask === offset
  ;(paragraph.children ?? (paragraph.children = [])).unshift({
    type: 'taskBox',
    data: {
      hName: 'task-box',
      hProperties: { taskOffset: offset ?? -1, taskChecked: checked, taskLabel: label },
    },
  })
  item.data = {
    ...item.data,
    hProperties: pending ? { className: 'task pending', ariaBusy: true } : { className: 'task' },
  }
}

/**
 * One node, after its children, as the nodes it is drawn as. Everything this
 * file adds to GFM happens here, in one walk over the tree.
 */
const rewrite = (node: MdNode, settings: Settings, unlinked: boolean): MdNode[] => {
  // The stand-ins for `|` back, wherever a `[[...]]` ended up: code, an
  // address, a picture's alt text, or the text read for links below.
  const back = settings.restore
  for (const field of ['value', 'url', 'alt', 'title', 'lang', 'meta'] as const) {
    const value = node[field]
    if (typeof value === 'string') node[field] = back(value)
  }

  // HTML is text. `react-markdown` would also turn it into text — but only
  // after it is past the point where links are read, and naming it here says
  // that it never becomes markup.
  if (node.type === 'html') return unlinked ? [textNode(node.value ?? '')] : linkified(node.value ?? '', settings)
  if (node.type === 'text') {
    const value = node.value ?? ''
    return unlinked || (!value.includes('[[') && !value.includes('#')) ? [node] : linkified(value, settings)
  }

  // A footnote (GFM) would be drawn with ids and `#` links of its own, which
  // repeat when a screen shows several bodies and which no `href` here may
  // be. Its mark is shown as written, and its text where it was written.
  if (node.type === 'footnoteReference') return [textNode(`[^${node.label ?? ''}]`)]

  if (node.children) {
    const inner = unlinked || UNLINKED.has(node.type)
    const flow = FLOW_PARENTS.has(node.type)
    node.children = node.children.flatMap((child) => {
      const drawn = rewrite(child, settings, inner)
      // An HTML block is text standing among blocks: a paragraph of it.
      return flow && child.type === 'html' ? [{ type: 'paragraph', children: drawn }] : drawn
    })
  }

  switch (node.type) {
    case 'footnoteDefinition':
      return [{ type: 'paragraph', children: [textNode(`[^${node.label ?? ''}]:`)] }, ...(node.children ?? [])]
    // A page's title is its only `h1`, so a body's headings start one below.
    case 'heading':
      node.depth = Math.min((node.depth ?? 1) + 1, 6)
      return [node]
    // Drawn by `MermaidDiagram` (#253); every other fence is GFM's code block.
    // Only the drawing differs: the index reads both as code.
    case 'code':
      if (!isMermaidInfo(node.lang ?? '')) return [node]
      return [{ type: 'mermaid', position: node.position, data: { hName: 'mermaid-diagram', hProperties: { source: node.value ?? '' } } }]
    // As wide as it needs, scrolled sideways inside its wrapper (`globals.css`).
    case 'table':
      return [{ type: 'tableWrap', data: { hName: 'div', hProperties: { className: 'table-wrap' } }, children: [node] }]
    case 'listItem':
      drawTask(node, settings)
      return [node]
    default:
      return [node]
  }
}

/** Whether an address is one a link may go to on the web. */
const isWebAddress = (href: string): boolean => href.startsWith('https://') || href.startsWith('http://')

/**
 * Every address `react-markdown` puts in an attribute: kept when it is
 * http(s) or a file of the workspace, and emptied otherwise — so that what
 * `Anchor` and `Picture` are handed is already one of those, or nothing.
 * The schemes are named that are allowed, not the ones that are not.
 */
const urlTransform: NonNullable<Options['urlTransform']> = (url) =>
  isWebAddress(url) || fileIdOfHref(url) !== undefined || localIdOfHref(url) !== undefined ? url : ''

/**
 * What a run of React nodes says, as words: a file's button is labelled by
 * the words of its link, which GFM has already read into elements.
 */
const plainText = (node: ReactNode): string => {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(plainText).join('')
  if (!isValidElement(node)) return ''
  const props = node.props as { children?: ReactNode }
  return plainText(props.children)
}

/** `[label](address)`, an autolink, or a reference: one of the three things a link may be, or its words. */
const Anchor = ({ href, children }: { href?: string; children?: ReactNode }) => {
  const fileId = href ? fileIdOfHref(href) : undefined
  // A file of this workspace (#163): a button that asks for a download URL
  // when pressed. The body holds the id and never a URL.
  if (fileId) return <FileLink fileId={fileId} label={plainText(children)} />
  // A file an editor holds and uploads on save (#268): its name, never a
  // link, since no file of that id exists to link to.
  const localId = href ? localIdOfHref(href) : undefined
  if (localId) return <QueuedFile localId={localId} label={plainText(children)} image={false} />
  if (href && isWebAddress(href)) {
    return (
      <a href={href} rel="noreferrer noopener">
        {children}
      </a>
    )
  }
  // `urlTransform` emptied it: `javascript:`, `mailto:`, a relative path. Words.
  return <>{children}</>
}

/**
 * `![alt](address)`: a picture of a file of this workspace (#268), and only
 * that. An address somebody wrote is never fetched by a reader's browser — it
 * is a link to the address, named by the alt text.
 */
const Picture = ({ src, alt }: { src?: unknown; alt?: string }) => {
  const href = typeof src === 'string' ? src : ''
  const words = alt ?? ''
  const fileId = fileIdOfHref(href)
  if (fileId) return <FileImage fileId={fileId} alt={words} />
  const localId = localIdOfHref(href)
  if (localId) return <QueuedFile localId={localId} label={words} image />
  if (isWebAddress(href)) {
    return (
      <a href={href} rel="noreferrer noopener">
        {words || href}
      </a>
    )
  }
  return <>{words}</>
}

type WorkspaceLinkProps = { href?: string; className?: string; 'data-keyword'?: string; children?: ReactNode }

/** `[[...]]` or `#12`: a link into this workspace, asking first when an edit would be left. */
const WorkspaceLink = ({ href, className, 'data-keyword': keyword, children }: WorkspaceLinkProps) => (
  <Link href={href ?? '/'} className={className} data-keyword={keyword}>
    {children}
  </Link>
)

const Diagram = ({ source }: { source?: string }) => <MermaidDiagram source={source ?? ''} />

/**
 * The components a body is drawn with. The names that are not HTML are this
 * file's own (`rewrite`); `Components` only knows HTML's, hence the cast.
 * Made once: a component made per render would be a new type each time, and
 * React would take down and put back everything drawn with it.
 */
const components = {
  a: Anchor,
  img: Picture,
  'wiki-link': WorkspaceLink,
  'issue-ref': WorkspaceLink,
  'mermaid-diagram': Diagram,
} as Components

/** A task's box, pressed: where its `[` is in the body, and whether it was ticked before the press. */
export type TaskToggle = { offset: number; checked: boolean }

/** The part of a hast node this file writes: an element's name, its properties, its children. */
type HastNode = { type: string; tagName?: string; properties?: Record<string, unknown>; children?: HastNode[] }

/**
 * Each `task-box` (`drawTask`) as the checkbox it is drawn as.
 *
 * A box is only drawn unless whoever draws the body says what pressing it
 * does (`onToggleTask`). Ticking one rewrites the body, and a body is written
 * only against the revision it was read at (compare-and-swap): so only the
 * page screen, which shows the current revision and knows its id, offers it —
 * an edit's preview, a version in the history and a comment never do. That
 * screen writes the change (`saveTaskToggle` in `task-toggle.ts`), and a
 * refusal because somebody wrote first is said, not worked round. A box whose
 * `[` could not be found for certain (`taskOffsetOf`) is never pressable.
 *
 * Written into the HTML tree, after `remark-rehype`, rather than as a
 * component: the handler is a function, which the Markdown tree cannot carry
 * (`mdast-util-to-hast` clones what it is given), and a component made per
 * render to close over it would be a new type each time — every box taken
 * down and put back on each render, and the focus of the one just pressed
 * lost with it. An `<input>` element keeps its place.
 *
 * The box is named by its item's words (`aria-label`) rather than by
 * `aria-labelledby`: an id would have to be unique on a screen that draws
 * several bodies at once, and `useId` is not to be had where `Markdown` is
 * called as a plain function.
 */
const wireTasks = (
  node: HastNode,
  tasks: { onToggleTask?: (task: TaskToggle) => void; pendingTask?: number | null; waiting: boolean },
) => {
  if (node.type === 'element' && node.tagName === 'task-box') {
    const properties = node.properties ?? {}
    const offset = typeof properties.taskOffset === 'number' ? properties.taskOffset : -1
    const checked = properties.taskChecked === true
    const ariaLabel = typeof properties.taskLabel === 'string' && properties.taskLabel !== '' ? properties.taskLabel : undefined
    const press = tasks.onToggleTask
    node.tagName = 'input'
    node.children = []
    node.properties =
      press && offset >= 0
        ? {
            type: 'checkbox',
            // While it is saved, the box shows what was asked for.
            checked: tasks.pendingTask === offset ? !checked : checked,
            disabled: tasks.waiting,
            ariaLabel,
            onChange: () => press({ offset, checked }),
          }
        : { type: 'checkbox', checked, disabled: true, readOnly: true, ariaLabel }
    return
  }
  for (const child of node.children ?? []) wireTasks(child, tasks)
}

export const Markdown = ({
  text,
  missing,
  onToggleTask,
  pendingTask,
  tasksDisabled,
}: {
  text: string
  /** Keywords known to have no document, drawn as red links. Nothing is asked per link. */
  missing?: ReadonlySet<string>
  /**
   * Makes task boxes something to press, and is called with which one was.
   * Without it — a preview, a version in the history, a comment — a box is
   * only drawn (see `componentsFor`). The caller writes the change, against
   * the revision it drew.
   */
  onToggleTask?: (task: TaskToggle) => void
  /** The task whose change is being saved: drawn as it will be, and marked as waiting. Every box waits with it. */
  pendingTask?: number | null
  /** Every box held still, while something else on the screen is being written. */
  tasksDisabled?: boolean
}) => {
  const { masked, restore } = maskWikiLinks(text)
  const settings: Settings = { text, restore, missing, pendingTask }
  const waiting = tasksDisabled === true || (pendingTask !== null && pendingTask !== undefined)
  // `react-markdown`'s synchronous `Markdown`, called as the function it is:
  // it uses no hooks, so neither does this, and a test can call this one as a
  // function too and walk what it returns.
  const drawn = ReactMarkdown({
    children: masked,
    // `~one~` is not struck through: a single tilde is how a range is written
    // (`3~5日`), and GitHub's two are enough.
    remarkPlugins: [[remarkGfm, { singleTilde: false }], () => (tree: unknown) => void rewrite(tree as MdNode, settings, false)],
    rehypePlugins: [() => (tree: unknown) => wireTasks(tree as HastNode, { onToggleTask, pendingTask, waiting })],
    components,
    urlTransform,
  })
  return <div className="prose">{drawn}</div>
}

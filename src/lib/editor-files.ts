/**
 * Files dropped or pasted into a page editor (#268), without React or the
 * network: what goes into the body, which paste is one, and how a save
 * uploads them.
 *
 * **Nothing is uploaded until Save.** A dropped file becomes a placeholder in
 * the body — `![name](alayashiki-file:local-<id>)` for a picture,
 * `[name](alayashiki-file:local-<id>)` for anything else — and the `File`
 * stays in the editor, keyed by that id. Leaving, cancelling or discarding the
 * draft therefore creates nothing on the server: no row, no bytes, and for a
 * new page no page. The same holds for both editors, which is the point: a new
 * page has no id to upload to before it is created, and an edit should not
 * leave files on a page that nobody saved a body linking.
 *
 * **Save uploads what the body still names.** A placeholder deleted from the
 * text is a file not wanted, so it is not sent and leaves the queue. Each one
 * that uploads is swapped for its real id as it lands, so a save that stopped
 * part-way is retried with only the rest; the body is written once, after the
 * last one. A file that uploaded is attached to the page from that moment —
 * listed under its files, bytes and all — whether or not the body that links
 * it is ever saved: an upload cannot be taken back, only purged by an
 * administrator. The notices say so.
 */
import { MAX_PAGE_CONTENT_BYTES, MAX_PAGE_FILE_BYTES } from '../../amplify/shared/constants'
import type { PageFormat } from '../../amplify/shared/constants'
import { utf8ByteLength } from '../../amplify/shared/content'
import { FILE_LINK_SCHEME } from '../../amplify/shared/files'
import { parseSvg, svgInsertRange } from '../../amplify/shared/svg'
import { editArguments, type EditArguments, type Fields } from './edit'
import { LOCAL_FILE_PREFIX, fileLabel, isInlineImageType } from './file-links'

/** What is read of a `File` here, so a test can hand in a plain object. */
export type LocalFile = { name: string; size: number; type: string }

/** The files an editor holds, by local id (`local-…`). */
export type FileQueue<F extends LocalFile = LocalFile> = ReadonlyMap<string, F>

/** A new local id. Random, so two drops — or two tabs' drafts — never share one. */
export const newLocalId = (): string => `${LOCAL_FILE_PREFIX}${crypto.randomUUID()}`

/**
 * The name a file is uploaded under. A pasted picture usually arrives called
 * `image.png`, but nothing promises a name at all, and the server takes none
 * that is blank.
 */
export const uploadName = (file: Pick<LocalFile, 'name'>): string => file.name.trim() || 'file'

/** A file's name as an XML attribute's value, for an SVG placeholder's `aria-label`. */
const xmlAttribute = (text: string): string =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

/**
 * Where a picture dropped into a drawing goes, and how big (#339): the top
 * left corner, at a size that shows it, for the person or agent to move. Its
 * own proportions are kept inside the box (`preserveAspectRatio`).
 */
export const SVG_IMAGE_BOX = { width: 320, height: 240 }

/** An `<image>` for a drawing, naming a file by its id — a workspace one, or a local one until the save uploads it. */
export const svgImageText = (id: string, label: string): string =>
  `<image href="${FILE_LINK_SCHEME}${id}" x="0" y="0" width="${SVG_IMAGE_BOX.width}" height="${SVG_IMAGE_BOX.height}"` +
  ` preserveAspectRatio="xMidYMid meet" aria-label="${xmlAttribute(fileLabel(label))}"/>`

/**
 * The body text a queued file starts as: a picture for the inline image types,
 * a link for the rest — or, in a drawing, an `<image>` (#339).
 */
export const placeholderText = (file: LocalFile, localId: string, format: PageFormat = 'markdown'): string =>
  format === 'svg'
    ? svgImageText(localId, uploadName(file))
    : `${isInlineImageType(file.type) ? '!' : ''}[${fileLabel(uploadName(file))}](${FILE_LINK_SCHEME}${localId})`

/**
 * Why a file was not taken: nothing to upload, more than a page file may be,
 * or — for a drawing, which only shows pictures — not a picture it can show.
 */
export type FileRejection = { name: string; reason: 'empty' | 'tooLarge' | 'notImage' }

export const rejectionOf = (file: LocalFile, format: PageFormat = 'markdown'): FileRejection['reason'] | undefined =>
  file.size === 0
    ? 'empty'
    : file.size > MAX_PAGE_FILE_BYTES
      ? 'tooLarge'
      : format === 'svg' && !isInlineImageType(file.type)
        ? 'notImage'
        : undefined

/** Where the textarea's selection was: the files replace it. */
export type Selection = { start: number; end: number }

/** Why a picture cannot go into a drawing where it was asked for: `svgInsertRange` says which is which. */
export type BlockRefusal = 'svgBroken' | 'svgPlace'

export type BlockPlan =
  | { kind: 'inserted'; content: string; caret: number }
  /** The body would be over what a page may hold. */
  | { kind: 'overLimit' }
  | { kind: BlockRefusal }

/**
 * The body with `block` in place of the selection, on lines of its own, and
 * where the caret goes after it. The one way anything is put into a body from
 * outside the keyboard: files dropped or pasted, and a picture chosen from
 * those already attached.
 *
 * In a drawing it goes only where elements can (`svgInsertRange`), and the
 * result is read once more before it is taken, so what was a drawing still is.
 */
export const insertBlock = (args: {
  content: string
  selection: Selection
  block: string
  format: PageFormat
}): BlockPlan => {
  const { content, block } = args
  // A selection the textarea reports out of order or past the end is read as
  // the nearest one that is not, rather than trusted to slice with.
  let start = Math.max(0, Math.min(args.selection.start, args.selection.end, content.length))
  let end = Math.max(start, Math.min(Math.max(args.selection.start, args.selection.end), content.length))
  if (args.format === 'svg') {
    const range = svgInsertRange(content, start, end)
    if (!range.ok) return { kind: range.reason === 'broken' ? 'svgBroken' : 'svgPlace' }
    start = range.start
    end = range.end
  }
  const before = content.slice(0, start)
  const after = content.slice(end)
  const lead = before === '' || before.endsWith('\n') ? '' : '\n'
  const trail = after === '' || after.startsWith('\n') ? '' : '\n'
  const next = `${before}${lead}${block}${trail}${after}`
  if (utf8ByteLength(next) > MAX_PAGE_CONTENT_BYTES) return { kind: 'overLimit' }
  if (args.format === 'svg' && !parseSvg(next).ok) return { kind: 'svgPlace' }
  return { kind: 'inserted', content: next, caret: before.length + lead.length + block.length }
}

export type InsertPlan<F extends LocalFile> =
  /** Nothing was taken: every file was refused, or there were none. */
  | { kind: 'none'; rejected: FileRejection[] }
  /** Taking them would put the body over what a page may hold, so none was. */
  | { kind: 'overLimit'; rejected: FileRejection[] }
  /** A drawing, and not a place in it a picture can go: none was taken. */
  | { kind: BlockRefusal; rejected: FileRejection[] }
  | { kind: 'inserted'; content: string; caret: number; queued: [string, F][]; rejected: FileRejection[] }

/**
 * The body with each acceptable file's placeholder in place of the selection,
 * one to a line, and where the caret goes after them.
 *
 * A placeholder is put on a line of its own — a line break is added before it
 * when the caret was mid-line, and after it when text follows — so a picture
 * dropped into a sentence does not split a word, and several dropped at once
 * read as a list of what was added. Files refused for their size are named and
 * left out; the others are still taken. A body that would grow past
 * `MAX_PAGE_CONTENT_BYTES` takes none, as typing past it would leave a draft
 * that cannot be saved.
 */
export const planInsert = <F extends LocalFile>(args: {
  content: string
  selection: Selection
  files: readonly F[]
  /** Placeholders with no file: one whose label is a dropped file's name takes that file, and no new link is written. */
  lost?: readonly LostPlaceholder[]
  makeId?: () => string
  /** What the body is written in: a drawing takes pictures only, as `<image>` elements (#339). */
  format?: PageFormat
}): InsertPlan<F> => {
  const { content, files } = args
  const format = args.format ?? 'markdown'
  const makeId = args.makeId ?? newLocalId
  const rejected: FileRejection[] = []
  const queued: [string, F][] = []
  const refilled: [string, F][] = []
  const lost = [...(args.lost ?? [])]
  for (const file of files) {
    const reason = rejectionOf(file, format)
    if (reason) {
      rejected.push({ name: uploadName(file), reason })
      continue
    }
    const at = lost.findIndex((one) => one.label === fileLabel(uploadName(file)))
    if (at !== -1) refilled.push([lost.splice(at, 1)[0]!.localId, file])
    else queued.push([makeId(), file])
  }
  if (queued.length === 0 && refilled.length === 0) return { kind: 'none', rejected }
  if (queued.length === 0) {
    return { kind: 'inserted', content, caret: Math.min(args.selection.end, content.length), queued: refilled, rejected }
  }

  const block = queued.map(([localId, file]) => placeholderText(file, localId, format)).join('\n')
  const plan = insertBlock({ content, selection: args.selection, block, format })
  if (plan.kind !== 'inserted') return { kind: plan.kind, rejected }
  return { ...plan, queued: [...refilled, ...queued], rejected }
}

/**
 * Whether a paste is of files, to be taken as attachments, or is the ordinary
 * paste it always was.
 *
 * Only files and no text: copying from a word processor or a web page puts a
 * picture of the selection on the clipboard beside its text, and the person
 * meant the text. A screenshot, or a file copied in a file manager, carries no
 * text, and that is the paste taken here.
 */
export const takesPaste = (clipboard: { fileCount: number; text: string }): boolean =>
  clipboard.fileCount > 0 && clipboard.text === ''

/**
 * Every local id a body names, in the order they first appear.
 *
 * Read with what closes the target — the `)` of a Markdown link, or the quote
 * of a drawing's `href="…"` (#339) — so the id is the whole of the target and
 * one id that happens to start another is never taken for it.
 */
const LOCAL_LINK = new RegExp(`${FILE_LINK_SCHEME}(${LOCAL_FILE_PREFIX}[0-9a-z-]{1,64})[)"']`, 'gi')

export const localIdsIn = (content: string): string[] => {
  const ids: string[] = []
  for (const match of content.matchAll(LOCAL_LINK)) {
    if (!ids.includes(match[1]!)) ids.push(match[1]!)
  }
  return ids
}

/** The body with every link to one local id pointing at the file it was uploaded as, in either format. */
export const replaceLocalId = (content: string, localId: string, fileId: string): string =>
  [')', '"', "'"].reduce(
    (text, end) => text.split(`${FILE_LINK_SCHEME}${localId}${end}`).join(`${FILE_LINK_SCHEME}${fileId}${end}`),
    content,
  )

/**
 * What the body names against what the editor holds: the queued files still
 * linked, which a save uploads, and the ids linked with no file behind them —
 * a tab reloaded, or a draft restored, after the `File`s were gone. Those
 * cannot be uploaded from here; saved as they are, they stay a name that was
 * never attached.
 */
export const queueState = <F extends LocalFile>(
  content: string,
  queue: FileQueue<F>,
): { pending: [string, F][]; lost: string[] } => {
  const pending: [string, F][] = []
  const lost: string[] = []
  for (const id of localIdsIn(content)) {
    const file = queue.get(id)
    if (file) pending.push([id, file])
    else lost.push(id)
  }
  return { pending, lost }
}

/**
 * A placeholder with no file behind it, and the label it was written with —
 * which, for one this editor wrote, is the file's name.
 *
 * Such a link names nothing anybody can fetch, so a save waits until each is
 * resolved (#269 review): linked to a file the page already has (an upload
 * that landed before the tab was closed is one), re-dropped, or unlinked.
 */
export type LostPlaceholder = { localId: string; label: string }

const placeholderLink = (localId: string): RegExp =>
  new RegExp(`(!?)\\[([^\\]\\n]*)\\]\\(${FILE_LINK_SCHEME}${localId}\\)`, 'g')

/** A drawing's `<image>` naming a local id (#339), as `svgImageText` writes one or a person wrote it. */
const placeholderImage = (localId: string): RegExp =>
  new RegExp(`<image\\b[^>]*?\\bhref=(["'])${FILE_LINK_SCHEME}${localId}\\1[^>]*?/>`, 'g')

/** The label of a drawing's placeholder: its `aria-label`, with what `svgImageText` escaped read back. */
const imageLabel = (element: string): string =>
  (/\baria-label="([^"]*)"/.exec(element)?.[1] ?? '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')

export const lostPlaceholders = (content: string, queue: FileQueue): LostPlaceholder[] =>
  queueState(content, queue).lost.map((localId) => {
    const link = placeholderLink(localId).exec(content)
    const image = link ? null : placeholderImage(localId).exec(content)
    return { localId, label: link?.[2] ?? (image ? imageLabel(image[0]) : '') }
  })

/**
 * The body with every link to a local id turned back into its label, as plain
 * text — or, in a drawing, with the `<image>` taken out, since a label alone
 * there would be text outside any element.
 */
export const unlinkLocalId = (content: string, localId: string): string =>
  content
    .replace(placeholderLink(localId), (_whole, _bang, label: string) => label)
    .replace(placeholderImage(localId), '')

/**
 * The body with every placeholder taken out, as a new page is first created
 * (#269 re-review): a local id names a file only this tab holds, so no
 * version the server keeps may carry one — a tab closed between the create
 * and the write that links the uploads would otherwise leave it on the page
 * and in its history. A line that held nothing but placeholders goes with
 * them. The placeholders themselves are kept in the page's draft, which is
 * what the uploads and the following edit work from.
 */
const ANY_PLACEHOLDER = new RegExp(
  `!?\\[[^\\]\\n]*\\]\\(${FILE_LINK_SCHEME}${LOCAL_FILE_PREFIX}[0-9a-z-]{1,64}\\)` +
    `|<image\\b[^>]*?\\bhref=(["'])${FILE_LINK_SCHEME}${LOCAL_FILE_PREFIX}[0-9a-z-]{1,64}\\1[^>]*?/>`,
  'gi',
)

export const withoutLocalLinks = (content: string): string =>
  content
    .split('\n')
    .flatMap((line) => {
      const stripped = line.replace(ANY_PLACEHOLDER, '')
      return stripped !== line && stripped.trim() === '' ? [] : [stripped]
    })
    .join('\n')

/** A file of the page as `readPage` lists it: what is read of it to offer it for a placeholder. */
export type AttachedFile = { fileId: string; name: string; status: string; purgeState?: string | null }

/** The files a placeholder may be linked to: any of the page's but a purged one, which has no name and no bytes. */
export const linkableFiles = <A extends AttachedFile>(files: readonly A[]): A[] =>
  files.filter((file) => !file.purgeState)

/**
 * The page's file a placeholder most likely meant: the one whose name became
 * its label, a ready one before a pending one when two share it.
 */
export const suggestFile = <A extends AttachedFile>(label: string, files: readonly A[]): A | undefined => {
  const named = linkableFiles(files).filter((file) => fileLabel(uploadName(file)) === label)
  return named.find((file) => file.status === 'ready') ?? named[0]
}

/**
 * One file's upload, as the save reads it: the id it was stored as, or why it
 * was not. `unconfirmed` is what to say of one whose bytes were sent but whose
 * confirmation failed (#208): it is the page's and its id goes in the body,
 * but it is "not uploaded yet" until the next `fileUrl` sees the bytes.
 */
export type FileUpload = { kind: 'uploaded'; fileId: string; unconfirmed?: string } | { kind: 'failed'; message: string }

/** A file named in a notice: why it failed, or what to say of its confirmation. */
export type FileFailure = { localId: string; name: string; message: string }

export type Attached<F extends LocalFile> = {
  /** The body with every placeholder that uploaded pointing at its file. */
  content: string
  /** What is left to upload: the files that failed. Those no longer linked are gone. */
  queue: Map<string, F>
  failures: FileFailure[]
  /** Files that uploaded but could not be confirmed, with the notice for each. */
  unconfirmed: FileFailure[]
}

/** How many uploads are out at once: enough to overlap, few enough not to choke a phone's connection. */
export const UPLOADS_AT_ONCE = 3

/**
 * Uploads every queued file the body still links, `limit` at a time, and
 * answers the body with each that landed swapped for its id.
 *
 * `onUploaded` is called as each one lands, so the screen can swap it in its
 * draft at once: a save that stops on a failure then retries with only what
 * has not landed, and never uploads a file twice. An upload
 * that throws is a failure like one that answers one.
 */
export const attachQueued = async <F extends LocalFile>(args: {
  content: string
  queue: FileQueue<F>
  upload: (file: F) => Promise<FileUpload>
  onUploaded?: (localId: string, fileId: string) => void
  limit?: number
}): Promise<Attached<F>> => {
  const { pending } = queueState(args.content, args.queue)
  let content = args.content
  const queue = new Map<string, F>()
  const failures: FileFailure[] = []
  const unconfirmed: FileFailure[] = []
  let next = 0
  const worker = async () => {
    while (next < pending.length) {
      const [localId, file] = pending[next]!
      next += 1
      let outcome: FileUpload
      try {
        outcome = await args.upload(file)
      } catch (cause) {
        console.error('uploading a queued file threw', { localId, cause })
        outcome = { kind: 'failed', message: cause instanceof Error ? cause.message : 'upload failed' }
      }
      if (outcome.kind === 'uploaded') {
        content = replaceLocalId(content, localId, outcome.fileId)
        if (outcome.unconfirmed) unconfirmed.push({ localId, name: uploadName(file), message: outcome.unconfirmed })
        args.onUploaded?.(localId, outcome.fileId)
      } else {
        queue.set(localId, file)
        failures.push({ localId, name: uploadName(file), message: outcome.message })
      }
    }
  }
  const workers = Math.max(1, Math.min(args.limit ?? UPLOADS_AT_ONCE, pending.length))
  await Promise.all(Array.from({ length: workers }, worker))
  // In the order the body names them, however the uploads finished.
  const order = pending.map(([id]) => id)
  const inOrder = (a: FileFailure, b: FileFailure) => order.indexOf(a.localId) - order.indexOf(b.localId)
  failures.sort(inOrder)
  unconfirmed.sort(inOrder)
  return { content, queue, failures, unconfirmed }
}

/**
 * A new page whose files did not all attach, handed to its edit screen: the
 * body as far as it got, the files still to upload, and what went wrong.
 *
 * The page exists by then — it had to, for the files to have a page to belong
 * to — so the work continues where an existing page's would, on its edit
 * screen, rather than on a new-page screen that would create it a second time.
 */
export type Handover<F extends LocalFile = LocalFile> = {
  pageId: string
  /** The revision the page was created as: what the handed body is written over. */
  revisionId: string
  content: string
  files: Map<string, F>
  failures: FileFailure[]
  unconfirmed: FileFailure[]
  /** Why the edit after the uploads was not saved, when the uploads were not what failed. */
  error: string | null
}

/**
 * The second half of creating a page with files: they are uploaded to the
 * page just made, and its body saved once more with their ids.
 *
 * The page is created first, because a file is uploaded to a page and there
 * is none before — and created without its placeholders (`withoutLocalLinks`),
 * so whatever stops here leaves no link to a file only this tab had. `content`
 * is the body as the person wrote it, placeholders and all: the uploads work
 * from it, and the edit that follows writes it with only real ids in it. When
 * anything fails here, nothing is lost and nothing is created twice: the
 * answer is the handover for the page's edit screen.
 */
export const attachAfterCreate = async <F extends LocalFile>(args: {
  pageId: string
  revisionId: string
  /** The page as it was created: `withoutLocalLinks` of the body. */
  fields: Fields
  /** The body as written, with its placeholders. */
  content: string
  queue: FileQueue<F>
  upload: (file: F) => Promise<FileUpload>
  /** `writePage` with these arguments: null when it saved, or why it did not. */
  edit: (edit: EditArguments) => Promise<string | null>
  limit?: number
}): Promise<{ kind: 'done'; unconfirmed: FileFailure[] } | { kind: 'handover'; handover: Handover<F> }> => {
  const { pageId, revisionId, fields } = args
  const attached = await attachQueued({
    content: args.content,
    queue: args.queue,
    upload: args.upload,
    ...(args.limit !== undefined ? { limit: args.limit } : {}),
  })
  const handover = (error: string | null): { kind: 'handover'; handover: Handover<F> } => ({
    kind: 'handover',
    handover: {
      pageId,
      revisionId,
      content: attached.content,
      files: attached.queue,
      failures: attached.failures,
      unconfirmed: attached.unconfirmed,
      error,
    },
  })
  // Every placeholder has to have become an id: one left — a failure, or a
  // link with no file behind it — waits on the edit screen rather than going
  // to the server.
  if (attached.failures.length > 0 || localIdsIn(attached.content).length > 0) return handover(null)
  const edit = editArguments({
    pageId,
    expectedRevisionId: revisionId,
    opened: fields,
    draft: { ...fields, content: attached.content },
    summary: '',
    resolves: [],
  })
  const done = { kind: 'done' as const, unconfirmed: attached.unconfirmed }
  if (!edit) return done
  let error: string | null
  try {
    error = await args.edit(edit)
  } catch (cause) {
    console.error('saving the new page with its files threw', cause)
    error = cause instanceof Error ? cause.message : 'writePage failed'
  }
  return error === null ? done : handover(error)
}

/*
 * The handover itself, kept in memory: a `File` cannot be put in Web Storage,
 * and the edit screen is reached by a client-side navigation in the same tab,
 * so the module outlives the screen that wrote it. The draft goes to storage
 * beside it (`drafts` in `edit.ts`), under the page's own draft key, so a
 * reload or a reopened tab keeps the text even though it loses the files — and
 * the editor then says which placeholders it no longer has files for.
 *
 * **File bytes are not kept with a draft (#271).** Web Storage holds strings,
 * a few MiB per origin, and a page's files go up to 25 MiB each; IndexedDB
 * could hold them, but a browser keeping every dropped file of every unsaved
 * edit is a second store of attachments, with its own quota, eviction and
 * cleanup, for the rare case of closing a tab between dropping and saving. A
 * placeholder whose file is gone is listed by the editor and blocks Save until
 * it is linked, removed or dropped again, so what is lost is said, never saved
 * as a broken link.
 */
const handovers = new Map<string, Handover<LocalFile>>()

export const handOver = <F extends LocalFile>(handover: Handover<F>): void => {
  handovers.set(handover.pageId, handover as unknown as Handover<LocalFile>)
}

/** The handover for a page, once: taking it removes it. */
export const takeHandover = <F extends LocalFile>(pageId: string): Handover<F> | undefined => {
  const found = handovers.get(pageId)
  handovers.delete(pageId)
  return found as unknown as Handover<F> | undefined
}

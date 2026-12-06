/**
 * Ticking a task's box on the page screen (#276): the body with that one
 * marker flipped, written against the revision the screen shows.
 *
 * No React and no network here — `writePage` is handed in — so that what is
 * sent, and what each answer is taken to mean, can be tested without a page.
 *
 * **It is an edit like any other.** The arguments are `editArguments`', so only
 * the content is sent (title, type and status are left where they are, at the
 * server's latest), with no summary, and `expectedRevisionId` is the revision
 * drawn. Somebody who wrote in between makes it a conflict, and nothing of
 * theirs is overwritten: the screen reads the page again and says so, and the
 * person ticks the box again on what is there now if it is still wanted. No
 * merge is attempted — the other change may have moved, reworded or ticked
 * that very item, and guessing which is how a box ends up ticking another one.
 */
import { editArguments, fieldsOf, type EditArguments } from './edit'
import { refusalOf } from './pages'

/**
 * `content` with the task marker at `offset` flipped: `[ ]` to `[x]`, or
 * `[x]` / `[X]` to `[ ]`. Null when the three characters there are not the
 * marker that was drawn, ticked or not as `wasChecked` says — the text is not
 * the one the box was drawn from, and flipping whatever is there would edit
 * something nobody pressed. Every other character, line endings included, is
 * left as it was.
 */
export const toggleTask = (content: string, offset: number, wasChecked: boolean): string | null => {
  if (!Number.isInteger(offset) || offset < 0) return null
  const marker = content.slice(offset, offset + 3)
  const expected = wasChecked ? marker === '[x]' || marker === '[X]' : marker === '[ ]'
  if (!expected) return null
  return `${content.slice(0, offset)}${wasChecked ? '[ ]' : '[x]'}${content.slice(offset + 3)}`
}

/** The page as the screen shows it: what an edit of it is worked out from. */
export type ShownPage = {
  pageId: string
  currentRevisionId: string
  content: string
  title: string
  type: string
  status: string
}

/**
 * - `saved`: written; `content` is the body sent and `revisionId` the revision
 *   the server made of it (#329), so the screen can show both without reading
 *   the page again. `revisionId` is null when the answer did not name one, and
 *   then only a read can say what the page is at.
 * - `conflict`: somebody wrote first, or the shown text no longer has the
 *   marker; nothing was written, and the screen reads the latest.
 * - `gone`: the page was deleted, or is being purged, meanwhile; reading it
 *   again shows that.
 * - `failed`: anything else; nothing is known to have been written, and the
 *   screen keeps what it shows and says why.
 */
export type ToggleOutcome =
  | { kind: 'saved'; content: string; revisionId: string | null; updatedAt: string | null }
  | { kind: 'conflict' }
  | { kind: 'gone' }
  | { kind: 'failed'; message: string }

export type WritePage = (args: EditArguments) => Promise<{
  data?: unknown
  errors?: readonly { message: string }[] | null
}>

/** Flips one task of `page` and writes it, and says what came of it. Never throws. */
export const saveTaskToggle = async (args: {
  page: ShownPage
  offset: number
  checked: boolean
  write: WritePage
}): Promise<ToggleOutcome> => {
  const { page } = args
  const content = toggleTask(page.content, args.offset, args.checked)
  if (content === null) {
    console.error('a task box named no marker in the shown text', { pageId: page.pageId, offset: args.offset })
    return { kind: 'conflict' }
  }
  const opened = fieldsOf(page)
  const edit = editArguments({
    pageId: page.pageId,
    expectedRevisionId: page.currentRevisionId,
    opened,
    draft: { ...opened, content },
    summary: '',
    resolves: [],
  })
  // Flipping a marker always changes the content; this is only the type's question.
  if (edit === null) return { kind: 'failed', message: 'nothing to save' }
  try {
    const { data, errors } = await args.write(edit)
    if (errors?.length || !data) {
      const message = errors?.[0]?.message ?? 'writePage answered nothing'
      const { code } = refusalOf(message)
      if (code === 'conflict') return { kind: 'conflict' }
      if (code === 'gone' || code === 'notFound') return { kind: 'gone' }
      console.error('writePage for a task failed', errors)
      return { kind: 'failed', message }
    }
    const answer = data as { revisionId?: unknown; updatedAt?: unknown }
    return {
      kind: 'saved',
      content,
      revisionId: typeof answer.revisionId === 'string' && answer.revisionId !== '' ? answer.revisionId : null,
      updatedAt: typeof answer.updatedAt === 'string' ? answer.updatedAt : null,
    }
  } catch (cause) {
    console.error('writePage for a task threw', cause)
    return { kind: 'failed', message: cause instanceof Error ? cause.message : 'writePage failed' }
  }
}

/**
 * What the screen does around one tick (#276 review), apart from React so the
 * order of events can be tested.
 *
 * The page may be read again while the write is out — an upload finishing
 * asks for that — and a read is not leaving the page. So the answer is kept
 * as long as the same address is on screen (`stillHere`), not only while no
 * read has happened: dropping it then left the server written and the screen
 * on the read taken before the write, with the box held. Another address
 * opened meanwhile drops it: that page is not this one's to change, read
 * again or tell about.
 *
 * A saved tick is shown where the page stands (#329): `apply` is handed what
 * was saved and answers whether the screen took it, and only when it did not
 * is the page read again (`afterSaved` says when). A conflict or a page gone
 * is read again, so what is shown is what the server has. A failed write
 * changed nothing: the page stays as shown, and the box goes back with the
 * hold.
 */
export const runTaskToggle = async (args: {
  save: () => Promise<ToggleOutcome>
  stillHere: () => boolean
  hold: () => void
  release: () => void
  notice: (outcome: ToggleOutcome) => void
  /** Shows a saved tick without a read; false when the page has to be read again instead. */
  apply: (saved: Extract<ToggleOutcome, { kind: 'saved' }>) => boolean
  reload: () => void
}): Promise<ToggleOutcome | null> => {
  args.hold()
  const outcome = await args.save()
  if (!args.stillHere()) return null
  args.release()
  args.notice(outcome)
  if (outcome.kind === 'saved') {
    if (!args.apply(outcome)) args.reload()
  } else if (outcome.kind !== 'failed') args.reload()
  return outcome
}

/**
 * What a saved tick does to the screen (#329), given the revision the screen
 * shows when the answer arrives (`shown`, null while a read of the page is
 * out) and the one the write was made against (`base`).
 *
 * - `apply`: the screen still shows `base`. The saved body and its revision
 *   are put on the page as it stands, with no read: nothing is taken down and
 *   nothing scrolls.
 * - `keep`: the screen shows some other revision. The write was accepted
 *   against `base`, so nothing else was written between the two, and a read
 *   showing anything but `base` was answered after the write: it holds this
 *   tick already, or a later revision still. Putting the saved body over it
 *   could only take the page back.
 * - `reload`: a read is out, or the answer named no revision. That read may
 *   have been answered before the write, so the page is read again; the read
 *   begun last is the one shown, and it is begun after the write.
 */
export const afterSaved = (
  shown: string | null,
  base: string,
  revisionId: string | null,
): 'apply' | 'keep' | 'reload' => {
  if (revisionId === null || shown === null) return 'reload'
  return shown === base ? 'apply' : 'keep'
}

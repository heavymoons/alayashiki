'use client'

import Link from 'next/link'
import { useSearchParams } from 'next/navigation'
import { Suspense, useEffect, useRef, useState } from 'react'

import type { Schema } from '@/../amplify/data/schema'
import { Chrome } from '@/lib/chrome'
import { client } from '@/lib/client'
import { formatMoment } from '@/lib/dates'
import { diffLines, type LineDiff } from '@/lib/diff'
import { DiffView } from '@/lib/diff-view'
import { useLocale, useT } from '@/lib/locale'
import { Markdown } from '@/lib/markdown'
import { ListFooter } from '@/lib/page-list'
import { SvgView } from '@/lib/svg-view'
import { pageHref } from '@/lib/pages'
import {
  canRedact,
  comparable,
  MAX_REDACTION_TARGETS,
  newestRevisionId,
  redactionArgs,
  redactionKey,
} from '@/lib/redaction'
import { unwrap, useListing } from '@/lib/use-listing'
import { useViewer } from '@/lib/viewer'
import { Byline } from '@/lib/byline-view'

type Entry = NonNullable<Schema['PageHistoryEntry']['type']>

/**
 * A version's body as `readPage` answered it: empty, with `redactedAt`, once
 * redacted (#231); and what it is written in, which can differ from one
 * version to the next (#339).
 */
type Body = { content: string; format?: string | null; redactedAt?: string | null }

/** The body of one version, as `readPage` answered it for that revision. */
type Version = Body & { revisionId: string; at?: string | null }

/** Two versions and their diff — null when either is redacted, and there is nothing to compare. */
type Comparison = { from: Version; to: Version; diff: LineDiff | null }


export default function HistoryScreen() {
  return (
    <Suspense fallback={null}>
      <HistoryBody />
    </Suspense>
  )
}

/**
 * Everything that happened to one page, newest first: its versions, its
 * comments (hidden ones included) and its status changes, as one list.
 *
 * Named by `pageId` only. A title follows the name to whatever page holds it
 * now — and once a document is deleted, none does — so a history reached by
 * title could open another page's, or nothing.
 */
const HistoryBody = () => {
  const viewer = useViewer()
  const t = useT()
  const locale = useLocale()
  const params = useSearchParams()
  const pageId = params.get('id') ?? ''
  /** A revision whose change to open with, as a comment posted with it links here. */
  const asked = params.get('revision')

  const history = useListing<Entry>('history', pageId === '' ? undefined : pageId)
  const { reload } = history
  const [viewing, setViewing] = useState<Version | null>(null)
  const [from, setFrom] = useState<string | null>(null)
  const [to, setTo] = useState<string | null>(null)
  const [comparison, setComparison] = useState<Comparison | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  /** Rows an administrator chose to redact, by `redactionKey`. */
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set())
  /** The second step of redacting: the warning is on screen, and one more click sends it. */
  const [confirmingRedaction, setConfirmingRedaction] = useState(false)
  /** When the page was deleted, as its history said: an administrator is offered its purge then (#231). */
  const [deletedAt, setDeletedAt] = useState<string | null>(null)
  /** The second step of purging the page: the warning is on screen, and one more click sends it. */
  const [confirmingPurge, setConfirmingPurge] = useState(false)
  /** What the last purge answered, kept on screen after the history is read again. */
  const [purgeNotice, setPurgeNotice] = useState<string | null>(null)
  /**
   * Bodies already read, by revision: a version does not change, so it is read
   * once — until a redaction succeeds, which empties this.
   */
  const bodies = useRef(new Map<string, Body>())
  /**
   * The page whose history is on screen. The screen is reused when the id in
   * the query changes, so a version or a comparison read for the previous one
   * is dropped rather than shown under the next.
   */
  const shownPage = useRef(pageId)

  useEffect(() => {
    if (!viewer || pageId === '') return
    shownPage.current = pageId
    bodies.current = new Map()
    setBusy(false)
    setError(null)
    setViewing(null)
    setFrom(null)
    setTo(null)
    setComparison(null)
    setSelected(new Set())
    setConfirmingRedaction(false)
    setDeletedAt(null)
    setConfirmingPurge(false)
    setPurgeNotice(null)
    void reload(async (cursor) => {
      const data = unwrap(
        'pageHistory',
        await client.queries.pageHistory({
          pageId,
          newestFirst: true,
          limit: 50,
          ...(cursor ? { cursor } : {}),
        }),
      )
      if (shownPage.current === pageId) setDeletedAt(data.deletedAt ?? null)
      return { items: data.entries.filter((entry): entry is Entry => Boolean(entry)), cursor: data.cursor }
    }, pageId)
    // Opened to show one revision's change. The revision says what it was
    // written over, so this does not wait on the list: a comment's revision
    // may be further down the history than its first page reaches.
    if (asked) void showAsked(asked)
  }, [viewer, pageId, asked, reload])

  /** One revision's change, from the revision itself: its body and the one it was written over. */
  const showAsked = async (revisionId: string) => {
    const current = () => shownPage.current === pageId
    setError(null)
    setBusy(true)
    try {
      const data = unwrap('readPage', await client.queries.readPage({ pageId, revisionId }))
      if (!current()) return
      bodies.current.set(revisionId, { content: data.content, format: data.format, redactedAt: data.redactedAt })
      await showChange(revisionId, data.parentRevisionId ?? null, data.revisionCreatedAt ?? data.updatedAt)
    } catch (cause) {
      console.error('reading the asked revision failed', cause)
      if (current()) setError(cause instanceof Error ? cause.message : 'readPage failed')
    } finally {
      if (current()) setBusy(false)
    }
  }

  const body = async (revisionId: string): Promise<Body> => {
    const known = bodies.current.get(revisionId)
    if (known !== undefined) return known
    const data = unwrap('readPage', await client.queries.readPage({ pageId, revisionId }))
    const read = { content: data.content, format: data.format, redactedAt: data.redactedAt }
    bodies.current.set(revisionId, read)
    return read
  }

  const open = async (revisionId: string, at?: string | null) => {
    const current = () => shownPage.current === pageId
    setError(null)
    setBusy(true)
    try {
      const read = await body(revisionId)
      if (current()) setViewing({ ...read, revisionId, at })
    } catch (cause) {
      console.error('reading a version failed', cause)
      if (current()) setError(cause instanceof Error ? cause.message : 'readPage failed')
    } finally {
      if (current()) setBusy(false)
    }
  }

  const compare = async (from: string, to: string) => {
    const current = () => shownPage.current === pageId
    setError(null)
    setBusy(true)
    try {
      const [before, after] = await Promise.all([body(from), body(to)])
      if (!current()) return
      setComparison({
        from: { ...before, revisionId: from },
        to: { ...after, revisionId: to },
        // Never a diff against a redacted side: its empty body is not what it said.
        diff: comparable(before, after) ? diffLines(before.content, after.content) : null,
      })
    } catch (cause) {
      console.error('comparing versions failed', cause)
      if (current()) setError(cause instanceof Error ? cause.message : 'readPage failed')
    } finally {
      if (current()) setBusy(false)
    }
  }

  /**
   * What one revision changed: compared with the one before it, or the
   * revision itself when there is none — the page's first.
   */
  const showChange = async (revisionId: string, parentRevisionId: string | null, at?: string | null) => {
    if (parentRevisionId) await compare(parentRevisionId, revisionId)
    else await open(revisionId, at)
  }

  /**
   * Sends the selection, after the second click. The history is read again
   * whether it worked or not: a refusal may mean the rows have changed since.
   */
  const redact = async () => {
    const current = () => shownPage.current === pageId
    setError(null)
    setBusy(true)
    try {
      unwrap('redactPageHistory', await client.mutations.redactPageHistory(redactionArgs(pageId, selected)))
      if (!current()) return
      // What was read before is what was just removed: read it again if asked.
      bodies.current = new Map()
      setViewing(null)
      setComparison(null)
      setSelected(new Set())
    } catch (cause) {
      console.error('redacting history failed', cause)
      if (current()) setError(cause instanceof Error ? cause.message : 'redactPageHistory failed')
    } finally {
      if (current()) {
        setConfirmingRedaction(false)
        setBusy(false)
        history.retry()
      }
    }
  }

  /**
   * Purges the deleted page, after the second click (#231). Read again
   * whatever it answered: once it has begun the history is refused, and the
   * screen says so; a purge that stopped part-way says to press it again,
   * which goes on from where it stopped.
   */
  const purgePage = async () => {
    const current = () => shownPage.current === pageId
    setError(null)
    setBusy(true)
    try {
      const data = unwrap('purgePage', await client.mutations.purgePage({ pageId }))
      if (!current()) return
      bodies.current = new Map()
      setViewing(null)
      setComparison(null)
      setPurgeNotice(fill(t('history.purgePageDone'), '{kept}', data.keywordsKept))
    } catch (cause) {
      console.error('purging the page failed', cause)
      if (current()) {
        setPurgeNotice(`${t('history.purgePageFailed')} ${cause instanceof Error ? cause.message : 'purgePage failed'}`)
      }
    } finally {
      if (current()) {
        setConfirmingPurge(false)
        setBusy(false)
        history.retry()
      }
    }
  }

  /** Choosing again takes the confirmation back: it named the selection as it was. */
  const toggle = (key: string) => {
    setConfirmingRedaction(false)
    setSelected((before) => {
      const next = new Set(before)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  if (!viewer) {
    return (
      <main className="shell">
        <p>{t('common.notMember')}</p>
        <Link href="/">{t('common.back')}</Link>
      </main>
    )
  }

  if (pageId === '') {
    return (
      <Chrome title={t('page.history')} wide>
        <p className="error">name the page: ?id=</p>
      </Chrome>
    )
  }

  const entries = history.items
  const revisions = entries.filter((entry) => entry.entry === 'revision')
  // The newest version's title is what the page is called, or was when it went.
  // A redacted revision's title is empty; the current one never is redacted.
  const title = revisions[0]?.title || pageId
  const currentRevisionId = newestRevisionId(entries)
  // Which controls are worth showing, not permission: the server checks the role.
  const isAdmin = viewer.role === 'admin'
  const full = selected.size >= MAX_REDACTION_TARGETS
  /** The history refused because the page's purge has begun (#231): `gone:` with the purge's words. */
  const purgeBegun = history.error?.startsWith('gone: this page was purged') === true

  return (
    <Chrome title={`${t('page.history')}: ${title}`} wide>
      <div className="row wrap">
        <Link href={pageHref({ by: 'id', pageId })}>{t('history.toPage')}</Link>
      </div>

      <div className="row wrap">
        <button
          type="button"
          disabled={!from || !to || from === to || busy}
          onClick={() => {
            if (from && to) void compare(from, to)
          }}
        >
          {t('history.compare')}
        </button>
        <span className="hint">{t('history.pick')}</span>
      </div>

      {isAdmin ? (
        <div className="row wrap">
          {confirmingRedaction ? (
            <>
              <span className="warn">{fill(t('history.redactConfirm'), '{count}', selected.size)}</span>
              <button type="button" disabled={busy || selected.size === 0} onClick={() => void redact()}>
                {t('history.redactNow')}
              </button>
              <button type="button" disabled={busy} onClick={() => setConfirmingRedaction(false)}>
                {t('history.redactCancel')}
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                disabled={busy || selected.size === 0}
                onClick={() => setConfirmingRedaction(true)}
              >
                {fill(t('history.redact'), '{count}', selected.size)}
              </button>
              <span className="hint">{fill(t('history.redactPick'), '{max}', MAX_REDACTION_TARGETS)}</span>
            </>
          )}
        </div>
      ) : null}

      {/* Offered on a deleted page, and on one whose history is refused because its purge began: pressing it again goes on. */}
      {isAdmin && (deletedAt || purgeBegun) ? (
        <div className="row wrap">
          {confirmingPurge ? (
            <>
              <span className="warn">{t('history.purgePageConfirm')}</span>
              <button type="button" disabled={busy} onClick={() => void purgePage()}>
                {t('history.purgePageNow')}
              </button>
              <button type="button" disabled={busy} onClick={() => setConfirmingPurge(false)}>
                {t('history.redactCancel')}
              </button>
            </>
          ) : (
            <button type="button" disabled={busy} onClick={() => setConfirmingPurge(true)}>
              {t('history.purgePage')}
            </button>
          )}
        </div>
      ) : null}
      {purgeNotice ? <p className="hint">{purgeNotice}</p> : null}

      {comparison ? (
        <section className="detail">
          <div className="bar">
            <h2>{t('history.compare')}</h2>
            <button type="button" onClick={() => setComparison(null)}>
              {t('common.close')}
            </button>
          </div>
          {comparison.diff ? (
            <DiffView before={comparison.from.content} after={comparison.to.content} diff={comparison.diff} />
          ) : (
            <p className="hint">{t('history.redactedCompare')}</p>
          )}
          {/* Two drawings are also shown as drawn, the earlier first, under the change to their source (#339). */}
          {comparison.diff && (comparison.from.format === 'svg' || comparison.to.format === 'svg') ? (
            <div className="side-by-side">
              {[comparison.from, comparison.to].map((version) => (
                <div key={version.revisionId}>
                  {version.format === 'svg' ? <SvgView source={version.content} /> : <Markdown text={version.content} />}
                </div>
              ))}
            </div>
          ) : null}
        </section>
      ) : null}

      {viewing ? (
        <section className="detail">
          <div className="bar">
            <h2>
              {t('history.revision')} {viewing.at ? formatMoment(viewing.at, locale) : viewing.revisionId}
            </h2>
            <button type="button" onClick={() => setViewing(null)}>
              {t('common.close')}
            </button>
          </div>
          {viewing.redactedAt ? (
            <p className="hint">{t('history.redactedBody')}</p>
          ) : viewing.format === 'svg' ? (
            // Drawn with the pictures it named then; one since purged says so under it (#339).
            <SvgView source={viewing.content} />
          ) : (
            <Markdown text={viewing.content} />
          )}
        </section>
      ) : null}

      {error ? <p className="error">{error}</p> : null}

      <ul className="notes history">
        {entries.map((entry, i) => (
          <li key={`${entry.entry}-${entry.revisionId ?? entry.commentSk ?? ''}-${entry.at}-${i}`}>
            <div className="row wrap hint">
              {isAdmin ? (
                <RedactPick
                  entry={entry}
                  currentRevisionId={currentRevisionId}
                  selected={selected}
                  full={full}
                  busy={busy}
                  onToggle={toggle}
                />
              ) : null}
              <span className="badge">
                {t(
                  entry.entry === 'revision'
                    ? 'history.revision'
                    : entry.entry === 'comment'
                      ? 'history.comment'
                      : 'history.event',
                )}
              </span>
              <time>{formatMoment(entry.at, locale)}</time>
              <Byline actorId={entry.createdByActorId} agent={entry.createdByAgent} />
              {entry.entry === 'revision' && entry.revisionId === currentRevisionId ? (
                <span className="badge">{t('history.current')}</span>
              ) : null}
            </div>
            {entry.redactedAt ? <Redacted at={entry.redactedAt} by={entry.redactedByActorId} /> : null}
            {entry.entry === 'revision' && entry.revisionId ? (
              <div className="row wrap">
                {entry.redactedAt ? (
                  <span className="hint">({entry.type})</span>
                ) : (
                  <span>
                    {entry.title} <span className="hint">({entry.type}, {entry.contentBytes ?? 0} bytes)</span>
                  </span>
                )}
                <button type="button" disabled={busy} onClick={() => void open(entry.revisionId!, entry.at)}>
                  {t('history.open')}
                </button>
                <label className="pick">
                  <input
                    type="radio"
                    name="from"
                    checked={from === entry.revisionId}
                    onChange={() => setFrom(entry.revisionId ?? null)}
                  />
                  {t('history.from')}
                </label>
                <label className="pick">
                  <input
                    type="radio"
                    name="to"
                    checked={to === entry.revisionId}
                    onChange={() => setTo(entry.revisionId ?? null)}
                  />
                  {t('history.to')}
                </label>
              </div>
            ) : null}
            {entry.entry === 'comment' ? (
              <>
                {/* A redacted comment is inactive too, but not merely hidden: no text is left to show again. */}
                {entry.status === 'inactive' && !entry.redactedAt ? (
                  <span className="badge">{t('history.hidden')}</span>
                ) : null}
                {entry.redactedAt ? null : <Markdown text={entry.body ?? ''} />}
                {entry.postedWithRevisionId ? (
                  <PostedWith
                    revisionId={entry.postedWithRevisionId}
                    revision={revisions.find((revision) => revision.revisionId === entry.postedWithRevisionId)}
                    busy={busy}
                    onOpen={(revisionId, at) => void open(revisionId, at)}
                    onChange={(revisionId) => void showAsked(revisionId)}
                  />
                ) : null}
              </>
            ) : null}
            {entry.entry === 'event' ? (
              <p>
                {entry.fromStatus} → {entry.toStatus}
              </p>
            ) : null}
          </li>
        ))}
      </ul>
      <ListFooter listing={history} />
    </Chrome>
  )
}

/**
 * A placeholder filled by a function, not a replacement string, so a `$` in
 * the value is never read as a pattern (see `confirmText`).
 */
const fill = (template: string, name: string, value: string | number): string =>
  template.replace(name, () => String(value))

/**
 * An administrator's choice of one row to redact, for a row that may be: a
 * past revision or a comment, not redacted already. Nothing for any other.
 */
const RedactPick = ({
  entry,
  currentRevisionId,
  selected,
  full,
  busy,
  onToggle,
}: {
  entry: Entry
  currentRevisionId: string | null
  selected: ReadonlySet<string>
  full: boolean
  busy: boolean
  onToggle: (key: string) => void
}) => {
  const t = useT()
  const key = redactionKey(entry)
  if (key === null || !canRedact(entry, currentRevisionId)) return null
  const chosen = selected.has(key)
  return (
    <label className="pick">
      <input type="checkbox" checked={chosen} disabled={busy || (full && !chosen)} onChange={() => onToggle(key)} />
      {t('history.redactSelect')}
    </label>
  )
}

/**
 * Who redacted a revision or a comment, and when (#231): all that is kept of
 * what it said. Shown apart from "hidden", which can be undone and keeps the text.
 */
const Redacted = ({ at, by }: { at: string; by?: string | null }) => {
  const t = useT()
  const locale = useLocale()
  return (
    <div className="row wrap hint">
      <span className="badge inactive">{t('history.redacted')}</span>
      <span>{t('history.redactedBy')}</span>
      <Byline actorId={by} />
      <time>{formatMoment(at, locale)}</time>
    </div>
  )
}

/**
 * The revision a comment was posted with (#131): open it, or see what it
 * changed. The change is read from the revision itself, which says what it was
 * written over, so it is offered whether or not the revision's row has been
 * listed yet — the history is newest first, and the comment can come a page
 * before it.
 */
const PostedWith = ({
  revisionId,
  revision,
  busy,
  onOpen,
  onChange,
}: {
  revisionId: string
  revision: Entry | undefined
  busy: boolean
  onOpen: (revisionId: string, at?: string | null) => void
  onChange: (revisionId: string) => void
}) => {
  const t = useT()
  return (
    <div className="row wrap hint">
      <span>{t('history.postedWith')}</span>
      <button type="button" disabled={busy} onClick={() => onOpen(revisionId, revision?.at)}>
        {t('history.openPosted')}
      </button>
      <button type="button" disabled={busy} onClick={() => onChange(revisionId)}>
        {t('history.showChange')}
      </button>
    </div>
  )
}

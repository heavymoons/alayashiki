'use client'

import Link from 'next/link'
import { useEffect, useRef, useState } from 'react'

import { Chrome } from '@/lib/chrome'
import { LegacyNotice } from '@/lib/legacy-notice'
import { client } from '@/lib/client'
import { canLoadMore, empty, isCurrent, settle, type Answer, type Shown } from '@/lib/listing'
import { Markdown } from '@/lib/markdown'
import { useT } from '@/lib/locale'
import { useViewer } from '@/lib/viewer'

type Row = {
  objectId: string
  kind: string
  title: string
  snippet?: string | null
  tags?: (string | null)[] | null
  updatedAt: string
  status?: string | null
}

/**
 * The two questions this screen can ask, and neither of them is about a body.
 *
 * Tags are an exact match against what an object carries; a title is matched
 * from its first character. They are different queries over different indexes —
 * `byTag` and `byKindTitle` — and the one thing they have in common is the one
 * thing a reader has to be told: no index here holds the text inside a note.
 */
type Mode = 'tags' | 'titles'

type Query = { mode: 'tags'; anchors: string[] } | { mode: 'titles'; prefix: string }

/**
 * Notes and tasks, on both searches.
 *
 * Said rather than left to a default, and said the same way twice: a screen
 * that found a note by its title and not the task beside it would be answering
 * a question nobody asked. Tasks have a screen of their own, which is where
 * their states and their dates are; this is for finding one at all.
 *
 * Files are left out of both. They are found in the tree they were put in, and
 * `/files` is that tree.
 */
const KINDS = ['note', 'task']

/** What was typed, as a query — or nothing, which is a reset rather than a search. */
const parse = (text: string, mode: Mode): Query | null => {
  if (mode === 'titles') {
    const prefix = text.trim()
    return prefix === '' ? null : { mode, prefix }
  }
  const anchors = text
    .split(/[\s,]+/)
    .map((tag) => tag.trim())
    .filter(Boolean)
  return anchors.length === 0 ? null : { mode, anchors }
}

export default function Search() {
  const viewer = useViewer()
  const t = useT()
  const [mode, setMode] = useState<Mode>('tags')
  const [typed, setTyped] = useState('')
  const [shown, setShown] = useState<Shown<Row>>(() => empty())
  /**
   * The query the results on screen answer, or null before anything was searched.
   *
   * A cursor continues the query it came from, so More sends this rather than
   * whatever is in the box now — the mode included, since switching it would
   * otherwise send a cursor from one index to a query over the other. Set only
   * when a reset is applied, so it names the list on screen and not the latest
   * search begun.
   */
  const [searched, setSearched] = useState<Query | null>(null)
  const [vocabulary, setVocabulary] = useState<{ namespace: string; tags: { tag: string; count: number }[] }[]>([])
  const [error, setError] = useState<string | null>(null)
  /** A search is in flight. Only the latest one clears it. */
  const [reloading, setReloading] = useState(false)
  const [fetchingMore, setFetchingMore] = useState(false)
  /** Moved on by every search; an answer carrying an older generation is dropped. */
  const generation = useRef(0)
  /** The cursor being fetched from, so a second click cannot ask for it again. */
  const paging = useRef<string | null>(null)
  /** What the latest search begun was asked with, for running it again after it failed. */
  const lastQuery = useRef<{ text: string; mode: Mode }>({ text: '', mode: 'tags' })

  /**
   * The object a result row was clicked on, read in full.
   *
   * A result that cannot be opened is a result that has to be carried to
   * another screen by hand — which is what the notes and tasks lists do for
   * their own rows, and what this screen could not do at all. It is read-only:
   * editing belongs where the history is shown beside it.
   */
  const [opened, setOpened] = useState<
    | {
        objectId: string
        kind: string
        title: string
        content: string
        tags: string[]
        redactedAt?: string | null
      }
    | null
  >(null)
  /** The row being opened, so an answer for a row nobody is waiting on is dropped. */
  const opening = useRef<string | null>(null)

  useEffect(() => {
    if (!viewer) return
    void (async () => {
        // The vocabulary in use, so a search starts from tags that exist rather
        // than from guesses about what someone might have typed.
        const { data } = await client.queries.orient({ limit: 5 })
        setVocabulary(
          (data?.vocabulary ?? []).map((group) => ({
            namespace: String(group?.namespace),
            tags: (group?.tags ?? []).map((tag) => ({
              tag: String(tag?.tag),
              count: Number(tag?.count ?? 0),
            })),
          })),
        )
    })()
  }, [viewer])

  const find = (query: Query, cursor?: string) =>
    query.mode === 'tags'
      ? client.queries.findContext({
          anchors: query.anchors,
          // No types at all, which is how find_context says "every one of them":
          // this screen is for finding things, not for deciding what to trust, and
          // naming the four durable types left out the work logs and every note
          // somebody filed without a type.
          kinds: KINDS,
          limit: 50,
          cursor,
        })
      : client.queries.searchTitles({ prefix: query.prefix, kinds: KINDS, limit: 50, cursor })

  const apply = (answer: Answer<Row>, startedUnder: number) => {
    const current = generation.current
    setShown((shown) => settle(shown, answer, startedUnder, current))
  }

  /**
   * A search from its first page, replacing the results and their cursor.
   *
   * The generation moves on before the query is sent: tapping one tag and then
   * another sends two searches, and the first answering last must not replace
   * the second. If it fails, the results on screen are kept but marked stale.
   */
  const run = async (text: string, searchMode: Mode) => {
    const started = (generation.current += 1)
    lastQuery.current = { text, mode: searchMode }
    setError(null)
    setReloading(true)
    try {
      const query = parse(text, searchMode)
      if (!query) {
        apply({ kind: 'reset', page: { items: [], cursor: null } }, started)
        setSearched(null)
        return
      }
      const { data, errors } = await find(query)
      if (errors?.length) {
        console.error('searching failed', query, errors)
        if (isCurrent(started, generation.current)) setError(errors[0]?.message ?? 'search failed')
        apply({ kind: 'reload-failed' }, started)
        return
      }
      // The same comparison `settle` makes, so the query shown is the query the
      // results answer.
      if (isCurrent(started, generation.current)) setSearched(query)
      apply(
        { kind: 'reset', page: { items: (data?.items ?? []) as Row[], cursor: data?.cursor } },
        started,
      )
    } catch (cause) {
      console.error('searching threw', cause)
      if (isCurrent(started, generation.current)) setError(cause instanceof Error ? cause.message : 'searching failed')
      apply({ kind: 'reload-failed' }, started)
    } finally {
      if (generation.current === started) setReloading(false)
    }
  }

  /** Runs the search again after it failed, from the button beside the notice. */
  const retry = () => {
    void run(lastQuery.current.text, lastQuery.current.mode)
  }

  /**
   * The next page of the same search, added beneath what is already shown.
   *
   * Not followed on its own when it comes back empty: one request already reads
   * as far as the server allows, and asking again is left to whoever is looking.
   */
  const loadMore = async () => {
    const cursor = shown.list.cursor
    // The same page twice adds the same rows twice, and a click landing before
    // the button re-renders as disabled is the ordinary way that happens.
    if (
      !cursor ||
      !searched ||
      !canLoadMore(shown, { busy: false, reloading }) ||
      paging.current === cursor
    ) {
      return
    }
    // The generation of the list this cursor was read from, not the counter.
    const started = shown.generation
    paging.current = cursor
    setFetchingMore(true)
    try {
      const { data, errors } = await find(searched, cursor)
      if (errors?.length) {
        console.error('loading more results failed', searched, errors)
        if (isCurrent(started, generation.current)) setError(errors[0]?.message ?? 'search failed')
        return
      }
      apply(
        { kind: 'append', page: { items: (data?.items ?? []) as Row[], cursor: data?.cursor } },
        started,
      )
    } catch (cause) {
      console.error('loading more results threw', cause)
      if (isCurrent(started, generation.current)) setError(cause instanceof Error ? cause.message : 'loading more results failed')
    } finally {
      paging.current = null
      setFetchingMore(false)
    }
  }

  /** Reads one result in full, from the row that was clicked. */
  const open = async (row: Row) => {
    setError(null)
    opening.current = row.objectId
    const { data, errors } = await client.queries.readObject({ objectId: row.objectId })
    // Another row clicked while this one was being read: that one is what the
    // reader is waiting for, and showing this one would replace it.
    if (opening.current !== row.objectId) return
    if (errors?.length || !data) {
      setError(errors?.[0]?.message ?? 'readObject failed')
      return
    }
    setOpened({
      objectId: data.objectId,
      kind: data.kind,
      title: data.title,
      content: data.content,
      tags: (data.tags ?? []).filter((tag): tag is string => Boolean(tag)),
      redactedAt: data.redactedAt,
    })
  }

  const rows = shown.list.items
  const more = shown.list.cursor !== null && !shown.stale

  if (!viewer) {
    return (
      <main className="shell">
        <p>
          Your account exists but has not been admitted to this workspace yet. An administrator
          approves it from the members screen; nothing here answers until then.
        </p>
        <Link href="/">Back</Link>
      </main>
    )
  }

  return (
    <Chrome title={t('nav.search')} wide>
      <LegacyNotice />
      <form
        onSubmit={(e) => {
          e.preventDefault()
          void run(typed, mode)
        }}
      >
        <fieldset>
          <legend>What to search</legend>
          {/* The mode is part of the query, not a filter over one answer, so
              changing it does not re-run anything by itself: the results on
              screen still answer the search that fetched them. */}
          <label className="choice">
            <input
              type="radio"
              name="mode"
              value="tags"
              checked={mode === 'tags'}
              onChange={() => setMode('tags')}
            />
            <span>Tags</span>
            <span className="hint">An exact tag, or several. Part of a tag matches nothing.</span>
          </label>
          <label className="choice">
            <input
              type="radio"
              name="mode"
              value="titles"
              checked={mode === 'titles'}
              onChange={() => setMode('titles')}
            />
            <span>Start of the title</span>
            <span className="hint">The first characters of a note or task title.</span>
          </label>
        </fieldset>
        <label>
          {mode === 'tags' ? 'Tags' : 'Title begins with'}
          <input
            value={typed}
            placeholder={mode === 'tags' ? 'project:alayashiki type:plan' : 'design'}
            onChange={(e) => setTyped(e.target.value)}
          />
        </label>
        <button type="submit" disabled={reloading}>
          {reloading ? 'Searching…' : 'Search'}
        </button>
      </form>

      {vocabulary.length > 0 ? (
        <section>
          <h2>Tags in use</h2>
          <ul className="tags">
            {vocabulary.flatMap((group) =>
              group.tags.slice(0, 8).map((tag) => (
                <li key={tag.tag}>
                  <button
                    type="button"
                    className="link"
                    onClick={() => {
                      // A tag is a tag search whatever the box is set to, and
                      // leaving the mode behind would send it as a title prefix.
                      const next = mode === 'tags' && typed ? `${typed} ${tag.tag}` : tag.tag
                      setMode('tags')
                      setTyped(next)
                      void run(next, 'tags')
                    }}
                  >
                    {tag.tag} ({tag.count})
                  </button>
                </li>
              )),
            )}
          </ul>
        </section>
      ) : null}

      {error ? <p className="error">{error}</p> : null}

      {opened ? (
        <section>
          <h2>{opened.title}</h2>
          <p className="hint">{opened.kind}</p>
          {opened.tags.length > 0 ? (
            <ul className="tags">
              {opened.tags.map((tag) => (
                <li key={tag}>{tag}</li>
              ))}
            </ul>
          ) : null}
          {opened.redactedAt ? (
            <p className="hint">
              This body was destroyed by a purge. The object and its history remain; the text does
              not.
            </p>
          ) : (
            <Markdown text={opened.content} />
          )}
          <button type="button" onClick={() => setOpened(null)}>
            Close
          </button>
        </section>
      ) : null}

      {/*
        Three different answers when nothing is listed. No cursor: the search
        reached the end and nothing matched. A cursor: it stopped reading before
        the end, and "no matches" would be a claim nobody checked.
      */}
      {searched && rows.length === 0 && shown.list.cursor === null ? (
        <p className="hint">No matches.</p>
      ) : null}
      {searched && rows.length === 0 && shown.list.cursor !== null ? (
        <p className="hint">Nothing has matched so far, but the search has not reached the end.</p>
      ) : null}

      <ul className="rows">
        {rows.map((row) => (
          <li key={row.objectId}>
            <button type="button" className="link" onClick={() => void open(row)}>
              {row.title}
              {row.status === 'superseded' ? ' (superseded)' : ''}
            </button>
            <span className="hint">
              {row.kind}
              {row.snippet ? ` — ${row.snippet}` : ''}
            </span>
          </li>
        ))}
      </ul>
      {more ? (
        <button
          type="button"
          disabled={!canLoadMore(shown, { busy: false, reloading }) || fetchingMore}
          onClick={() => void loadMore()}
        >
          {rows.length === 0 ? 'Keep searching' : 'More results'}
        </button>
      ) : null}
      {shown.stale ? (
        <p className="hint">
          These results are as they were before loading them again failed, and more of them cannot
          be shown until they load.{' '}
          <button type="button" disabled={reloading} onClick={retry}>
            Load again
          </button>
        </p>
      ) : null}

      <p className="hint">
        Two searches, and neither reads a body. A tag matches whole:{' '}
        <code>project:alayashiki</code> finds what carries that tag, and nothing matches part of
        one. A title matches from its start: <code>design</code> finds <em>Design notes</em> and
        does not find <em>The design notes</em>. So the middle of a title is not searchable, and
        the text inside a note or a task is not indexed at all — nothing here can find a word that
        appears only in a body, and an empty answer means nothing matched what was typed rather
        than nothing being here about it.
      </p>
    </Chrome>
  )
}

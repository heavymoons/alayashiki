'use client'

import Link from 'next/link'
import { useEffect, useRef, useState } from 'react'

import { Chrome } from '@/lib/chrome'
import { client } from '@/lib/client'
import { canLoadMore, empty, isCurrent, settle, type Answer, type Shown } from '@/lib/listing'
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

export default function Search() {
  const viewer = useViewer()
  const t = useT()
  const [anchors, setAnchors] = useState('')
  const [shown, setShown] = useState<Shown<Row>>(() => empty())
  /**
   * The tags the results on screen answer, or null before anything was searched.
   *
   * A cursor continues the query it came from, so More sends these rather than
   * whatever is in the box now. Set only when a reset is applied, so it names the
   * list on screen and not the latest search begun.
   */
  const [searched, setSearched] = useState<string[] | null>(null)
  const [vocabulary, setVocabulary] = useState<{ namespace: string; tags: { tag: string; count: number }[] }[]>([])
  const [error, setError] = useState<string | null>(null)
  /** A search is in flight. Only the latest one clears it. */
  const [reloading, setReloading] = useState(false)
  const [fetchingMore, setFetchingMore] = useState(false)
  /** Moved on by every search; an answer carrying an older generation is dropped. */
  const generation = useRef(0)
  /** The cursor being fetched from, so a second click cannot ask for it again. */
  const paging = useRef<string | null>(null)
  /** The query of the latest search begun, for loading it again after it failed. */
  const lastQuery = useRef('')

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

  const find = (list: string[], cursor?: string) =>
    client.queries.findContext({
      anchors: list,
      // No types at all, which is how find_context says "every one of them":
      // this screen is for finding things, not for deciding what to trust, and
      // naming the four durable types left out the work logs and every note
      // somebody filed without a type.
      // Said rather than left to the default, which is notes and tasks
      // together. Whether this screen should show tasks is a question about
      // the screen — it has a task screen beside it — and not something to
      // decide by changing what the default means.
      kinds: ['note'],
      limit: 50,
      cursor,
    })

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
  const run = async (query: string) => {
    const started = (generation.current += 1)
    lastQuery.current = query
    setError(null)
    setReloading(true)
    try {
      const list = query
        .split(/[\s,]+/)
        .map((tag) => tag.trim())
        .filter(Boolean)
      if (list.length === 0) {
        apply({ kind: 'reset', page: { items: [], cursor: null } }, started)
        setSearched(null)
        return
      }
      const { data, errors } = await find(list)
      if (errors?.length) {
        console.error('searching failed', list, errors)
        if (isCurrent(started, generation.current)) setError(errors[0]?.message ?? 'findContext failed')
        apply({ kind: 'reload-failed' }, started)
        return
      }
      // The same comparison `settle` makes, so the tags change exactly when the
      // results they answer do.
      if (isCurrent(started, generation.current)) setSearched(list)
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
    void run(lastQuery.current)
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
        if (isCurrent(started, generation.current)) setError(errors[0]?.message ?? 'findContext failed')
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
      <form
        onSubmit={(e) => {
          e.preventDefault()
          void run(anchors)
        }}
      >
        <label>
          Tags
          <input
            value={anchors}
            placeholder="project:alayashiki type:plan"
            onChange={(e) => setAnchors(e.target.value)}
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
                      const next = anchors ? `${anchors} ${tag.tag}` : tag.tag
                      setAnchors(next)
                      void run(next)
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
            <span>
              {row.title}
              {row.status === 'superseded' ? ' (superseded)' : ''}
            </span>
            <span className="hint">{row.snippet}</span>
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
        Search is by tag. Body text is not indexed, and a query that scanned every object would cost
        the same whether or not it found anything.
      </p>
    </Chrome>
  )
}

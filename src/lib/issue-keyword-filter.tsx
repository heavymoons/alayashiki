'use client'

import { useEffect, useId, useState } from 'react'

import { client } from './client'
import {
  addCounts,
  forgetKeyword,
  normalizeKeyword,
  readRecentKeywords,
  recentNotMain,
  rememberKeyword,
  topKeywords,
  writeRecentKeywords,
  type KeywordCount,
} from './issue-keywords'
import { useT } from './locale'
import { unwrap } from './use-listing'

/**
 * The most linked keywords among the open issues (#336), added up over every
 * batch `countOpenIssueKeywords` answers. Nothing until the last batch is in:
 * a count from part of the issues is not one to show as how many there are.
 */
const useMainKeywords = (enabled: boolean): { main: KeywordCount[] | null; failed: boolean } => {
  const [main, setMain] = useState<KeywordCount[] | null>(null)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    if (!enabled || main !== null) return
    let live = true
    void (async () => {
      try {
        const total = new Map<string, number>()
        let cursor: string | undefined
        do {
          const batch = unwrap(
            'countOpenIssueKeywords',
            await client.queries.countOpenIssueKeywords(cursor ? { cursor } : {}),
          )
          addCounts(
            total,
            batch.counts.filter((entry): entry is KeywordCount => entry !== null),
          )
          cursor = batch.cursor ?? undefined
        } while (cursor && live)
        if (live) {
          setMain(topKeywords(total))
          setFailed(false)
        }
      } catch (cause) {
        console.error('counting the open issues’ keywords failed', cause)
        if (live) setFailed(true)
      }
    })()
    return () => {
      live = false
    }
  }, [enabled, main])
  return { main, failed }
}

/**
 * The keyword filter over the open and the closed issues (#336): a keyword
 * typed, or chosen from the most linked and the ones filtered by lately, with
 * or without the keywords below it. What is applied lives in the address; the
 * screen hands it in and is told of a change.
 */
export const IssueKeywordFilter = ({
  open,
  keyword,
  descendants,
  onApply,
}: {
  /** Whether the open issues are shown: the most linked keywords are theirs. */
  open: boolean
  keyword: string
  descendants: boolean
  onApply: (next: { keyword: string; descendants: boolean }) => void
}) => {
  const t = useT()
  const inputId = useId()
  const [typed, setTyped] = useState(keyword)
  const [below, setBelow] = useState(descendants)
  // A filter arriving by the address — back, forward, a link — is what the controls show.
  useEffect(() => setTyped(keyword), [keyword])
  useEffect(() => setBelow(descendants), [descendants])
  const [recent, setRecent] = useState<string[]>([])
  useEffect(() => setRecent(readRecentKeywords()), [])
  const { main, failed } = useMainKeywords(open)

  const keep = (next: string[]) => {
    setRecent(next)
    writeRecentKeywords(next)
  }

  const apply = (next: string, nextBelow = below) => {
    const chosen = normalizeKeyword(next)
    if (chosen === '') return
    keep(rememberKeyword(recent, chosen))
    onApply({ keyword: chosen, descendants: nextBelow })
  }

  const chip = (value: string, count?: number) => (
    <button
      type="button"
      className="keyword-chip"
      aria-pressed={keyword !== '' && normalizeKeyword(keyword) === value}
      onClick={() => apply(value)}
    >
      {value}
      {count !== undefined ? <span className="hint"> {count}</span> : null}
    </button>
  )

  const forget = (value: string) => {
    const label = t('pages.keywordForget').replace('{keyword}', () => value)
    return (
      <button type="button" className="link" aria-label={label} title={label}
        onClick={() => keep(forgetKeyword(recent, value))}>
        ×
      </button>
    )
  }

  const others = recentNotMain(recent, open ? (main ?? []) : [])

  return (
    <section className="issue-keywords" aria-label={t('pages.keywordFilter')}>
      <form
        className="row wrap"
        onSubmit={(event) => {
          event.preventDefault()
          apply(typed)
        }}
      >
        <label htmlFor={inputId}>{t('pages.keywordFilter')}</label>
        <input
          id={inputId}
          type="search"
          className="grow"
          value={typed}
          placeholder={t('pages.keywordPlaceholder')}
          onChange={(event) => setTyped(event.target.value)}
        />
        <label className="row">
          <input
            type="checkbox"
            checked={below}
            onChange={(event) => {
              setBelow(event.target.checked)
              // Applied at once while a keyword is in force, as a filter change.
              if (keyword !== '') onApply({ keyword, descendants: event.target.checked })
            }}
          />
          {t('pages.keywordDescendants')}
        </label>
        <button type="submit" disabled={typed.trim() === ''}>
          {t('pages.keywordApply')}
        </button>
        <button
          type="button"
          aria-pressed={keyword === ''}
          onClick={() => {
            setTyped('')
            setBelow(false)
            onApply({ keyword: '', descendants: false })
          }}
        >
          {t('pages.keywordAll')}
        </button>
      </form>

      {open ? (
        <div className="row wrap">
          <span className="hint">{t('pages.keywordMain')}</span>
          {failed ? (
            <span className="hint">{t('pages.keywordMainFailed')}</span>
          ) : main === null ? (
            <span className="hint">{t('common.loading')}</span>
          ) : (
            main.map((entry) => (
              <span key={entry.keyword} className="keyword-recent">
                {chip(entry.keyword, entry.count)}
                {recent.includes(entry.keyword) ? forget(entry.keyword) : null}
              </span>
            ))
          )}
        </div>
      ) : null}

      {recent.length > 0 ? (
        <div className="row wrap">
          <span className="hint">{t('pages.keywordRecent')}</span>
          {others.map((value) => (
            <span key={value} className="keyword-recent">
              {chip(value)}
              {forget(value)}
            </span>
          ))}
          <button type="button" className="link" onClick={() => keep([])}>
            {t('pages.keywordForgetAll')}
          </button>
        </div>
      ) : null}
    </section>
  )
}

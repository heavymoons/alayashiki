'use client'

import { useMemo } from 'react'

import { diffLines, type LineDiff } from './diff'
import { useT } from './locale'

/**
 * Two bodies compared: the changed lines when the diff could be worked out, and
 * the two side by side when it was over budget (`diff.ts`).
 *
 * The history compares two versions with it, and the edit screen shows with it
 * what somebody else changed while a draft was open.
 */
export const DiffView = ({ before, after, diff }: { before: string; after: string; diff?: LineDiff }) => {
  const t = useT()
  const computed = useMemo(() => diff ?? diffLines(before, after), [diff, before, after])
  if (computed.kind === 'tooLarge') {
    return (
      <>
        <p className="hint">{t('history.tooLarge')}</p>
        <div className="side-by-side">
          <pre>{before}</pre>
          <pre>{after}</pre>
        </div>
      </>
    )
  }
  if (computed.lines.every((line) => line.op === 'same')) return <p className="hint">{t('history.same')}</p>
  return (
    <pre className="diff">
      {computed.lines.map((line, i) => (
        <span key={i} className={line.op}>
          {line.op === 'added' ? '+ ' : line.op === 'removed' ? '- ' : '  '}
          {line.text}
          {'\n'}
        </span>
      ))}
    </pre>
  )
}

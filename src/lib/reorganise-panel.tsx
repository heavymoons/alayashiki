'use client'

import { useId, useRef, useState } from 'react'

import { useLocale, useT } from './locale'
import { reorganisationRequest } from './reorganise'

/**
 * Where a person reading the wiki asks their own agent to reorganise it for a
 * purpose (#185): the purpose in, a request out, copied by hand. Closed until
 * opened, and it writes nothing anywhere — the agent it is pasted into does
 * the reading and proposing, and changes pages only once the person agrees.
 */
export const ReorganisePanel = ({ title }: { title: string }) => {
  const t = useT()
  const locale = useLocale()
  const [purpose, setPurpose] = useState('')
  const [said, setSaid] = useState<'copied' | 'failed' | null>(null)
  const request = useRef<HTMLTextAreaElement>(null)
  const purposeId = useId()
  const requestId = useId()
  const text = purpose.trim() === '' ? '' : reorganisationRequest({ locale, title, purpose })

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text)
      setSaid('copied')
    } catch (cause) {
      // A browser without clipboard access, or one that refused it: the text is
      // there to select by hand.
      console.error('copying the reorganisation request failed', cause)
      setSaid('failed')
      request.current?.select()
    }
  }

  return (
    <details className="reorganise">
      <summary>{t('reorganise.summary')}</summary>
      <p className="hint">{t('reorganise.hint')}</p>
      <label htmlFor={purposeId}>{t('reorganise.purpose')}</label>
      <textarea
        id={purposeId}
        rows={2}
        value={purpose}
        onChange={(event) => {
          setPurpose(event.target.value)
          setSaid(null)
        }}
      />
      <label htmlFor={requestId}>{t('reorganise.request')}</label>
      <textarea id={requestId} ref={request} rows={10} readOnly value={text} />
      <div className="row">
        <button type="button" disabled={text === ''} onClick={() => void copy()}>
          {t('reorganise.copy')}
        </button>
        {said ? <span className="hint">{t(said === 'copied' ? 'reorganise.copied' : 'reorganise.copyFailed')}</span> : null}
      </div>
    </details>
  )
}

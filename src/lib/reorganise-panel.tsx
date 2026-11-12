'use client'

import { useEffect, useId, useRef, useState } from 'react'

import { client } from './client'

import { useLocale, useT } from './locale'
import { reorganisationRequest } from './reorganise'
import type { RequestWorkspace } from './reorganise'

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
  const hintId = useId()
  const exampleId = useId()
  const [showRequest, setShowRequest] = useState(false)
  // Counts failed copies, so each failure — the second as much as the first —
  // opens the request and hands it over selected, ready to copy by hand.
  const [failures, setFailures] = useState(0)
  useEffect(() => {
    if (failures === 0) return
    // After the render that opened the request: a closed <details> holds a
    // textarea nothing can focus or select.
    const field = request.current
    if (!field) return
    field.focus()
    field.select()
  }, [failures])
  // Which wiki this is, read once the panel is opened: the ref the agent's
  // instructions also show, so the request names this one and no other.
  // `undefined` while not yet read; `null` when it could not be.
  const [workspace, setWorkspace] = useState<RequestWorkspace | undefined>(undefined)
  const asked = useRef(false)
  const readWorkspace = async () => {
    if (asked.current) return
    asked.current = true
    try {
      const { data, errors } = await client.queries.readWorkspaceIdentity({})
      const ref = (data as { workspaceRef?: string | null } | null)?.workspaceRef
      if (errors?.length || !ref) {
        console.error('reading the workspace for the reorganisation request failed', errors)
        setWorkspace(null)
        return
      }
      setWorkspace({ ref, label: (data as { label?: string | null }).label ?? null })
    } catch (cause) {
      console.error('reading the workspace for the reorganisation request threw', cause)
      setWorkspace(null)
    }
  }
  const text =
    purpose.trim() === '' || workspace === undefined
      ? ''
      : reorganisationRequest({ locale, title, purpose, workspace })

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text)
      setSaid('copied')
    } catch (cause) {
      // A browser without clipboard access, or one that refused it: the text is
      // there to select by hand.
      console.error('copying the reorganisation request failed', cause)
      setSaid('failed')
      setShowRequest(true)
      setFailures((count) => count + 1)
    }
  }

  return (
    <details
      className="reorganise"
      onToggle={(event) => {
        // React hands the inner <details>' toggle to this handler too; only this one's counts.
        if (event.target !== event.currentTarget) return
        if ((event.currentTarget as HTMLDetailsElement).open) void readWorkspace()
      }}
    >
      <summary>{t('reorganise.summary')}</summary>
      <p className="hint" id={hintId}>
        {t('reorganise.hint')}
      </p>
      <label htmlFor={purposeId}>{t('reorganise.purpose')}</label>
      <textarea
        id={purposeId}
        className="reorganise-purpose"
        rows={6}
        aria-describedby={`${hintId} ${exampleId}`}
        value={purpose}
        onChange={(event) => {
          setPurpose(event.target.value)
          setSaid(null)
        }}
      />
      {/* Shown, not a placeholder: it stays while the person writes, and is read out with the field. */}
      <p className="hint" id={exampleId}>
        {t('reorganise.example')}
      </p>
      <div className="row">
        <button type="button" disabled={text === ''} onClick={() => void copy()}>
          {t('reorganise.copy')}
        </button>
        {said ? <span className="hint">{t(said === 'copied' ? 'reorganise.copied' : 'reorganise.copyFailed')}</span> : null}
      </div>
      <details open={showRequest} onToggle={(event) => setShowRequest(event.currentTarget.open)}>
        <summary>{t('reorganise.view')}</summary>
        <label htmlFor={requestId} className="reorganise-request-label">{t('reorganise.request')}</label>
        <textarea id={requestId} ref={request} className="reorganise-request" rows={10} readOnly value={text} />
      </details>
    </details>
  )
}

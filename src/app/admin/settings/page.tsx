'use client'

import Link from 'next/link'
import { useEffect, useState } from 'react'

import { client } from '@/lib/client'
import { loadSession } from '@/lib/session'
import type { Session } from '@/lib/session'

type Identity = {
  workspaceRef: string
  label?: string | null
  purpose?: string | null
  projectScope: string[]
  describedBy?: string | null
  describedAt?: string | null
}

const PURPOSES = [
  {
    value: 'project',
    label: 'A project',
    hint: 'Read by the people working on it. The most specific audience there is.',
  },
  {
    value: 'organization',
    label: 'An organization',
    hint: 'Read by a group of people — a company, a department, a team.',
  },
  { value: 'personal', label: 'You alone', hint: 'Nobody else reads this workspace.' },
] as const

export default function Settings() {
  const [session, setSession] = useState<Session>({ kind: 'loading' })
  const [identity, setIdentity] = useState<Identity | null>(null)
  const [label, setLabel] = useState('')
  const [purpose, setPurpose] = useState<string>('personal')
  const [scope, setScope] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [saved, setSaved] = useState(false)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    loadSession().then(async (found) => {
      setSession(found)
      if (found.kind === 'signedIn') await load()
    })
  }, [])

  const load = async () => {
    const { data, errors } = await client.queries.readWorkspaceIdentity({})
    if (errors?.length) {
      setError(errors[0]?.message ?? 'readWorkspaceIdentity failed')
      return
    }
    if (!data) return
    const found = data as Identity
    setIdentity(found)
    setLabel(found.label ?? '')
    setPurpose(found.purpose ?? 'personal')
    setScope((found.projectScope ?? []).join('\n'))
  }

  const save = async (event: React.FormEvent) => {
    event.preventDefault()
    setBusy(true)
    setError(null)
    setSaved(false)
    // Blank lines are dropped here because a textarea always has them; a line
    // with something unusable in it is the server's to refuse, not this form's
    // to guess at.
    const projectScope = scope
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '')
    const { errors } = await client.mutations.describeWorkspace({ label, purpose, projectScope })
    setBusy(false)
    if (errors?.length) {
      setError(errors[0]?.message ?? 'describeWorkspace failed')
      return
    }
    setSaved(true)
    await load()
  }

  if (session.kind === 'loading') return <main className="page" />
  if (session.kind !== 'signedIn' || !session.viewer) {
    return (
      <main className="page">
        <p>
          <Link href="/">Sign in</Link> first.
        </p>
      </main>
    )
  }

  const viewer = session.viewer
  const isAdmin = viewer.role === 'admin'
  const undescribed = !identity?.describedAt

  return (
    <main className="page">
      <header className="bar">
        <h1>This workspace</h1>
        <Link href="/admin/members">Members</Link>
      </header>

      {undescribed ? (
        <p className="hint">
          Nobody has said what this workspace is for. Until they do, agents connecting to it are
          told to treat it as the only one they are on — which is wrong as soon as there are two.
        </p>
      ) : null}

      <section>
        <h2>What agents are told</h2>
        <dl className="rows">
          <div>
            <dt>Ref</dt>
            <dd className="hint">{identity?.workspaceRef ?? '—'}</dd>
          </div>
          <div>
            <dt>Described</dt>
            <dd className="hint">
              {identity?.describedAt
                ? `${new Date(identity.describedAt).toLocaleString()} by ${identity.describedBy ?? 'someone'}`
                : 'never'}
            </dd>
          </div>
        </dl>
        <p className="hint">
          The ref never changes and is what cursors and cross-workspace references are stamped with.
          The label is only for people, and may change.
        </p>
      </section>

      {isAdmin ? (
        <section>
          <h2>Describe it</h2>
          <form onSubmit={save} className="stack">
            <label>
              Label
              <input value={label} onChange={(e) => setLabel(e.target.value)} maxLength={64} required />
            </label>

            <fieldset>
              <legend>Who reads it</legend>
              {PURPOSES.map((option) => (
                <label key={option.value} className="choice">
                  <input
                    type="radio"
                    name="purpose"
                    value={option.value}
                    checked={purpose === option.value}
                    onChange={() => setPurpose(option.value)}
                  />
                  <span>{option.label}</span>
                  <span className="hint">{option.hint}</span>
                </label>
              ))}
            </fieldset>

            <label>
              Projects it covers, one per line
              <textarea rows={5} value={scope} onChange={(e) => setScope(e.target.value)} />
            </label>
            <p className="hint">
              Leave it empty to cover all work. Bare names — `acme-b`, not `project:acme-b`,
              though both are accepted.
            </p>

            <button type="submit" disabled={busy}>
              {busy ? 'Saving…' : 'Save'}
            </button>
          </form>
          {saved ? (
            <p className="hint">
              Saved. Agents already connected keep what they were told until they reconnect; a long
              session notices sooner if it calls orient.
            </p>
          ) : null}
        </section>
      ) : (
        <p className="hint">Only an administrator can change this.</p>
      )}

      {error ? <p role="alert">{error}</p> : null}
    </main>
  )
}

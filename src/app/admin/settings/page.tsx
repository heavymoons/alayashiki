'use client'

import Link from 'next/link'
import { useEffect, useState } from 'react'

import { scopeFromForm } from '@/../amplify/shared/decisions'
import { client } from '@/lib/client'
import { loadSession } from '@/lib/session'
import type { Session } from '@/lib/session'

type Identity = {
  workspaceRef: string
  relyingPartyId?: string | null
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
    hint: 'Kept for the people working on it. The most specific audience there is.',
  },
  {
    value: 'organization',
    label: 'An organization',
    hint: 'Kept for a group of people — a company, a department, a team.',
  },
  { value: 'personal', label: 'One person', hint: 'Kept for you rather than for a group.' },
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
    const projectScope = scopeFromForm(scope)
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
  // A passkey is bound to a relying party, and the relying party must be a
  // registrable suffix of the host the page is served from. When it is not,
  // registration simply fails, at sign-in, with nothing saying why — so say it
  // here, where it can still be fixed before anybody has a passkey to lose.
  const servedFrom = typeof window === 'undefined' ? '' : window.location.hostname
  const passkeyDomainWrong =
    Boolean(identity?.relyingPartyId) &&
    servedFrom !== '' &&
    servedFrom !== identity!.relyingPartyId &&
    !servedFrom.endsWith(`.${identity!.relyingPartyId}`)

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
        <dl className="rows">
          <div>
            <dt>Passkeys bind to</dt>
            <dd className="hint">{identity?.relyingPartyId ?? '—'}</dd>
          </div>
        </dl>
        {passkeyDomainWrong ? (
          <p role="alert">
            This site is served from <strong>{servedFrom}</strong>, but passkeys are bound to{' '}
            <strong>{identity?.relyingPartyId}</strong>. <strong>They will not work here.</strong>{' '}
            Set <code>ALAYASHIKI_WEBAUTHN_RP_ID</code> in the Amplify app&apos;s environment
            variables to <code>{servedFrom}</code> — or to a registrable parent of it, such as{' '}
            <code>{servedFrom.split('.').slice(-2).join('.')}</code>, only if <em>this</em>{' '}
            deployment will be served from more than one host under that name. Not because you run
            other alayashiki under it: sharing a relying party makes the browser offer each
            deployment&apos;s passkeys at the other, where they cannot work.{' '}
            <strong>
              This cannot be changed after the deployment exists: Cognito refuses the user pool
              update, and recreating the pool deletes every account.
            </strong>{' '}
            If anyone has already signed up here, see SETUP before doing anything.
          </p>
        ) : null}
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
              <legend>What it is kept for</legend>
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
            <p className="hint">
              <strong>None of this restricts access.</strong> Every active member of this workspace
              reads everything in it, whichever purpose you pick. What you are describing is what the
              workspace is <em>for</em>, so that an agent connected to several knows which one a
              thing belongs in. To keep somebody out, do not admit them —{' '}
              <Link href="/admin/members">Members</Link> is where that is decided.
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

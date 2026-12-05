'use client'

import Link from 'next/link'
import { useEffect, useState } from 'react'

import { MAX_WORKSPACE_DESCRIPTION_BYTES } from '@/../amplify/shared/constants'
import {
  descriptionBytes,
  memberCountPhrase,
  membersContradictPurpose,
  scopeFromForm,
} from '@/../amplify/shared/decisions'
import type { MemberCount } from '@/../amplify/shared/decisions'
import { Chrome } from '@/lib/chrome'
import { client } from '@/lib/client'
import { formatMoment } from '@/lib/dates'
import { useLocale } from '@/lib/locale'
import { useViewer } from '@/lib/viewer'
import { WebhooksPanel } from '@/lib/webhooks-panel'

type Identity = {
  workspaceRef: string
  relyingPartyId?: string | null
  label?: string | null
  purpose?: string | null
  projectScope: string[]
  describedBy?: string | null
  describedAt?: string | null
  /** Counted when this was read. Absent means the count could not be obtained. */
  members?: MemberCount | null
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
  const viewer = useViewer()
  const locale = useLocale()
  const [identity, setIdentity] = useState<Identity | null>(null)
  const [label, setLabel] = useState('')
  const [purpose, setPurpose] = useState<string>('personal')
  const [scope, setScope] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [saved, setSaved] = useState(false)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    void (async () => {
await load()
    })()
  }, [viewer])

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

  const isAdmin = viewer.role === 'admin'
  const undescribed = !identity?.describedAt
  /*
   * What this description costs the payload every agent session is handed.
   *
   * Shown while it is being typed rather than only refused on save, because the
   * fix is to shorten names and that is easier with a number in front of you.
   * The scope is read from the form rather than from what was saved: the point
   * is to say whether *this* would be accepted.
   */
  const size = descriptionBytes({ label, projectScope: scopeFromForm(scope) })
  const overSize = size > MAX_WORKSPACE_DESCRIPTION_BYTES
  // A row saved before the limit existed. Agents connecting to it are told the
  // scope is not being shown and to ask a person before placing anything by it.
  const savedOverSize = descriptionBytes({
    label: identity?.label ?? '',
    projectScope: identity?.projectScope ?? [],
  }) > MAX_WORKSPACE_DESCRIPTION_BYTES
  // A passkey is bound to a relying party, and the relying party must be a
  // registrable suffix of the host the page is served from. When it is not,
  // registration simply fails, at sign-in, with nothing saying why — so say it
  // here, where it can still be fixed before anybody has a passkey to lose.
  /*
   * A declaration the membership contradicts.
   *
   * Read against the purpose in the form rather than the saved one, for the
   * reason the size warning is: the useful moment is while somebody is choosing
   * it. Picking "One person" for a workspace three people are in says so at
   * once, and picking something else makes it go away — which is the fix.
   *
   * It warns and does not block. What is wrong may be the purpose or may be the
   * membership, this page can only change one of them, and refusing the save
   * would refuse the correction as often as the mistake.
   */
  const purposeContradicted = membersContradictPurpose(purpose, identity?.members)
  const members = memberCountPhrase(identity?.members)
  const servedFrom = typeof window === 'undefined' ? '' : window.location.hostname
  const passkeyDomainWrong =
    Boolean(identity?.relyingPartyId) &&
    servedFrom !== '' &&
    servedFrom !== identity!.relyingPartyId &&
    !servedFrom.endsWith(`.${identity!.relyingPartyId}`)

  return (
    <Chrome title="This workspace" wide>
      {undescribed ? (
        <p className="hint">
          Nobody has said what this workspace is for. Until they do, agents connecting to it are
          told to treat it as the only one they are on — which is wrong as soon as there are two.
        </p>
      ) : null}

      {savedOverSize ? (
        <p role="alert">
          The label and projects saved here come to more than{' '}
          {MAX_WORKSPACE_DESCRIPTION_BYTES} bytes, so <strong>agents are not being shown what
          this workspace covers at all</strong> — a shortened list would read as a complete one
          and send work about the projects it dropped somewhere else. Until this is shortened,
          they are told to ask a person before writing, copying or capturing anything here on the
          strength of its scope.
        </p>
      ) : null}

      {purposeContradicted ? (
        <p role="alert">
          This workspace is being kept for <strong>one person</strong>, but{' '}
          <strong>{members}</strong> are active members of it. Either the purpose is out of date,
          or somebody was admitted who was not meant to be — and every active member reads
          everything here, whichever it is. You can still save; nothing about this is enforced.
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
                ? `${formatMoment(identity.describedAt, locale)} by ${identity.describedBy ?? 'someone'}`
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
            <p className={overSize ? undefined : 'hint'} role={overSize ? 'alert' : undefined}>
              {overSize
                ? `The label and projects come to ${size} bytes of UTF-8, and at most ${MAX_WORKSPACE_DESCRIPTION_BYTES} fit in what every agent session is told. Shorten the names, or name fewer projects.`
                : `${size} of ${MAX_WORKSPACE_DESCRIPTION_BYTES} bytes. Every agent session is handed this list in full, so that it can tell whether a project belongs here.`}
            </p>
            <p className="hint">
              <strong>None of this restricts access.</strong> Every active member of this workspace
              reads everything in it, whichever purpose you pick. What you are describing is what the
              workspace is <em>for</em>, so that an agent connected to several knows which one a
              thing belongs in. To keep somebody out, do not admit them —{' '}
              <Link href="/admin/members">Members</Link> is where that is decided.
            </p>

            <button type="submit" disabled={busy || overSize}>
              {busy ? 'Saving…' : 'Save'}
            </button>
          </form>
          {saved ? (
            <p className="hint">
              Saved. Agents already connected keep what they were told until they reconnect; the
              next connection is told the new description.
            </p>
          ) : null}
        </section>
      ) : (
        <p className="hint">Only an administrator can change this.</p>
      )}

      {/* Signed outbound webhooks (#323): an administrator's alone, as the fields behind them are. */}
      {isAdmin ? <WebhooksPanel /> : null}

      {error ? <p role="alert">{error}</p> : null}
    </Chrome>
  )
}

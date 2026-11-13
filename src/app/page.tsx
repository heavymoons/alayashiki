'use client'

import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useEffect, useState } from 'react'
import {
  associateWebAuthnCredential,
  confirmResetPassword,
  confirmUserAttribute,
  deleteWebAuthnCredential,
  fetchUserAttributes,
  getCurrentUser,
  listWebAuthnCredentials,
  resetPassword,
  sendUserAttributeVerificationCode,
  signIn,
  signOut,
  signUp,
} from 'aws-amplify/auth'

import { Chrome } from '@/lib/chrome'
import { client, fetchViewer } from '@/lib/client'
import { useT } from '@/lib/locale'
import { pageHref } from '@/lib/pages'
import { continueTarget, safeNext } from '@/lib/return-to'
import type { Viewer } from '@/lib/client'

type Mode = 'signIn' | 'signUp'
type Passkey = { credentialId: string; friendlyCredentialName?: string; createdAt?: Date }
type Status =
  | { kind: 'loading' }
  | { kind: 'anonymous' }
  | { kind: 'awaitingApproval' }
  | { kind: 'signedIn'; viewer: Viewer | null }

export default function Home() {
  const t = useT()
  const router = useRouter()
  const [status, setStatus] = useState<Status>({ kind: 'loading' })
  const [mode, setMode] = useState<Mode>('signIn')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [passkeys, setPasskeys] = useState<Passkey[]>([])
  const [relyingParty, setRelyingParty] = useState<string | null>(null)
  const [emailVerified, setEmailVerified] = useState<boolean | null>(null)
  const [verificationCode, setVerificationCode] = useState('')
  const [notice, setNotice] = useState<string | null>(null)
  const [recovering, setRecovering] = useState(false)
  const [resetCode, setResetCode] = useState('')
  const [newPassword, setNewPassword] = useState('')

  const loadViewer = async () => {
    try {
      setStatus({ kind: 'signedIn', viewer: await fetchViewer() })
    } catch (cause) {
      setStatus({ kind: 'signedIn', viewer: null })
      setError(cause instanceof Error ? cause.message : String(cause))
    }
    await loadPasskeys()
    await loadAttributes()
    // Which domain a passkey would be bound to. Worth knowing *here*, because
    // this is where the mistake gets made: one registered against the wrong
    // relying party fails later, at sign-in, with nothing saying why.
    const { data } = await client.queries.readWorkspaceIdentity({})
    setRelyingParty((data as { relyingPartyId?: string } | null)?.relyingPartyId ?? null)
  }

  /**
   * Whether this address has been verified.
   *
   * Nothing is auto-verified — self-service confirmation would walk past the
   * admin's approval — so an approved member starts out unverified, and until
   * they verify, a forgotten password cannot be recovered. Saying so here is
   * the difference between a cost and a trap.
   */
  const loadAttributes = async () => {
    try {
      const attributes = await fetchUserAttributes()
      setEmailVerified(attributes.email_verified === 'true')
    } catch {
      setEmailVerified(null)
    }
  }

  const sendVerification = async () => {
    setError(null)
    setBusy(true)
    try {
      await sendUserAttributeVerificationCode({ userAttributeKey: 'email' })
      setNotice('A code is on its way to your address.')
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  const verifyEmail = async () => {
    setError(null)
    setBusy(true)
    try {
      await confirmUserAttribute({ userAttributeKey: 'email', confirmationCode: verificationCode })
      setVerificationCode('')
      setNotice('Verified. Password recovery works from now on.')
      await loadAttributes()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  const startRecovery = async () => {
    setError(null)
    setBusy(true)
    try {
      await resetPassword({ username: email })
      setRecovering(true)
      setNotice('If that address is verified, a code is on its way.')
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  const finishRecovery = async (event: React.FormEvent) => {
    event.preventDefault()
    setError(null)
    setBusy(true)
    try {
      await confirmResetPassword({
        username: email,
        confirmationCode: resetCode,
        newPassword,
      })
      setRecovering(false)
      setResetCode('')
      setNewPassword('')
      setNotice('Password changed. Sign in with it.')
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  const loadPasskeys = async () => {
    try {
      const { credentials } = await listWebAuthnCredentials()
      setPasskeys((credentials ?? []) as Passkey[])
    } catch (cause) {
      // Listing is a convenience; failing to list must not hide the workspace.
      console.error('listWebAuthnCredentials failed', cause)
    }
  }

  /**
   * Registering a passkey needs a signed-in session, so it lives here rather
   * than in the sign-up form: register with a password once, then add a passkey
   * and stop typing the password.
   */
  const addPasskey = async () => {
    setError(null)
    setBusy(true)
    try {
      await associateWebAuthnCredential()
      await loadPasskeys()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  const removePasskey = async (credentialId: string) => {
    setError(null)
    try {
      await deleteWebAuthnCredential({ credentialId })
      await loadPasskeys()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    }
  }

  /**
   * After signing in, by either way: where the gate said they were going, or
   * this screen.
   *
   * Who is signed in, and therefore which language, is resolved in the root
   * layout on the server. Crossing this boundary changes both answers, and
   * client state cannot reach a layout that has already rendered — without
   * the refresh the page holds the anonymous viewer and the language the
   * request's headers asked for until something forces a full load. Going on
   * to `next` is that full load, so it is `location.assign` and not a push.
   */
  const arrive = () => {
    const next = safeNext(new URLSearchParams(window.location.search).get('next'), window.location.origin)
    if (next) window.location.assign(next)
    else router.refresh()
  }

  /**
   * `USER_AUTH` lets the client name the factor it wants. The password is never
   * collected on this path — the browser proves possession of a key bound to
   * this origin, and a phished copy of it is worth nothing anywhere else.
   */
  const signInWithPasskey = async () => {
    setError(null)
    setBusy(true)
    try {
      await signIn({
        username: email,
        options: { authFlowType: 'USER_AUTH', preferredChallenge: 'WEB_AUTHN' },
      })
      await loadViewer()
      arrive()
    } catch (cause) {
      const name = cause instanceof Error ? cause.name : ''
      if (name === 'UserNotConfirmedException') {
        setStatus({ kind: 'awaitingApproval' })
        return
      }
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  // The session survives a reload but not a new tab, so the page always asks
  // Cognito rather than assuming either way.
  useEffect(() => {
    let cancelled = false
    getCurrentUser()
      .then(async () => {
        if (!cancelled) await loadViewer()
      })
      .catch(() => {
        if (!cancelled) setStatus({ kind: 'anonymous' })
      })
    return () => {
      cancelled = true
    }
  }, [])

  const submit = async (event: React.FormEvent) => {
    event.preventDefault()
    setError(null)
    setBusy(true)
    try {
      if (mode === 'signUp') {
        const { nextStep } = await signUp({
          username: email,
          password,
          options: { userAttributes: { email } },
        })
        // The first registration is auto-confirmed by the claim in pre sign-up.
        // Every later one stays UNCONFIRMED until an admin approves it — there
        // is no code to enter, because no verification mail is ever sent.
        if (nextStep.signUpStep !== 'DONE') {
          setStatus({ kind: 'awaitingApproval' })
          return
        }
      }
      await signIn({ username: email, password })
      setPassword('')
      await loadViewer()
      arrive()
    } catch (cause) {
      const name = cause instanceof Error ? cause.name : ''
      if (name === 'UserNotConfirmedException') {
        setStatus({ kind: 'awaitingApproval' })
        return
      }
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  const leave = async () => {
    await signOut()
    // The same boundary in the other direction: the root layout still holds the
    // member and the language they chose.
    router.refresh()
    setStatus({ kind: 'anonymous' })
    setEmail('')
    setPassword('')
    setPasskeys([])
    setEmailVerified(null)
    setNotice(null)
    setError(null)
  }

  if (status.kind === 'loading') {
    return (
      <main className="shell">
        <p>{t('common.loading')}</p>
      </main>
    )
  }

  if (status.kind === 'awaitingApproval') {
    return (
      <main className="shell">
        <h1>alayashiki</h1>
        <p>
          Your account is waiting for an administrator to approve it. Until then you cannot sign in,
          and no confirmation mail is sent — approval happens inside the workspace.
        </p>
        <button type="button" onClick={() => setStatus({ kind: 'anonymous' })}>
          Back
        </button>
      </main>
    )
  }

  if (status.kind === 'signedIn') {
    const servedFrom = typeof window === 'undefined' ? '' : window.location.hostname
    // A relying party must be the served host, or a registrable suffix of it.
    const passkeyDomainWrong =
      Boolean(relyingParty) &&
      servedFrom !== '' &&
      servedFrom !== relyingParty &&
      !servedFrom.endsWith(`.${relyingParty}`)

    // Where the gate was sending them. Not followed automatically: if the
    // server keeps refusing a session the browser accepts, that would loop (#200).
    const carryOn =
      typeof window === 'undefined'
        ? null
        : continueTarget(new URLSearchParams(window.location.search).get('next'), window.location.origin)

    return (
      <Chrome title={t('nav.accountScreen')}>
        {carryOn ? (
          <p>
            {t('account.continueTo')}{' '}
            {/* A plain anchor, not `Link`: a full load, like `arrive()`'s
                `location.assign`, so the layout resolves the viewer afresh. */}
            <a href={carryOn.href}>{carryOn.label}</a>
          </p>
        ) : null}
        {/* The workspace's own Home page, which every agent reads at the start
            of a session (#129). This screen is the account's, and stays so. */}
        {status.viewer ? (
          <p>
            <Link href={pageHref({ by: 'title', title: 'Home' })}>{t('pages.home')}</Link>{' '}
            <span className="hint">{t('pages.homeHint')}</span>
          </p>
        ) : null}
        {status.viewer ? (
          <dl className="viewer">
            <dt>member</dt>
            <dd>{status.viewer.email || status.viewer.memberId}</dd>
            <dt>role</dt>
            <dd>{status.viewer.role}</dd>
            <dt>status</dt>
            <dd>{status.viewer.status}</dd>
          </dl>
        ) : (
          <p>
            You are signed in, but this account holds no active membership in this workspace, so it
            reaches nothing.
          </p>
        )}

        {emailVerified === false ? (
          <section className="passkeys">
            <h2>Verify your address</h2>
            <p className="hint">
              Nothing here mails you a confirmation code when you register — that would let anyone
              past the approval this workspace runs on. The consequence is that until you verify,
              a forgotten password cannot be recovered.
            </p>
            <div className="row">
              <button type="button" onClick={sendVerification} disabled={busy}>
                Send a code
              </button>
              <input
                value={verificationCode}
                placeholder="code"
                onChange={(e) => setVerificationCode(e.target.value)}
              />
              <button type="button" onClick={verifyEmail} disabled={busy || !verificationCode}>
                Verify
              </button>
            </div>
          </section>
        ) : null}

        <section className="passkeys">
          <h2>Passkeys</h2>
          {passkeyDomainWrong ? (
            <p role="alert">
              This site is served from <strong>{servedFrom}</strong>, but a passkey made here would
              be bound to <strong>{relyingParty}</strong>, so it would not work. Adding one is
              disabled. Sign in with your password, and see{' '}
              <Link href="/admin/settings">this workspace</Link> for what an administrator has to
              change.
            </p>
          ) : null}
          {passkeys.length === 0 ? (
            <p className="hint">
              None yet. A passkey is bound to this site, so it cannot be replayed anywhere else.
            </p>
          ) : (
            <ul>
              {passkeys.map((key) => (
                <li key={key.credentialId}>
                  <span>{key.friendlyCredentialName || key.credentialId.slice(0, 12)}</span>
                  <button type="button" onClick={() => removePasskey(key.credentialId)}>
                    Remove
                  </button>
                </li>
              ))}
            </ul>
          )}
          {/* Gated on the same condition as the warning: a registration that is
              known to fail should not be offered. */}
          <button type="button" onClick={addPasskey} disabled={busy || passkeyDomainWrong}>
            {busy ? 'Working…' : 'Add a passkey'}
          </button>
        </section>
        {error ? <p className="error">{error}</p> : null}
        <button type="button" onClick={leave}>
          Sign out
        </button>
      </Chrome>
    )
  }

  return (
    <main className="shell">
      <h1>alayashiki</h1>
      <p className="lede">
        {mode === 'signUp'
          ? 'The first account to register becomes this workspace’s administrator. Later ones wait for approval.'
          : 'Every page is behind sign-in. There is no public surface.'}
      </p>

      <form onSubmit={submit}>
        <label>
          Email
          <input
            type="email"
            value={email}
            autoComplete="username"
            required
            onChange={(e) => setEmail(e.target.value)}
          />
        </label>
        <label>
          Password
          <input
            type="password"
            value={password}
            autoComplete={mode === 'signUp' ? 'new-password' : 'current-password'}
            required
            onChange={(e) => setPassword(e.target.value)}
          />
        </label>
        {mode === 'signUp' ? (
          <p className="hint">Six characters or more. Nothing else is required of it.</p>
        ) : null}
        <button type="submit" disabled={busy}>
          {busy ? 'Working…' : mode === 'signUp' ? 'Register' : 'Sign in'}
        </button>
      </form>

      {mode === 'signIn' ? (
        <button type="button" onClick={signInWithPasskey} disabled={busy || !email}>
          {t('auth.passkey')}
        </button>
      ) : null}

      {error ? <p className="error">{error}</p> : null}
      {notice ? <p className="hint">{notice}</p> : null}

      {mode === 'signIn' && !recovering ? (
        <button type="button" className="switch" onClick={startRecovery} disabled={busy || !email}>
          I have forgotten my password
        </button>
      ) : null}

      {recovering ? (
        <form onSubmit={finishRecovery}>
          <label>
            Code
            <input value={resetCode} required onChange={(e) => setResetCode(e.target.value)} />
          </label>
          <label>
            New password
            <input
              type="password"
              value={newPassword}
              required
              autoComplete="new-password"
              onChange={(e) => setNewPassword(e.target.value)}
            />
          </label>
          <button type="submit" disabled={busy}>
            Set it
          </button>
        </form>
      ) : null}

      <button
        type="button"
        className="switch"
        onClick={() => {
          setMode(mode === 'signUp' ? 'signIn' : 'signUp')
          setError(null)
        }}
      >
        {mode === 'signUp' ? 'I already have an account' : 'Register a new account'}
      </button>
    </main>
  )
}

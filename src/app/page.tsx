'use client'

import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useEffect, useState } from 'react'
import {
  associateWebAuthnCredential,
  confirmResetPassword,
  confirmSignUp,
  confirmUserAttribute,
  deleteWebAuthnCredential,
  fetchUserAttributes,
  getCurrentUser,
  listWebAuthnCredentials,
  resendSignUpCode,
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
import {
  afterClaim,
  afterConfirm,
  afterSignInFailure,
  afterSignUp,
  claimOutcome,
  noMembershipMessage,
  withAddress,
} from '@/lib/sign-up-flow'
import type { Viewer } from '@/lib/client'

type Mode = 'signIn' | 'signUp'
type Passkey = { credentialId: string; friendlyCredentialName?: string; createdAt?: Date }
type Status =
  | { kind: 'loading' }
  | { kind: 'anonymous' }
  /** Registered, and the code mailed to the address has not been entered yet. */
  | { kind: 'confirming' }
  /** `waiting`: someone else administers this workspace, and has to approve this person. */
  | { kind: 'signedIn'; viewer: Viewer | null; waiting: boolean }

const messageOf = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause))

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
  const [confirmationCode, setConfirmationCode] = useState('')

  /**
   * For a signed-in person with no `Member` row: the first verified person to
   * ask becomes the administrator, a person who already has a row gets it back,
   * and everyone else waits for an administrator (#114). A refusal — an
   * unverified address, say — is shown as it came.
   */
  const claim = async (): Promise<{ viewer: Viewer | null; waiting: boolean }> => {
    const { data, errors } = await client.mutations.claimWorkspace({})
    // AppSync reports failures in `errors` rather than throwing.
    if (errors?.length) {
      console.error('claimWorkspace failed', errors)
      setError(errors[0]?.message ?? 'claimWorkspace failed')
      return { viewer: null, waiting: false }
    }
    const outcome = claimOutcome(data)
    switch (afterClaim(outcome)) {
      case 'reloadViewer':
        if (outcome === 'admin') setNotice(t('auth.becameAdmin'))
        // The root layout resolved this person as no member; it has to again.
        router.refresh()
        return { viewer: await fetchViewer(), waiting: false }
      case 'waiting':
        return { viewer: null, waiting: true }
      default:
        console.error('claimWorkspace answered with no known outcome', data)
        return { viewer: null, waiting: false }
    }
  }

  const loadViewer = async (): Promise<Viewer | null> => {
    let viewer: Viewer | null = null
    let waiting = false
    try {
      viewer = await fetchViewer()
      if (viewer === null) {
        const claimed = await claim()
        viewer = claimed.viewer
        waiting = claimed.waiting
      }
    } catch (cause) {
      setError(messageOf(cause))
    }
    setStatus({ kind: 'signedIn', viewer, waiting })
    await loadPasskeys()
    await loadAttributes()
    // Which domain a passkey would be bound to. Worth knowing *here*, because
    // this is where the mistake gets made: one registered against the wrong
    // relying party fails later, at sign-in, with nothing saying why.
    const { data } = await client.queries.readWorkspaceIdentity({})
    setRelyingParty((data as { relyingPartyId?: string } | null)?.relyingPartyId ?? null)
    return viewer
  }

  /**
   * Whether this address has been verified.
   *
   * Confirming the code mailed at registration verifies it. An account
   * confirmed before codes were mailed may not be verified: until it is, an
   * administrator cannot approve it and a forgotten password cannot be
   * recovered. Saying so here is the difference between a cost and a trap.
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
      setNotice(t('account.verifySent'))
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
      setNotice(t('account.verified'))
      // Someone with no membership yet claims again: verified, they may now be
      // the first administrator, and otherwise the message they read changes.
      if (status.kind === 'signedIn' && !status.viewer) await loadViewer()
      else await loadAttributes()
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
   *
   * Someone with no membership stays here, where they read why — waiting for
   * approval, or an address to verify — rather than on a page that only says
   * nothing answers.
   */
  const arrive = (viewer: Viewer | null) => {
    const next = viewer
      ? safeNext(new URLSearchParams(window.location.search).get('next'), window.location.origin)
      : null
    if (next) window.location.assign(next)
    else router.refresh()
  }

  /** To the code step for the address in the form, from a sign-up or a refused sign-in. */
  const toConfirm = () => {
    setConfirmationCode('')
    setStatus({ kind: 'confirming' })
  }

  /**
   * The code mailed at registration. Once it is accepted the account can sign
   * in, so it does, with the password still held from the form; without one,
   * back to the sign-in form.
   */
  const confirmAddress = async (event: React.FormEvent) => {
    event.preventDefault()
    setError(null)
    setNotice(null)
    setBusy(true)
    try {
      try {
        await confirmSignUp({ username: email, confirmationCode })
      } catch (cause) {
        setError(messageOf(cause))
        return
      }
      setConfirmationCode('')
      if (afterConfirm(password) === 'backToSignIn') {
        setMode('signIn')
        setStatus({ kind: 'anonymous' })
        setNotice(t('auth.confirmed'))
        return
      }
      try {
        await signIn({ username: email, password })
      } catch (cause) {
        // Confirmed already, so the code step has nothing more to offer.
        setMode('signIn')
        setStatus({ kind: 'anonymous' })
        setError(messageOf(cause))
        return
      }
      setPassword('')
      arrive(await loadViewer())
    } finally {
      setBusy(false)
    }
  }

  const resendCode = async () => {
    setError(null)
    setBusy(true)
    try {
      await resendSignUpCode({ username: email })
      setNotice(withAddress(t('auth.resent'), email))
    } catch (cause) {
      setError(messageOf(cause))
    } finally {
      setBusy(false)
    }
  }

  /**
   * `USER_AUTH` lets the client name the factor it wants. The password is never
   * collected on this path — the browser proves possession of a key bound to
   * this origin, and a phished copy of it is worth nothing anywhere else.
   */
  const signInWithPasskey = async () => {
    setError(null)
    setNotice(null)
    setBusy(true)
    try {
      await signIn({
        username: email,
        options: { authFlowType: 'USER_AUTH', preferredChallenge: 'WEB_AUTHN' },
      })
      arrive(await loadViewer())
    } catch (cause) {
      if (afterSignInFailure(cause) === 'confirm') {
        toConfirm()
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
    setNotice(null)
    setBusy(true)
    try {
      if (mode === 'signUp') {
        const { nextStep } = await signUp({
          username: email,
          password,
          options: { userAttributes: { email } },
        })
        // Cognito mails a code; the account cannot sign in until it is entered.
        if (afterSignUp(nextStep.signUpStep) === 'confirm') {
          toConfirm()
          return
        }
      }
      await signIn({ username: email, password })
      setPassword('')
      arrive(await loadViewer())
    } catch (cause) {
      // Including an account registered before codes were mailed: it asks for one there.
      if (afterSignInFailure(cause) === 'confirm') {
        toConfirm()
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

  if (status.kind === 'confirming') {
    return (
      <main className="shell">
        <h1>alayashiki</h1>
        <h2>{t('auth.confirmTitle')}</h2>
        <p className="lede">{withAddress(t('auth.confirmLead'), email)}</p>
        <form onSubmit={confirmAddress}>
          <label>
            {t('auth.code')}
            <input
              value={confirmationCode}
              required
              autoComplete="one-time-code"
              inputMode="numeric"
              onChange={(e) => setConfirmationCode(e.target.value)}
            />
          </label>
          <button type="submit" disabled={busy || !confirmationCode}>
            {busy ? 'Working…' : t('auth.confirm')}
          </button>
        </form>
        <p className="hint">{t('auth.confirmResendHint')}</p>
        <button type="button" className="switch" onClick={resendCode} disabled={busy}>
          {t('auth.resend')}
        </button>
        {error ? <p className="error">{error}</p> : null}
        {notice ? <p className="hint">{notice}</p> : null}
        <button
          type="button"
          className="switch"
          onClick={() => {
            setStatus({ kind: 'anonymous' })
            setError(null)
            setNotice(null)
          }}
        >
          {t('common.back')}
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
          <p>{t(noMembershipMessage(emailVerified, status.waiting))}</p>
        )}

        {emailVerified === false ? (
          <section className="passkeys">
            <h2>{t('account.verifyTitle')}</h2>
            <p className="hint">{t('account.verifyHint')}</p>
            <div className="row">
              <button type="button" onClick={sendVerification} disabled={busy}>
                {t('account.verifySend')}
              </button>
              <input
                value={verificationCode}
                placeholder={t('account.verifyCode')}
                autoComplete="one-time-code"
                onChange={(e) => setVerificationCode(e.target.value)}
              />
              <button type="button" onClick={verifyEmail} disabled={busy || !verificationCode}>
                {t('account.verify')}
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
        {notice ? <p className="hint">{notice}</p> : null}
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
          ? t('auth.registerLede')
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

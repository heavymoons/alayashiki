'use client'

import Link from 'next/link'
import { useEffect, useState } from 'react'
import {
  associateWebAuthnCredential,
  deleteWebAuthnCredential,
  getCurrentUser,
  listWebAuthnCredentials,
  signIn,
  signOut,
  signUp,
} from 'aws-amplify/auth'

import { fetchViewer } from '@/lib/client'
import type { Viewer } from '@/lib/client'

type Mode = 'signIn' | 'signUp'
type Passkey = { credentialId: string; friendlyCredentialName?: string; createdAt?: Date }
type Status =
  | { kind: 'loading' }
  | { kind: 'anonymous' }
  | { kind: 'awaitingApproval' }
  | { kind: 'signedIn'; viewer: Viewer | null }

export default function Home() {
  const [status, setStatus] = useState<Status>({ kind: 'loading' })
  const [mode, setMode] = useState<Mode>('signIn')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [passkeys, setPasskeys] = useState<Passkey[]>([])

  const loadViewer = async () => {
    try {
      setStatus({ kind: 'signedIn', viewer: await fetchViewer() })
    } catch (cause) {
      setStatus({ kind: 'signedIn', viewer: null })
      setError(cause instanceof Error ? cause.message : String(cause))
    }
    await loadPasskeys()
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
    setStatus({ kind: 'anonymous' })
    setEmail('')
    setPassword('')
    setPasskeys([])
    setError(null)
  }

  if (status.kind === 'loading') {
    return (
      <main className="shell">
        <p>Loading…</p>
      </main>
    )
  }

  if (status.kind === 'awaitingApproval') {
    return (
      <main className="shell">
        <h1>Alayashiki</h1>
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
    return (
      <main className="shell">
        <h1>Alayashiki</h1>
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
        <nav className="row">
          <Link href="/notes">Notes</Link>
          <Link href="/tasks">Tasks</Link>
          <Link href="/files">Files</Link>
          <Link href="/account/keys">API keys</Link>
          {status.viewer?.role === 'admin' ? <Link href="/admin/members">Members</Link> : null}
        </nav>

        <section className="passkeys">
          <h2>Passkeys</h2>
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
          <button type="button" onClick={addPasskey} disabled={busy}>
            {busy ? 'Working…' : 'Add a passkey'}
          </button>
        </section>
        {error ? <p className="error">{error}</p> : null}
        <button type="button" onClick={leave}>
          Sign out
        </button>
      </main>
    )
  }

  return (
    <main className="shell">
      <h1>Alayashiki</h1>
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
          Sign in with a passkey
        </button>
      ) : null}

      {error ? <p className="error">{error}</p> : null}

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

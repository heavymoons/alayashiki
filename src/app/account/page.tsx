'use client'

import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useState } from 'react'

import {
  displayNameIssue,
  SUPPORTED_LOCALES,
  type DisplayNameIssue,
  type Locale,
} from '@/../amplify/shared/decisions'
import { Chrome } from '@/lib/chrome'
import { client } from '@/lib/client'
import type { MessageKey } from '@/lib/i18n'
import { useLocale, useT } from '@/lib/locale'
import { useMemberNames } from '@/lib/member-names'
import { useViewer } from '@/lib/viewer'

/** Named in their own language, so the one you want is legible before you pick it. */
const NAMES: Record<Locale, string> = { en: 'English', ja: '日本語' }

/** The rule a display name broke, in the reader's language — the same check the server refuses with. */
const displayNameMessage = (issue: DisplayNameIssue, t: (key: MessageKey) => string): string => {
  switch (issue.kind) {
    case 'lineBreak':
      return t('account.displayNameLineBreak')
    case 'tooLong':
      return t('account.displayNameTooLong')
        .replace('{max}', String(issue.max))
        .replace('{length}', String(issue.length))
    case 'tooManyBytes':
      return t('account.displayNameTooManyBytes')
        .replace('{max}', String(issue.max))
        .replace('{bytes}', String(issue.bytes))
  }
}

export default function Account() {
  const viewer = useViewer()
  const t = useT()
  const locale = useLocale()
  const router = useRouter()
  const { setName } = useMemberNames()
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [displayName, setDisplayName] = useState(viewer?.displayName ?? '')
  const [nameError, setNameError] = useState<string | null>(null)
  const [nameNotice, setNameNotice] = useState<string | null>(null)
  const [savingName, setSavingName] = useState(false)

  const saveName = async () => {
    if (!viewer) return
    setNameError(null)
    setNameNotice(null)
    const issue = displayNameIssue(displayName)
    if (issue) {
      setNameError(displayNameMessage(issue, t))
      return
    }
    setSavingName(true)
    try {
      const { data, errors } = await client.mutations.setMyDisplayName({ displayName })
      // AppSync reports failures in `errors` rather than throwing.
      if (errors?.length) {
        console.error('setMyDisplayName failed', errors)
        setNameError(errors[0]?.message ?? 'setMyDisplayName failed')
        return
      }
      const stored = data ?? null
      setDisplayName(stored ?? '')
      setName(viewer.memberId, stored)
      setNameNotice(t(stored ? 'account.displayNameSaved' : 'account.displayNameRemoved'))
      // The viewer is resolved in the root layout, on the server; refreshing
      // hands every page the stored name, as saving a language does.
      router.refresh()
    } catch (cause) {
      console.error('setMyDisplayName failed', cause)
      setNameError(cause instanceof Error ? cause.message : 'setMyDisplayName failed')
    } finally {
      setSavingName(false)
    }
  }

  const choose = async (next: Locale) => {
    // Against what is saved, not what is shown (#286): a Japanese browser with
    // nothing saved already shows Japanese, and pressing 日本語 must save it.
    if (next === viewer?.locale) return
    setError(null)
    setBusy(true)
    try {
      const { errors } = await client.mutations.setMyLocale({ locale: next })
      if (errors?.length) {
        setError(errors[0]?.message ?? 'setMyLocale failed')
        return
      }
      /*
       * The language is resolved in the root layout, on the server, so the way
       * to change what is on screen is to ask for the page again. Refreshing
       * re-runs the server components — `<html lang>` and the provider included
       * — while keeping what has been typed elsewhere.
       */
      router.refresh()
    } finally {
      setBusy(false)
    }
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

  return (
    <Chrome title={t('nav.account')}>
      {error ? <p className="alert">{error}</p> : null}

      <section>
        <h2>{t('account.language')}</h2>
        <p className="hint">{t('account.languageHint')}</p>
        {!viewer.locale ? (
          <p className="hint">{t('account.languageUnsaved').replace('{language}', NAMES[locale])}</p>
        ) : null}
        <div className="row">
          {SUPPORTED_LOCALES.map((candidate) => (
            <button
              key={candidate}
              type="button"
              disabled={busy}
              aria-pressed={candidate === viewer.locale}
              onClick={() => void choose(candidate)}
            >
              {NAMES[candidate]}
            </button>
          ))}
        </div>
      </section>

      <section>
        <h2>{t('account.displayName')}</h2>
        <p className="hint">{t('account.displayNameHint')}</p>
        <form
          className="row"
          onSubmit={(event) => {
            event.preventDefault()
            void saveName()
          }}
        >
          <input
            aria-label={t('account.displayName')}
            value={displayName}
            disabled={savingName}
            onChange={(event) => {
              setDisplayName(event.target.value)
              setNameNotice(null)
            }}
          />
          <button type="submit" disabled={savingName}>
            {t('common.save')}
          </button>
        </form>
        {nameError ? <p className="alert">{nameError}</p> : null}
        {nameNotice ? <p className="hint">{nameNotice}</p> : null}
      </section>

      <p className="hint">
        Signed in as {viewer.email || viewer.memberId}. Your <Link href="/account/keys">API keys</Link>{' '}
        are on their own screen.
      </p>
    </Chrome>
  )
}

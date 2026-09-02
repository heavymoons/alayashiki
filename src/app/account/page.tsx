'use client'

import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useState } from 'react'

import { SUPPORTED_LOCALES, type Locale } from '@/../amplify/shared/decisions'
import { Chrome } from '@/lib/chrome'
import { client } from '@/lib/client'
import { useLocale, useT } from '@/lib/locale'
import { useViewer } from '@/lib/viewer'

/** Named in their own language, so the one you want is legible before you pick it. */
const NAMES: Record<Locale, string> = { en: 'English', ja: '日本語' }

export default function Account() {
  const viewer = useViewer()
  const t = useT()
  const locale = useLocale()
  const router = useRouter()
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const choose = async (next: Locale) => {
    if (next === locale) return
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
        <div className="row">
          {SUPPORTED_LOCALES.map((candidate) => (
            <button
              key={candidate}
              type="button"
              disabled={busy}
              aria-pressed={candidate === locale}
              onClick={() => void choose(candidate)}
            >
              {NAMES[candidate]}
            </button>
          ))}
        </div>
      </section>

      <p className="hint">
        Signed in as {viewer.email || viewer.memberId}. Your <Link href="/account/keys">API keys</Link>{' '}
        are on their own screen.
      </p>
    </Chrome>
  )
}

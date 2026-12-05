'use client'

import { useEffect, useState } from 'react'

import { client } from '@/lib/client'
import { formatMoment } from '@/lib/dates'
import { useLocale, useT } from '@/lib/locale'

type Destination = {
  destinationId: string
  url: string
  description?: string | null
  enabled: boolean
  createdAt: string
}

/**
 * Webhook destinations, on the settings screen, for an administrator (#323).
 *
 * The signing secret arrives once, in the answer that registers a
 * destination, and is held here only until the page is left; the listing
 * never carries it.
 */
export function WebhooksPanel() {
  const t = useT()
  const locale = useLocale()
  const [destinations, setDestinations] = useState<Destination[]>([])
  const [url, setUrl] = useState('')
  const [description, setDescription] = useState('')
  /** Held only until the page is left. The server cannot show it again. */
  const [issued, setIssued] = useState<{ destinationId: string; signingSecret: string } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const load = async () => {
    const { data, errors } = await client.queries.listWebhookDestinations()
    if (errors?.length) {
      setError(errors[0]?.message ?? 'listWebhookDestinations failed')
      return
    }
    setDestinations((data?.items ?? []) as Destination[])
  }

  useEffect(() => {
    void load()
  }, [])

  const register = async (event: React.FormEvent) => {
    event.preventDefault()
    setError(null)
    setBusy(true)
    try {
      const { data, errors } = await client.mutations.createWebhookDestination({
        url,
        ...(description.trim() ? { description } : {}),
      })
      if (errors?.length || !data) {
        setError(errors?.[0]?.message ?? 'createWebhookDestination failed')
        return
      }
      setIssued({ destinationId: data.destinationId, signingSecret: data.signingSecret })
      setUrl('')
      setDescription('')
      await load()
    } finally {
      setBusy(false)
    }
  }

  const toggle = async (destination: Destination) => {
    setError(null)
    const { errors } = await client.mutations.setWebhookDestinationEnabled({
      destinationId: destination.destinationId,
      enabled: !destination.enabled,
    })
    if (errors?.length) {
      setError(errors[0]?.message ?? 'setWebhookDestinationEnabled failed')
      return
    }
    await load()
  }

  const remove = async (destination: Destination) => {
    if (!window.confirm(t('webhooks.removeConfirm'))) return
    setError(null)
    const { errors } = await client.mutations.removeWebhookDestination({ destinationId: destination.destinationId })
    if (errors?.length) {
      setError(errors[0]?.message ?? 'removeWebhookDestination failed')
      return
    }
    if (issued?.destinationId === destination.destinationId) setIssued(null)
    await load()
  }

  return (
    <section>
      <h2>{t('webhooks.title')}</h2>
      <p className="hint">{t('webhooks.lede')}</p>
      <p className="hint">
        {t('webhooks.docs')}{' '}
        <a href="https://github.com/heavymoons/alayashiki/blob/main/docs/webhooks.md">docs/webhooks.md</a>
      </p>

      <form onSubmit={register} className="stack">
        <label>
          {t('webhooks.url')}
          <input
            type="url"
            value={url}
            required
            placeholder="https://hooks.example.com/alayashiki"
            onChange={(e) => setUrl(e.target.value)}
          />
        </label>
        <label>
          {t('webhooks.description')}
          <input value={description} maxLength={100} onChange={(e) => setDescription(e.target.value)} />
        </label>
        <p className="hint">{t('webhooks.urlHint')}</p>
        <button type="submit" disabled={busy}>
          {busy ? t('webhooks.registering') : t('webhooks.register')}
        </button>
      </form>

      {issued ? (
        <section className="issued">
          <h2>{t('webhooks.secretTitle')}</h2>
          <p className="hint">{t('webhooks.secretHint')}</p>
          <code>{issued.signingSecret}</code>
        </section>
      ) : null}

      {error ? <p className="error">{error}</p> : null}

      <ul className="notes">
        {destinations.length === 0 ? <p className="hint">{t('webhooks.none')}</p> : null}
        {destinations.map((destination) => (
          <li key={destination.destinationId}>
            <strong>{destination.description || destination.url}</strong>
            <p className="hint">
              {destination.description ? `${destination.url} · ` : ''}
              {destination.enabled ? t('webhooks.enabled') : t('webhooks.disabled')}
              {' · '}
              {t('webhooks.registered')} {formatMoment(destination.createdAt, locale)}
            </p>
            <button type="button" onClick={() => toggle(destination)}>
              {destination.enabled ? t('webhooks.disable') : t('webhooks.enable')}
            </button>{' '}
            <button type="button" onClick={() => remove(destination)}>
              {t('webhooks.remove')}
            </button>
          </li>
        ))}
      </ul>
    </section>
  )
}

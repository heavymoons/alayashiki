'use client'

import { useRouter, useSearchParams } from 'next/navigation'
import { Suspense, useEffect, useMemo, useRef, useState } from 'react'

import { Chrome } from '@/lib/chrome'
import { client } from '@/lib/client'
import {
  checkDraft,
  createArguments,
  draftKey,
  dropDraft,
  moveDraft,
  loadDraft,
  sessionDrafts,
  storeDraft,
  type Fields,
  type PageType,
  type StoredDraft,
} from '@/lib/edit'
import {
  attachAfterCreate,
  handOver,
  lostPlaceholders,
  withoutLocalLinks,
  queueState,
  type FileFailure,
  type FileQueue,
} from '@/lib/editor-files'
import { GuardedLink, useLeaveGuard } from '@/lib/leave-guard'
import { useLocale, useT } from '@/lib/locale'
import { FileNotes, PageEditor } from '@/lib/page-editor'
import { uploadQueuedFile } from '@/lib/page-files'
import { editHref, pageHref, refusalOf } from '@/lib/pages'
import { templateSkeleton, templateTitles } from '@/lib/template'
import { useViewer } from '@/lib/viewer'

/*
 * The page each type starts from (#129 §1b-2 5) is a seeded page, written by
 * the workspace like any other: when it is missing or empty, the new page is
 * too. Its titles, in the order they are tried, are `templateTitles` (#174).
 * What a new page takes from one is the format in its box (`templateSkeleton`).
 */


export default function NewPageScreen() {
  return (
    <Suspense fallback={null}>
      <NewPageBody />
    </Suspense>
  )
}

/** A document or an issue, made: `/page/new?type=issue&title=…`. */
const NewPageBody = () => {
  const viewer = useViewer()
  const t = useT()
  const locale = useLocale()
  const router = useRouter()
  const params = useSearchParams()
  const asked: PageType = params.get('type') === 'issue' ? 'issue' : 'document'
  const askedTitle = params.get('title') ?? ''
  const key = useMemo(() => draftKey({ type: asked, title: askedTitle }), [asked, askedTitle])

  /** What the page starts as: the template's body, and what the URL filled in. Null while it is read. */
  const [base, setBase] = useState<Fields | null>(null)
  const [draft, setDraft] = useState<Fields | null>(null)
  const [summary, setSummary] = useState('')
  const [offer, setOffer] = useState<StoredDraft | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  /** The page that already has the title, when creating was refused for it. */
  const [taken, setTaken] = useState<{ title: string; pageId: string | null } | null>(null)
  /** The last attempt to keep the draft failed: back and forward would lose it. */
  const [unkept, setUnkept] = useState(false)
  /** The template could not be read, so the page starts empty instead of from it. */
  const [templateUnread, setTemplateUnread] = useState(false)
  const opened = useRef(0)
  /**
   * Files dropped into the body (#268), held until Create: the page they are
   * uploaded to does not exist before then, and leaving creates nothing.
   */
  const [queue, setQueue] = useState<FileQueue<File>>(new Map())
  /** Created, with files whose upload was not confirmed: said before leaving for the page (#269 review). */
  const [created, setCreated] = useState<{ pageId: string; unconfirmed: FileFailure[] } | null>(null)

  const check = base && draft ? checkDraft({ base, draft, summary, creating: true }) : null
  const pending = draft ? queueState(draft.content, queue).pending : []
  const release = useLeaveGuard((Boolean(check?.dirty) || pending.length > 0) && created === null)
  // A link to a file this screen does not hold (a restored draft) is removed or re-dropped first.
  const canSave = Boolean(check?.canSave) && draft !== null && lostPlaceholders(draft.content, queue).length === 0

  useEffect(() => {
    if (!viewer) return
    const token = (opened.current += 1)
    const current = () => opened.current === token
    setBase(null)
    setDraft(null)
    setSummary('')
    setOffer(null)
    setBusy(false)
    setError(null)
    setTaken(null)
    setTemplateUnread(false)
    setQueue(new Map())
    setCreated(null)

    void (async () => {
      // Starting empty is the fallback either way. A template that is not there
      // is the workspace's choice; one that could not be read is said, so an
      // empty body is not mistaken for what the template holds.
      let content = ''
      try {
        for (const title of templateTitles(asked, locale)) {
          const { data, errors } = await client.queries.readPage({ title })
          if (!current()) return
          const missing = errors?.length && refusalOf(errors[0]?.message ?? '').code === 'notFound'
          if (missing) continue
          if (errors?.length) {
            console.error('reading the template failed', title, errors)
            setTemplateUnread(true)
          } else {
            // What the template holds in its box, not the template page itself (#153).
            content = templateSkeleton(data?.content ?? '')
          }
          break
        }
      } catch (cause) {
        // Amplify throws, rather than answering errors, when the network or the session fails.
        console.error('reading the template threw', cause)
        if (!current()) return
        setTemplateUnread(true)
      }
      const start: Fields = { content, title: askedTitle, type: asked, status: 'active' }
      setBase(start)
      setDraft(start)
      setOffer(loadDraft(sessionDrafts(), key))
    })()
  }, [viewer, asked, askedTitle, key, locale])

  useEffect(() => {
    if (!base || !draft || offer) return
    if (!checkDraft({ base, draft, summary, creating: true }).dirty) {
      dropDraft(sessionDrafts(), key)
      setUnkept(false)
      return
    }
    const kept = storeDraft(sessionDrafts(), key, {
      openedRevisionId: null,
      base,
      draft,
      summary,
      resolves: [],
      savedAt: new Date().toISOString(),
    })
    setUnkept(!kept)
  }, [base, draft, summary, offer, key])

  const restore = () => {
    if (!offer) return
    setDraft(offer.draft)
    setSummary(offer.summary)
    setOffer(null)
  }

  const discard = () => {
    dropDraft(sessionDrafts(), key)
    setOffer(null)
  }

  const create = async (event: React.FormEvent) => {
    event.preventDefault()
    if (!draft || !canSave || busy) return
    const token = opened.current
    const current = () => opened.current === token
    setBusy(true)
    setError(null)
    setTaken(null)
    try {
      // Created without its placeholders (#269 re-review): no version the
      // server keeps names a file only this tab holds, however this stops.
      const sent = { ...draft, content: withoutLocalLinks(draft.content) }
      const { data, errors } = await client.mutations.writePage(createArguments(sent, summary))
      if (!current()) return
      if (errors?.length || !data) {
        const message = errors?.[0]?.message ?? 'writePage answered nothing'
        if (refusalOf(message).code !== 'nameTaken') {
          console.error('writePage failed', errors)
          setError(message)
          return
        }
        // The page with the title is found by the title, not read out of the
        // message, whose wording is the server's to change.
        const existing = await client.queries.readPage({ title: draft.title })
        if (!current()) return
        if (existing.errors?.length) console.error('reading the page that has the title failed', existing.errors)
        setTaken({ title: draft.title, pageId: existing.data?.pageId ?? null })
        return
      }
      if (pending.length === 0) {
        release()
        dropDraft(sessionDrafts(), key)
        router.push(pageHref({ by: 'id', pageId: data.pageId }))
        return
      }
      // The page exists now, so its files can be uploaded to it, and the body
      // saved once more with their ids (#268). Whatever happens from here, the
      // page is not created again: a failure carries on on its edit screen.
      const created: Fields = { ...sent, status: 'active' }
      // The body as written, placeholders and all, becomes the page's draft
      // the moment the page exists, before any upload, so that a reload from
      // here on reopens it on the page's edit screen, where what landed can be
      // linked and the rest dropped again. It is in this tab's session
      // storage: a tab closed outright loses it, as every draft here.
      //
      // Moved, not copied then dropped: if the storage refuses the new copy,
      // the new-page draft is left as it was and the screen says the draft is
      // not kept, rather than losing both (#269 review).
      const keep = (content: string) =>
        moveDraft(sessionDrafts(), key, draftKey({ pageId: data.pageId }), {
          openedRevisionId: data.revisionId,
          base: created,
          draft: { ...created, content },
          summary: '',
          resolves: [],
          savedAt: new Date().toISOString(),
        })
      let kept = keep(draft.content)
      if (!kept) setUnkept(true)
      const outcome = await attachAfterCreate({
        pageId: data.pageId,
        revisionId: data.revisionId,
        fields: created,
        content: draft.content,
        queue: new Map(pending),
        upload: (file) =>
          uploadQueuedFile(data.pageId, file, { uploadFailed: t('files.uploadFailed'), unconfirmed: t('files.unconfirmed') }),
        edit: async (edit) => {
          const saved = await client.mutations.writePage(edit)
          if (saved.errors?.length || !saved.data) {
            console.error('writePage with the new page’s files failed', saved.errors)
            return saved.errors?.[0]?.message ?? 'writePage answered nothing'
          }
          return null
        },
      })
      if (!current()) return
      release()
      if (outcome.kind === 'done') {
        // Saved in full: neither draft is needed, and the new-page one would
        // offer to create the page a second time.
        dropDraft(sessionDrafts(), key)
        dropDraft(sessionDrafts(), draftKey({ pageId: data.pageId }))
        if (outcome.unconfirmed.length > 0) setCreated({ pageId: data.pageId, unconfirmed: outcome.unconfirmed })
        else router.push(pageHref({ by: 'id', pageId: data.pageId }))
        return
      }
      // The draft now holds the ids that landed; the files left go in memory,
      // which only this tab's navigation keeps. Until the page's draft is
      // kept, the new-page one stays as the copy a reload can still offer.
      const { handover } = outcome
      kept = keep(handover.content) || kept
      if (kept) dropDraft(sessionDrafts(), key)
      handOver(handover)
      router.push(editHref(data.pageId))
    } catch (cause) {
      console.error('writePage threw', cause)
      if (current()) setError(cause instanceof Error ? cause.message : 'writePage failed')
    } finally {
      if (current()) setBusy(false)
    }
  }

  if (!viewer) {
    return (
      <main className="shell">
        <p>{t('common.notMember')}</p>
        <GuardedLink href="/">{t('common.back')}</GuardedLink>
      </main>
    )
  }

  const heading = t(asked === 'issue' ? 'edit.newIssue' : 'edit.newDocument')

  if (!draft || !check) {
    return (
      <Chrome title={heading} wide>
        <p className="hint">{t('common.loading')}</p>
      </Chrome>
    )
  }

  if (created) {
    return (
      <Chrome title={heading} wide>
        <p>{t('edit.saved')}</p>
        <FileNotes lead={t('edit.filesUnconfirmed')} notes={created.unconfirmed} />
        <GuardedLink href={pageHref({ by: 'id', pageId: created.pageId })}>{t('edit.openPage')}</GuardedLink>
      </Chrome>
    )
  }

  return (
    <Chrome title={heading} wide>
      {templateUnread ? <p className="hint">{t('edit.templateUnread')}</p> : null}
      {offer ? (
        <section className="detail">
          <p>{t('edit.draftFound')}</p>
          <div className="row wrap">
            <button type="button" onClick={restore}>
              {t('edit.restore')}
            </button>
            <button type="button" onClick={discard}>
              {t('edit.discard')}
            </button>
          </div>
        </section>
      ) : null}

      <form onSubmit={(event) => void create(event)}>
        <PageEditor
          draft={draft}
          onDraft={setDraft}
          summary={summary}
          onSummary={setSummary}
          check={check}
          showStatus={false}
          disabled={busy || Boolean(offer)}
          files={queue}
          onAddFiles={(content, added) => {
            setDraft({ ...draft, content })
            setQueue((before) => new Map([...before, ...added]))
          }}
        />
        {taken ? (
          <p className="error">
            {t('edit.nameTaken')}{' '}
            {taken.pageId ? (
              <GuardedLink href={pageHref({ by: 'id', pageId: taken.pageId })}>{t('edit.openExisting')}</GuardedLink>
            ) : null}
          </p>
        ) : null}
        {error ? <p className="error">{error}</p> : null}
        <button type="submit" disabled={busy || !canSave || Boolean(offer)}>
          {busy ? t('edit.saving') : t('edit.create')}
        </button>
      </form>

      {/* Last in the screen, so it can stay at the bottom of the window while there is anything above it. */}
      {check.dirty && unkept ? (
        <p className="unkept" role="alert">
          {t('edit.draftNotKept')}
        </p>
      ) : null}
    </Chrome>
  )
}

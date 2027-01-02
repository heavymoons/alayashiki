'use client'

import { useRouter, useSearchParams } from 'next/navigation'
import { Suspense, useEffect, useMemo, useRef, useState } from 'react'

import { Chrome } from '@/lib/chrome'
import { client } from '@/lib/client'
import {
  checkDraft,
  createArguments,
  draftKey,
  claimSessionDraft,
  drafts,
  dropDraft,
  dropOwnDraft,
  dropShownDraft,
  findDrafts,
  listDrafts,
  loadDraft,
  moveDraft,
  ownsDraft,
  sessionDraftKey,
  sessionDrafts,
  storeDraft,
  thisTab,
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
import { DraftOffer, FileNotes, PageEditor, UnclaimedDraft, UnkeptDraft } from '@/lib/page-editor'
import { uploadQueuedFile } from '@/lib/page-files'
import { editHref, pageHref, refusalOf } from '@/lib/pages'
import { svgStarter, templateSkeleton, templateTitles } from '@/lib/template'
import { useDraftTabs } from '@/lib/use-draft-tabs'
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

/** A document or an issue, made: `/page/new?type=issue&title=…`, and a drawing with `&format=svg` (#339). */
const NewPageBody = () => {
  const viewer = useViewer()
  const t = useT()
  const locale = useLocale()
  const router = useRouter()
  const params = useSearchParams()
  const asked: PageType = params.get('type') === 'issue' ? 'issue' : 'document'
  const askedTitle = params.get('title') ?? ''
  // A drawing is a document: an issue asked for as SVG is an issue, in Markdown.
  const askedFormat = params.get('format') === 'svg' && asked === 'document' ? 'svg' : 'markdown'
  const memberId = viewer?.memberId ?? ''
  const key = useMemo(() => draftKey(memberId, { type: asked, title: askedTitle }), [memberId, asked, askedTitle])
  /** Where a tab kept this draft before #271, with no member named: claimed or discarded by hand. */
  const sessionKey = useMemo(() => sessionDraftKey({ type: asked, title: askedTitle }), [asked, askedTitle])

  /** What the page starts as: the template's body, and what the URL filled in. Null while it is read. */
  const [base, setBase] = useState<Fields | null>(null)
  const [draft, setDraft] = useState<Fields | null>(null)
  const [summary, setSummary] = useState('')
  const [offer, setOffer] = useState<StoredDraft | null>(null)
  /** Another tab is keeping this draft, so this one keeps nothing until it takes it back. */
  const { elsewhere, setElsewhere } = useDraftTabs(key, setOffer)
  /** This tab holds a draft from before #271 for this new page, whose owner cannot be told: said, not shown. */
  const [unclaimed, setUnclaimed] = useState(false)
  /** That draft, once the person said it is theirs: offered like any other. */
  const [claimable, setClaimable] = useState<StoredDraft | null>(null)
  /** A claim refused because this page already has another draft or unkept changes. */
  const [claimOccupied, setClaimOccupied] = useState(false)
  /** Claimed, but its session copy could not be let go: dropped once the page is created. */
  const claimedSession = useRef(false)
  /** Moved on by discarding another draft to make room, so keeping this one is tried again. */
  const [freed, setFreed] = useState(0)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  /** The page that already has the title, when creating was refused for it. */
  const [taken, setTaken] = useState<{ title: string; pageId: string | null } | null>(null)
  /** The last attempt to keep the draft failed: back and forward would lose it. */
  const [unkept, setUnkept] = useState(false)
  /** The template could not be read, so the page starts empty instead of from it. */
  const [templateUnread, setTemplateUnread] = useState(false)
  /**
   * What the body is written in (#339), chosen here and nowhere after: the
   * edit screen keeps the format a page has. Kept with the draft, so a
   * drawing restored later is not created as Markdown.
   */
  const [format, setFormat] = useState<'markdown' | 'svg'>(askedFormat)
  /** What the template gave a Markdown page, to go back to if the format is switched back untouched. */
  const templateBody = useRef('')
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
    setFormat(askedFormat)
    templateBody.current = ''
    setQueue(new Map())
    setCreated(null)
    setUnclaimed(false)
    setClaimable(null)
    claimedSession.current = false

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
      templateBody.current = content
      const start: Fields = {
        content: askedFormat === 'svg' ? svgStarter(askedTitle) : content,
        title: askedTitle,
        type: asked,
        status: 'active',
      }
      setBase(start)
      setDraft(start)
      // A draft from before #271 names no member, so it is only said to be there (`findDrafts`).
      const found = findDrafts({ storage: drafts(), key }, { storage: sessionDrafts(), key: sessionKey })
      setOffer(found.offer)
      setUnclaimed(found.unclaimed)
    })()
  }, [viewer, memberId, asked, askedTitle, askedFormat, key, sessionKey, locale])

  /**
   * Another format chosen: an untouched body becomes what that format starts
   * as — the template for Markdown, a small drawing for SVG — and one the
   * person has written in stays as they wrote it.
   */
  const switchFormat = (next: 'markdown' | 'svg') => {
    if (!base || !draft || next === format) return
    setFormat(next)
    if (draft.content !== base.content) return
    const content = next === 'svg' ? svgStarter(draft.title) : templateBody.current
    setBase({ ...base, content })
    setDraft({ ...draft, content })
  }

  // Kept as it is typed, as the edit screen keeps its own: not over a draft on
  // offer, not over another tab's, and never touching a session copy from
  // before #271, which is the person's to claim or discard.
  useEffect(() => {
    // Never under a key with no member in it: that one would be every member's.
    if (!base || !draft || offer || elsewhere || memberId === '') return
    if (!checkDraft({ base, draft, summary, creating: true }).dirty) {
      dropOwnDraft(drafts(), key, thisTab())
      setUnkept(false)
      return
    }
    const kept = storeDraft(drafts(), key, {
      openedRevisionId: null,
      base,
      draft,
      format,
      summary,
      resolves: [],
      savedAt: new Date().toISOString(),
      tabId: thisTab(),
    })
    setUnkept(!kept)
  }, [base, draft, format, summary, offer, elsewhere, memberId, key, freed])

  /**
   * Created: this tab's new-page draft goes. Another tab's stays, and so does
   * a session copy nobody claimed — it was never shown, so nothing was chosen.
   */
  const forget = () => {
    dropOwnDraft(drafts(), key, thisTab())
    if (claimedSession.current) dropDraft(sessionDrafts(), sessionKey)
  }

  const restore = () => {
    if (!offer) return
    setDraft(offer.draft)
    setFormat(offer.format === 'svg' ? 'svg' : 'markdown')
    setSummary(offer.summary)
    setOffer(null)
    setElsewhere(false)
  }

  /**
   * The person saw the draft and threw it away. Only that one goes — not one
   * another tab has written since, and not a session copy nobody claimed.
   */
  const discard = () => {
    if (!offer) return
    dropShownDraft(drafts(), key, offer, thisTab())
    setOffer(null)
    setElsewhere(!ownsDraft(loadDraft(drafts(), key), thisTab()))
  }

  /** "It's mine": the session draft is read and offered, still left where it is. */
  const showUnclaimed = () => {
    const stored = loadDraft(sessionDrafts(), sessionKey)
    setClaimable(stored)
    if (!stored) setUnclaimed(false)
  }

  /** As on the edit screen: kept under this member's key, the session copy let go only once it is. */
  const restoreClaimed = () => {
    const claimed = claimSessionDraft(
      { storage: drafts(), key },
      { storage: sessionDrafts(), key: sessionKey },
      thisTab(),
      new Date(),
      Boolean(check?.dirty) || pending.length > 0,
    )
    // Another draft, or unkept changes, would be lost under the old one: both stay (#273 re-review).
    if (claimed === 'occupied') {
      setClaimable(null)
      setClaimOccupied(true)
      return
    }
    setClaimOccupied(false)
    setClaimable(null)
    setUnclaimed(false)
    if (!claimed) return
    claimedSession.current = !claimed.kept
    setDraft(claimed.draft.draft)
    setFormat(claimed.draft.format === 'svg' ? 'svg' : 'markdown')
    setSummary(claimed.draft.summary)
  }

  /** Only the session copy goes: the member's own draft, if any, is another one. */
  const discardUnclaimed = () => {
    setClaimOccupied(false)
    dropDraft(sessionDrafts(), sessionKey)
    setClaimable(null)
    setUnclaimed(false)
  }

  /** A draft the person picked to make room for this one: that key alone, then this one is kept again. */
  const discardOther = (other: string) => {
    dropDraft(drafts(), other)
    setFreed((count) => count + 1)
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
      const { data, errors } = await client.mutations.writePage(createArguments(sent, summary, format))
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
        forget()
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
      // linked and the rest dropped again. It is kept where every draft is
      // (`drafts`), so a tab closed now and the page's edit screen opened
      // again later offers it too — its text, not its files (#271).
      //
      // Moved, not copied then dropped: if the storage refuses the new copy,
      // the new-page draft is left as it was and the screen says the draft is
      // not kept, rather than losing both (#269 review). And only this tab's
      // is moved: a new-page draft another tab took over stays theirs, and
      // the page's key is not written over another tab's (#273 review).
      const keep = (content: string) =>
        moveDraft(drafts(), key, draftKey(memberId, { pageId: data.pageId }), {
          openedRevisionId: data.revisionId,
          base: created,
          draft: { ...created, content },
          summary: '',
          resolves: [],
          savedAt: new Date().toISOString(),
          tabId: thisTab(),
        }, thisTab())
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
        forget()
        dropOwnDraft(drafts(), draftKey(memberId, { pageId: data.pageId }), thisTab())
        if (outcome.unconfirmed.length > 0) setCreated({ pageId: data.pageId, unconfirmed: outcome.unconfirmed })
        else router.push(pageHref({ by: 'id', pageId: data.pageId }))
        return
      }
      // The draft now holds the ids that landed; the files left go in memory,
      // which only this tab's navigation keeps. Until the page's draft is
      // kept, the new-page one stays as the copy a reload can still offer.
      const { handover } = outcome
      kept = keep(handover.content) || kept
      if (kept) forget()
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
        <DraftOffer
          hasFiles={lostPlaceholders(offer.draft.content, queue).length > 0}
          onRestore={restore}
          onDiscard={discard}
        />
      ) : elsewhere ? (
        <section className="detail" role="status">
          <p>{t('edit.draftElsewhere')}</p>
          <button type="button" onClick={() => setElsewhere(false)}>
            {t('edit.draftTakeOver')}
          </button>
        </section>
      ) : null}

      {/* After the member's own draft is dealt with, so restoring one never lands on the other unseen. */}
      {offer ? null : claimable ? (
        <DraftOffer
          hasFiles={lostPlaceholders(claimable.draft.content, queue).length > 0}
          onRestore={restoreClaimed}
          onDiscard={discardUnclaimed}
        />
      ) : unclaimed ? (
        <>
          {claimOccupied ? (
            <p className="hint" role="status">
              {t('edit.draftClaimOccupied')}
            </p>
          ) : null}
          <UnclaimedDraft onClaim={showUnclaimed} onDiscard={discardUnclaimed} />
        </>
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
          format={format}
          onFormat={switchFormat}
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
        <UnkeptDraft others={listDrafts(drafts(), memberId).filter((one) => one.key !== key)} onDiscard={discardOther} />
      ) : null}
    </Chrome>
  )
}

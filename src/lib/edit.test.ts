import { describe, expect, it } from 'vitest'

import { MAX_COMMENT_BYTES, MAX_HOME_BYTES, MAX_PAGE_CONTENT_BYTES } from '../../amplify/shared/constants'
import {
  checkDraft,
  conflictOf,
  createArguments,
  decodeDraft,
  DRAFT_DAYS,
  draftKey,
  dropDraft,
  dropOwnDraft,
  editArguments,
  findDraft,
  loadDraft,
  ownsDraft,
  pruneDrafts,
  rebase,
  moveDraft,
  restoreDraft,
  sessionDraftKey,
  staleDrafts,
  storeDraft,
  type DraftStorage,
  type Fields,
  type StoredDraft,
} from './edit'
import { lostPlaceholders } from './editor-files'

const opened: Fields = { content: 'one\ntwo\n', title: 'Design', type: 'document', status: 'active' }

const edit = (draft: Fields, summary = '', resolves: string[] = []) =>
  editArguments({ pageId: 'p1', expectedRevisionId: 'r1', opened, draft, summary, resolves })

describe('what an edit sends', () => {
  it('sends only the fields changed from the opened version', () => {
    expect(edit({ ...opened, content: 'one\nthree\n' })).toEqual({
      pageId: 'p1',
      expectedRevisionId: 'r1',
      content: 'one\nthree\n',
    })
    expect(edit({ ...opened, title: 'Plan', status: 'inactive' })).toEqual({
      pageId: 'p1',
      expectedRevisionId: 'r1',
      title: 'Plan',
      status: 'inactive',
    })
  })

  it('sends an emptied body, which is a change', () => {
    expect(edit({ ...opened, content: '' })).toMatchObject({ content: '' })
  })

  it('is nothing to save when nothing changed, summary or not', () => {
    expect(edit(opened)).toBeNull()
    expect(edit(opened, 'why')).toBeNull()
  })

  it('carries a summary as the comment, and a blank one as none', () => {
    expect(edit({ ...opened, content: 'x' }, 'took in the review')).toMatchObject({ comment: 'took in the review' })
    expect(edit({ ...opened, content: 'x' }, '   \n')).not.toHaveProperty('comment')
  })

  it('names the comments it took in only when there are some', () => {
    expect(edit({ ...opened, content: 'x' }, '', ['c#1'])).toMatchObject({ resolvesComments: ['c#1'] })
    expect(edit({ ...opened, content: 'x' })).not.toHaveProperty('resolvesComments')
  })
})

describe('what a creation sends', () => {
  it('has a type, a title and a body, and no revision or status', () => {
    expect(createArguments({ type: 'issue', title: 'Fix it', content: 'body' }, '')).toEqual({
      type: 'issue',
      title: 'Fix it',
      content: 'body',
    })
  })

  it('posts the summary as a comment unless it is blank', () => {
    expect(createArguments({ type: 'document', title: 'A', content: '' }, 'first')).toMatchObject({ comment: 'first' })
    expect(createArguments({ type: 'document', title: 'A', content: '' }, ' ')).not.toHaveProperty('comment')
  })
})

describe('whether a draft may be saved', () => {
  const check = (draft: Fields, summary = '', creating = false) =>
    checkDraft({ base: opened, draft, summary, creating })

  it('may not, editing, when nothing changed', () => {
    expect(check(opened)).toMatchObject({ canSave: false, dirty: false, changed: [] })
  })

  it('is dirty with only a summary, but has nothing to save', () => {
    expect(check(opened, 'note')).toMatchObject({ canSave: false, dirty: true })
  })

  it('may, with a change and nothing over a limit', () => {
    expect(check({ ...opened, content: 'new' })).toMatchObject({ canSave: true, changed: ['content'] })
  })

  it('may not with a body over the page limit, and says so', () => {
    const result = check({ ...opened, content: 'a'.repeat(MAX_PAGE_CONTENT_BYTES + 1) })
    expect(result).toMatchObject({ canSave: false, contentOver: true })
    expect(check({ ...opened, content: 'a'.repeat(MAX_PAGE_CONTENT_BYTES) }).canSave).toBe(true)
  })

  it('counts bytes, not characters', () => {
    expect(check({ ...opened, content: 'あ' }).contentBytes).toBe(3)
  })

  it('may not with a summary over the comment limit', () => {
    expect(check({ ...opened, content: 'x' }, 'a'.repeat(MAX_COMMENT_BYTES + 1))).toMatchObject({
      canSave: false,
      summaryOver: true,
    })
  })

  it('refuses a title the server would, with its reason', () => {
    const empty = check({ ...opened, title: '  ' })
    expect(empty.canSave).toBe(false)
    expect(empty.titleProblem).toBeTruthy()
    expect(check({ ...opened, title: 'a\nb' }).canSave).toBe(false)
    expect(check({ ...opened, title: '#12' }).canSave).toBe(false)
    expect(check({ ...opened, title: '#12', type: 'issue' }).canSave).toBe(true)
  })

  it('warns over the Home budget without refusing', () => {
    const home: Fields = { ...opened, title: 'Home' }
    const big = checkDraft({ base: home, draft: { ...home, content: 'a'.repeat(MAX_HOME_BYTES + 1) }, summary: '', creating: false })
    expect(big).toMatchObject({ home: true, homeOver: true, canSave: true })
    const fits = checkDraft({ base: home, draft: { ...home, content: 'a'.repeat(MAX_HOME_BYTES) }, summary: '', creating: false })
    expect(fits).toMatchObject({ home: true, homeOver: false })
    expect(check({ ...opened, content: 'a'.repeat(MAX_HOME_BYTES + 1) }).homeOver).toBe(false)
  })

  it('may create with an unchanged template, given a title', () => {
    const start: Fields = { content: 'template', title: '', type: 'issue', status: 'active' }
    expect(checkDraft({ base: start, draft: start, summary: '', creating: true }).canSave).toBe(false)
    expect(checkDraft({ base: start, draft: { ...start, title: 'X' }, summary: '', creating: true }).canSave).toBe(true)
  })
})

describe('working through a conflict', () => {
  /** Re-saving after `rebase`: what is sent against the latest version. */
  const resave = (latest: Fields, draft: Fields, choices = {}) => {
    const rebased = rebase(conflictOf(opened, latest, draft), choices)
    if (!rebased.ready) return rebased
    return editArguments({
      pageId: 'p1',
      expectedRevisionId: 'r2',
      opened: latest,
      draft: rebased.draft,
      summary: '',
      resolves: [],
    })
  }

  it('keeps their rename when I edited only the body', () => {
    const latest = { ...opened, title: 'Renamed' }
    const mine = { ...opened, content: 'mine' }
    const conflicts = conflictOf(opened, latest, mine)
    expect(conflicts.find((one) => one.field === 'title')?.kind).toBe('theirs')
    expect(conflicts.find((one) => one.field === 'content')?.kind).toBe('mine')
    expect(resave(latest, mine)).toEqual({ pageId: 'p1', expectedRevisionId: 'r2', content: 'mine' })
  })

  it('keeps their type and status when I edited only the body', () => {
    const latest: Fields = { ...opened, type: 'issue', status: 'inactive' }
    expect(resave(latest, { ...opened, content: 'mine' })).toEqual({
      pageId: 'p1',
      expectedRevisionId: 'r2',
      content: 'mine',
    })
  })

  it('waits for a choice when both changed the body, and sends the chosen one', () => {
    const latest = { ...opened, content: 'theirs' }
    const mine = { ...opened, content: 'mine' }
    expect(resave(latest, mine)).toEqual({ ready: false, undecided: ['content'] })
    expect(resave(latest, mine, { content: 'mine' })).toEqual({
      pageId: 'p1',
      expectedRevisionId: 'r2',
      content: 'mine',
    })
    // Taking theirs drops my edit of the body: nothing of mine is left to send.
    expect(resave(latest, mine, { content: 'theirs' })).toBeNull()
  })

  it('takes theirs for one field and keeps mine for another', () => {
    const latest = { ...opened, content: 'theirs', title: 'T' }
    const mine = { ...opened, content: 'mine', title: 'M' }
    expect(resave(latest, mine, { content: 'theirs', title: 'mine' })).toEqual({
      pageId: 'p1',
      expectedRevisionId: 'r2',
      title: 'M',
    })
  })

  it('is no collision when both renamed to the same title', () => {
    const latest = { ...opened, title: 'Same' }
    const mine = { ...opened, title: 'Same', content: 'mine' }
    expect(conflictOf(opened, latest, mine).find((one) => one.field === 'title')?.kind).toBe('same')
    expect(resave(latest, mine)).toEqual({ pageId: 'p1', expectedRevisionId: 'r2', content: 'mine' })
  })
})

describe('a draft kept across leaving', () => {
  const memory = (): DraftStorage & { map: Map<string, string> } => {
    const map = new Map<string, string>()
    return {
      map,
      getItem: (key) => map.get(key) ?? null,
      setItem: (key, value) => void map.set(key, value),
      removeItem: (key) => void map.delete(key),
      key: (index) => [...map.keys()][index] ?? null,
      get length() {
        return map.size
      },
    }
  }

  /** A storage that reads what `inner` holds and refuses every write: a full quota. */
  const full = (inner: DraftStorage): DraftStorage => ({
    ...inner,
    getItem: (key) => inner.getItem(key),
    key: (index) => inner.key(index),
    get length() {
      return inner.length
    },
    setItem: () => {
      throw new Error('quota')
    },
  })

  const stored: StoredDraft = {
    openedRevisionId: 'r1',
    base: opened,
    draft: { ...opened, content: 'mine' },
    summary: 'why',
    resolves: ['c#1'],
    savedAt: '2026-11-10T00:00:00.000Z',
  }

  it('is kept under the member, and the page or what a new page was opened to make', () => {
    expect(draftKey('m1', { pageId: 'p1' })).toBe('alayashiki:draft:v2:m1:page:p1')
    expect(draftKey('m1', { type: 'issue', title: 'X' })).toBe('alayashiki:draft:v2:m1:new:issue:X')
    expect(draftKey('m1', { type: 'issue', title: 'X' })).not.toBe(draftKey('m1', { type: 'document', title: 'X' }))
    // Two members sharing a browser never see each other's.
    expect(draftKey('m1', { pageId: 'p1' })).not.toBe(draftKey('m2', { pageId: 'p1' }))
    // Where a tab kept one before #271, read to carry it over.
    expect(sessionDraftKey({ pageId: 'p1' })).toBe('alayashiki:draft:page:p1')
    expect(sessionDraftKey({ type: 'issue', title: 'X' })).toBe('alayashiki:draft:new:issue:X')
  })

  it('comes back as it was stored, with the revision it was written over', () => {
    const storage = memory()
    expect(storeDraft(storage, 'k', stored)).toBe(true)
    expect(loadDraft(storage, 'k')).toEqual(stored)
    dropDraft(storage, 'k')
    expect(loadDraft(storage, 'k')).toBeNull()
  })

  it('is no draft when what is stored is not one', () => {
    expect(decodeDraft(null)).toBeNull()
    expect(decodeDraft('{')).toBeNull()
    expect(decodeDraft(JSON.stringify({ ...stored, draft: { ...stored.draft, type: 'note' } }))).toBeNull()
  })

  it('survives storage that throws', () => {
    const broken: DraftStorage = {
      getItem: () => {
        throw new Error('denied')
      },
      setItem: () => {
        throw new Error('quota')
      },
      removeItem: () => {
        throw new Error('denied')
      },
      key: () => {
        throw new Error('denied')
      },
      length: 1,
    }
    expect(loadDraft(broken, 'k')).toBeNull()
    expect(() => storeDraft(broken, 'k', stored)).not.toThrow()
    expect(() => dropDraft(broken, 'k')).not.toThrow()
    expect(() => dropOwnDraft(broken, 'k', 'tab')).not.toThrow()
    expect(() => pruneDrafts(broken, 'm1', Date.now())).not.toThrow()
    expect(findDraft({ storage: broken, key: 'k' }, { storage: broken, key: 's' })).toBeNull()
    expect(loadDraft(undefined, 'k')).toBeNull()
  })

  // Back and forward lose a draft that was not kept, so the screen has to know.
  it('says when it could not keep the draft', () => {
    expect(storeDraft(full(memory()), 'k', stored)).toBe(false)
    expect(storeDraft(undefined, 'k', stored)).toBe(false)
  })

  // A new page's draft becomes the page's once the page exists (#269 review).
  it('is moved under its new key, and the old one dropped only once the new one is kept', () => {
    const storage = memory()
    storeDraft(storage, 'new', stored)
    const moved = { ...stored, draft: { ...stored.draft, content: 'with ![a](alayashiki-file:local-1)' } }
    expect(moveDraft(storage, 'new', 'page', moved)).toBe(true)
    expect(loadDraft(storage, 'page')).toEqual(moved)
    expect(loadDraft(storage, 'new')).toBeNull()
  })

  it('leaves the old draft where it was, and says so, when the new key cannot be written', () => {
    const storage = memory()
    storeDraft(storage, 'new', stored)
    // Room for what is there, none for anything more: a full storage.
    expect(moveDraft(full(storage), 'new', 'page', stored)).toBe(false)
    expect(loadDraft(storage, 'new')).toEqual(stored)
    expect(loadDraft(storage, 'page')).toBeNull()
    expect(moveDraft(undefined, 'new', 'page', stored)).toBe(false)
  })

  it('continues over the same version', () => {
    const restored = restoreDraft(stored, { revisionId: 'r1', fields: opened })
    expect(restored).toMatchObject({ baseRevisionId: 'r1', conflict: null, summary: 'why', resolves: ['c#1'] })
    expect(restored.draft.content).toBe('mine')
  })

  it('is a conflict over a newer version, worked out from the one it was written over', () => {
    const latest = { ...opened, title: 'Renamed' }
    const restored = restoreDraft(stored, { revisionId: 'r2', fields: latest })
    expect(restored.baseRevisionId).toBe('r1')
    expect(restored.base).toEqual(opened)
    const kinds = Object.fromEntries((restored.conflict ?? []).map((one) => [one.field, one.kind]))
    expect(kinds).toEqual({ content: 'mine', title: 'theirs', type: 'none', status: 'none' })
  })

  describe('kept beyond the tab (#271)', () => {
    const key = draftKey('m1', { pageId: 'p1' })
    const sessionKey = sessionDraftKey({ pageId: 'p1' })
    const older = { ...stored, draft: { ...opened, content: 'older' }, savedAt: '2026-11-10T00:00:00.000Z' }
    const newer = { ...stored, draft: { ...opened, content: 'newer' }, savedAt: '2026-11-11T00:00:00.000Z' }

    it('is offered again in a tab opened after the first was closed', () => {
      const local = memory()
      storeDraft(local, key, { ...stored, tabId: 'closed-tab' })
      // A new tab: a session storage of its own, the same local storage.
      const found = findDraft({ storage: local, key }, { storage: memory(), key: sessionKey })
      expect(found).toEqual({ ...stored, tabId: 'closed-tab' })
      // Restoring it is the same conflict handling as before.
      expect(restoreDraft(found!, { revisionId: 'r2', fields: { ...opened, title: 'Renamed' } }).conflict).not.toBeNull()
    })

    it('carries a draft a tab kept in session storage over, and drops that copy once it is kept', () => {
      const local = memory()
      const session = memory()
      storeDraft(session, sessionKey, stored)
      expect(findDraft({ storage: local, key }, { storage: session, key: sessionKey })).toEqual(stored)
      expect(loadDraft(local, key)).toEqual(stored)
      expect(session.map.size).toBe(0)
    })

    it('keeps offering the session copy, and keeps it, when the carried-over one cannot be written', () => {
      const session = memory()
      storeDraft(session, sessionKey, stored)
      const local = memory()
      expect(findDraft({ storage: full(local), key }, { storage: session, key: sessionKey })).toEqual(stored)
      expect(loadDraft(session, sessionKey)).toEqual(stored)
      expect(findDraft({ storage: undefined, key }, { storage: session, key: sessionKey })).toEqual(stored)
      expect(loadDraft(session, sessionKey)).toEqual(stored)
    })

    it('offers the newer of two copies and overwrites neither', () => {
      const pairs: [StoredDraft, StoredDraft][] = [
        [older, newer],
        [newer, older],
      ]
      for (const [inLocal, inSession] of pairs) {
        const local = memory()
        const session = memory()
        storeDraft(local, key, inLocal)
        storeDraft(session, sessionKey, inSession)
        expect(findDraft({ storage: local, key }, { storage: session, key: sessionKey })).toEqual(newer)
        expect(loadDraft(local, key)).toEqual(inLocal)
        expect(loadDraft(session, sessionKey)).toEqual(inSession)
      }
    })

    it('is this tab\'s to write and drop only when no other tab wrote it', () => {
      expect(ownsDraft(null, 'a')).toBe(true)
      expect(ownsDraft({ ...stored, tabId: 'a' }, 'a')).toBe(true)
      expect(ownsDraft({ ...stored, tabId: 'b' }, 'a')).toBe(false)
      // Kept before tabs were told apart: nobody claims it.
      expect(ownsDraft(stored, 'a')).toBe(true)
    })

    it('leaves another tab\'s draft when this one saves or has nothing to keep', () => {
      const local = memory()
      storeDraft(local, key, { ...stored, tabId: 'b' })
      dropOwnDraft(local, key, 'a')
      expect(loadDraft(local, key)).toEqual({ ...stored, tabId: 'b' })
      // Taken over by this tab, it is this tab's to drop once saved.
      storeDraft(local, key, { ...stored, tabId: 'a' })
      dropOwnDraft(local, key, 'a')
      expect(loadDraft(local, key)).toBeNull()
    })

    it('is dropped by a discard, whichever tab wrote it', () => {
      const local = memory()
      const session = memory()
      storeDraft(local, key, { ...newer, tabId: 'b' })
      storeDraft(session, sessionKey, older)
      dropDraft(local, key)
      dropDraft(session, sessionKey)
      expect(findDraft({ storage: local, key }, { storage: session, key: sessionKey })).toBeNull()
    })

    it('prunes this member\'s drafts last kept more than two weeks ago, and nobody else\'s', () => {
      const now = Date.parse('2026-11-28T00:00:00.000Z')
      const day = 24 * 60 * 60 * 1000
      const at = (ms: number) => ({ ...stored, savedAt: new Date(ms).toISOString() })
      const local = memory()
      storeDraft(local, draftKey('m1', { pageId: 'old' }), at(now - (DRAFT_DAYS + 1) * day))
      storeDraft(local, draftKey('m1', { pageId: 'recent' }), at(now - (DRAFT_DAYS - 1) * day))
      storeDraft(local, draftKey('m2', { pageId: 'old' }), at(now - (DRAFT_DAYS + 1) * day))
      local.setItem(draftKey('m1', { pageId: 'junk' }), '{')
      local.setItem('unrelated', 'x')
      expect(staleDrafts(local.map, 'm1', now)).toEqual([draftKey('m1', { pageId: 'old' })])
      pruneDrafts(local, 'm1', now)
      expect([...local.map.keys()].sort()).toEqual(
        [
          draftKey('m1', { pageId: 'recent' }),
          draftKey('m1', { pageId: 'junk' }),
          draftKey('m2', { pageId: 'old' }),
          'unrelated',
        ].sort(),
      )
    })

    it('names the files a restored draft links but no longer has', () => {
      const local = memory()
      const withFiles = { ...stored, draft: { ...opened, content: 'see ![a.png](alayashiki-file:local-1) and [b](alayashiki-file:f1)' } }
      storeDraft(local, key, withFiles)
      const found = findDraft({ storage: local, key }, { storage: memory(), key: sessionKey })
      // Reopened, the screen holds no files: the placeholder is flagged, the uploaded file is not.
      expect(lostPlaceholders(found!.draft.content, new Map()).map((one) => one.localId)).toEqual(['local-1'])
      expect(lostPlaceholders(stored.draft.content, new Map())).toEqual([])
    })

    it('says a draft over a full storage is not kept, rather than throwing', () => {
      expect(storeDraft(full(memory()), key, { ...stored, tabId: 'a' })).toBe(false)
    })
  })

  // A close writes no revision, so the draft still names the latest one.
  it('does not reopen an issue somebody closed over the same revision', () => {
    const issue: Fields = { ...opened, type: 'issue', status: 'active' }
    const overOpen: StoredDraft = { ...stored, base: issue, draft: { ...issue, content: 'mine' } }
    const closed = { ...issue, status: 'inactive' as const }
    const restored = restoreDraft(overOpen, { revisionId: 'r1', fields: closed })
    const kinds = Object.fromEntries((restored.conflict ?? []).map((one) => [one.field, one.kind]))
    expect(kinds).toEqual({ content: 'mine', title: 'none', type: 'none', status: 'theirs' })

    const rebased = rebase(restored.conflict ?? [], {})
    if (!rebased.ready) throw new Error('nothing should wait for a choice')
    expect(rebased.draft.status).toBe('inactive')
    const args = editArguments({
      pageId: 'p1',
      expectedRevisionId: 'r1',
      opened: closed,
      draft: rebased.draft,
      summary: '',
      resolves: [],
    })
    expect(args).toEqual({ pageId: 'p1', expectedRevisionId: 'r1', content: 'mine' })
  })
})

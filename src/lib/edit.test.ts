import { describe, expect, it } from 'vitest'

import { MAX_COMMENT_BYTES, MAX_HOME_BYTES, MAX_PAGE_CONTENT_BYTES } from '../../amplify/shared/constants'
import {
  checkDraft,
  conflictOf,
  createArguments,
  claimSessionDraft,
  hasUnsavedWork,
  decodeDraft,
  draftKey,
  dropDraft,
  dropOwnDraft,
  dropShownDraft,
  editArguments,
  findDrafts,
  listDrafts,
  loadDraft,
  memberDrafts,
  newerVersion,
  ownsDraft,
  planTakeIn,
  takeIn,
  rebase,
  moveDraft,
  restoreDraft,
  sessionDraftKey,
  storeDraft,
  type DraftStorage,
  type Fields,
  type StoredDraft,
} from './edit'
import { lostPlaceholders } from './editor-files'

const opened: Fields = { content: 'one\ntwo\n', title: 'Design', type: 'document', status: 'active' }

describe('a newer version found while editing (#329)', () => {
  it('is nothing new while the page is still at the version the draft is over', () => {
    expect(newerVersion({ baseRevisionId: 'r1', conflictRevisionId: null }, 'r1')).toBe('same')
  })

  it('is said when somebody saved since', () => {
    expect(newerVersion({ baseRevisionId: 'r1', conflictRevisionId: null }, 'r2')).toBe('newer')
  })

  it('is not said again for the version a conflict is already laid out against', () => {
    expect(newerVersion({ baseRevisionId: 'r1', conflictRevisionId: 'r2' }, 'r2')).toBe('same')
  })

  it('is said again when the page moves on past that version', () => {
    expect(newerVersion({ baseRevisionId: 'r1', conflictRevisionId: 'r2' }, 'r3')).toBe('newerAgain')
  })

  it('compared, is the conflict a refused save lays out, and leaves the draft and its base alone', () => {
    const theirs: Fields = { ...opened, content: 'zero\none\ntwo\n' }
    const draft: Fields = { ...opened, content: 'one\ntwo\nthree\n' }
    const before = { opened: { ...opened }, draft: { ...draft } }
    const fields = conflictOf(opened, theirs, draft)
    expect(fields.find((one) => one.field === 'content')).toMatchObject({ kind: 'both', mine: draft.content, latest: theirs.content })
    expect({ opened, draft }).toEqual(before)
    // Nothing is sent until every field both changed has a choice.
    expect(rebase(fields, {})).toEqual({ ready: false, undecided: ['content'] })
  })

})

describe('taking the latest version into the draft (#329)', () => {
  const body = 'a\n\nb\n\nc\n'
  const base: Fields = { ...opened, content: body }

  it('plans a clean take-in when the two changed different lines, and changes nothing by planning', () => {
    const theirs: Fields = { ...base, content: body.replace('c', 'C') }
    const mine: Fields = { ...base, content: body.replace('a', 'A') }
    const before = JSON.stringify([base, mine, theirs])
    expect(planTakeIn(base, mine, theirs)).toEqual({ kind: 'plan', content: 'A\n\nb\n\nC\n', conflicts: 0 })
    expect(JSON.stringify([base, mine, theirs])).toBe(before)
  })

  it('taken in, is a draft over the latest version: saved against it, sending only this side’s change', () => {
    const theirs: Fields = { ...base, content: body.replace('c', 'C') }
    const mine: Fields = { ...base, content: body.replace('a', 'A') }
    const plan = planTakeIn(base, mine, theirs)
    if (plan.kind !== 'plan') throw new Error('no plan')
    const taken = takeIn(base, mine, theirs, plan.content)
    expect(taken).toEqual({ kind: 'settled', base: theirs, draft: { ...mine, content: 'A\n\nb\n\nC\n' } })
    if (taken.kind !== 'settled') throw new Error('not settled')
    // The save names the latest revision, so one written since is still refused by the server.
    expect(
      editArguments({ pageId: 'p1', expectedRevisionId: 'r2', opened: taken.base, draft: taken.draft, summary: '', resolves: [] }),
    ).toEqual({ pageId: 'p1', expectedRevisionId: 'r2', content: 'A\n\nb\n\nC\n' })
    expect(checkDraft({ base: taken.base, draft: taken.draft, summary: '', creating: false })).toMatchObject({
      unresolved: false,
      canSave: true,
    })
  })

  it('marks the lines both changed, takes in the rest, and may not be saved until the markers are gone', () => {
    const theirs: Fields = { ...base, content: 'a\n\ntheirs\n\nC\n' }
    const mine: Fields = { ...base, content: 'A\n\nmine\n\nc\n' }
    const plan = planTakeIn(base, mine, theirs)
    expect(plan).toMatchObject({ kind: 'plan', conflicts: 1 })
    if (plan.kind !== 'plan') throw new Error('no plan')
    expect(plan.content).toBe(
      'A\n\n<<<<<<< alayashiki:mine\nmine\n======= alayashiki\ntheirs\n>>>>>>> alayashiki:latest\n\nC\n',
    )
    const taken = takeIn(base, mine, theirs, plan.content)
    if (taken.kind !== 'settled') throw new Error('not settled')
    expect(checkDraft({ base: taken.base, draft: taken.draft, summary: '', creating: false })).toMatchObject({
      unresolved: true,
      canSave: false,
      dirty: true,
    })
    // Settled by hand: the markers deleted, one line kept.
    const settled = { ...taken.draft, content: 'A\n\nmine and theirs\n\nC\n' }
    expect(checkDraft({ base: taken.base, draft: settled, summary: '', creating: false })).toMatchObject({
      unresolved: false,
      canSave: true,
    })
  })

  it('holds a draft restored with markers in it to the same rule', () => {
    const latest = { revisionId: 'r2', fields: { ...base, content: 'a\n\ntheirs\n\nc\n' } }
    const stored: StoredDraft = {
      openedRevisionId: 'r2',
      base: latest.fields,
      draft: { ...base, content: 'a\n\n<<<<<<< alayashiki:mine\nmine\n======= alayashiki\ntheirs\n>>>>>>> alayashiki:latest\n\nc\n' },
      summary: '',
      resolves: [],
      savedAt: '2026-12-06T00:00:00.000Z',
    }
    const restored = restoreDraft(stored, latest)
    expect(restored.conflict).toBeNull()
    expect(checkDraft({ base: restored.base, draft: restored.draft, summary: '', creating: false })).toMatchObject({
      unresolved: true,
      canSave: false,
    })
  })

  it('leaves a title both changed to the choice it always was, with the body already taken in', () => {
    const theirs: Fields = { ...base, title: 'Their title', content: body.replace('c', 'C') }
    const mine: Fields = { ...base, title: 'My title', content: body.replace('a', 'A') }
    const plan = planTakeIn(base, mine, theirs)
    if (plan.kind !== 'plan') throw new Error('no plan')
    const taken = takeIn(base, mine, theirs, plan.content)
    expect(taken).toMatchObject({ kind: 'choose', draft: { title: 'My title', content: 'A\n\nb\n\nC\n' }, choices: { content: 'mine' } })
    if (taken.kind !== 'choose') throw new Error('not choose')
    expect(rebase(taken.fields, taken.choices)).toEqual({ ready: false, undecided: ['title'] })
    expect(rebase(taken.fields, { ...taken.choices, title: 'theirs' })).toEqual({
      ready: true,
      draft: { ...mine, title: 'Their title', content: 'A\n\nb\n\nC\n' },
    })
  })

  it('takes a status only they changed along with the body', () => {
    const theirs: Fields = { ...base, status: 'inactive', content: body.replace('c', 'C') }
    const mine: Fields = { ...base, content: body.replace('a', 'A') }
    const plan = planTakeIn(base, mine, theirs)
    if (plan.kind !== 'plan') throw new Error('no plan')
    expect(takeIn(base, mine, theirs, plan.content)).toEqual({
      kind: 'settled',
      base: theirs,
      draft: { ...mine, status: 'inactive', content: 'A\n\nb\n\nC\n' },
    })
  })

  it('plans nothing past the diff budget, leaving the comparison by hand', () => {
    const lines = (prefix: string) => Array.from({ length: 30 }, (_, i) => `${prefix}${i}`).join('\n')
    expect(
      planTakeIn({ ...base, content: lines('a') }, { ...base, content: lines('b') }, { ...base, content: lines('c') }, 100),
    ).toEqual({ kind: 'tooLarge' })
  })
})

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

  it('names the format only for a drawing: left out is Markdown (#339)', () => {
    expect(createArguments({ type: 'document', title: 'A', content: '<svg/>' }, '', 'svg')).toEqual({
      type: 'document',
      title: 'A',
      content: '<svg/>',
      format: 'svg',
    })
    expect(createArguments({ type: 'document', title: 'A', content: '' }, '', 'markdown')).not.toHaveProperty('format')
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
    expect(listDrafts(broken, 'm1')).toEqual([])
    expect(findDrafts({ storage: broken, key: 'k' }, { storage: broken, key: 's' })).toEqual({
      offer: null,
      unclaimed: false,
    })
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
    storeDraft(storage, 'new', { ...stored, tabId: 'a' })
    const moved = { ...stored, draft: { ...stored.draft, content: 'with ![a](alayashiki-file:local-1)' }, tabId: 'a' }
    expect(moveDraft(storage, 'new', 'page', moved, 'a')).toBe(true)
    expect(loadDraft(storage, 'page')).toEqual(moved)
    expect(loadDraft(storage, 'new')).toBeNull()
  })

  it('leaves the old draft where it was, and says so, when the new key cannot be written', () => {
    const storage = memory()
    storeDraft(storage, 'new', { ...stored, tabId: 'a' })
    // Room for what is there, none for anything more: a full storage.
    expect(moveDraft(full(storage), 'new', 'page', { ...stored, tabId: 'a' }, 'a')).toBe(false)
    expect(loadDraft(storage, 'new')).toEqual({ ...stored, tabId: 'a' })
    expect(loadDraft(storage, 'page')).toBeNull()
    expect(moveDraft(undefined, 'new', 'page', stored, 'a')).toBe(false)
  })

  // #273 review: both ends of a move are somebody's.
  it('leaves a new-page draft another tab keeps when this paused tab creates the page', () => {
    const storage = memory()
    const theirs = { ...stored, draft: { ...opened, content: 'tab A, still typing' }, tabId: 'A' }
    storeDraft(storage, 'new', theirs)
    expect(moveDraft(storage, 'new', 'page', { ...stored, tabId: 'B' }, 'B')).toBe(true)
    expect(loadDraft(storage, 'new')).toEqual(theirs)
    expect(loadDraft(storage, 'page')).toEqual({ ...stored, tabId: 'B' })
    // And the own-only drop the created page then makes leaves it too.
    dropOwnDraft(storage, 'new', 'B')
    expect(loadDraft(storage, 'new')).toEqual(theirs)
  })

  it('does not write over another tab\'s draft under the new key', () => {
    const storage = memory()
    const theirs = { ...stored, tabId: 'A' }
    storeDraft(storage, 'page', theirs)
    storeDraft(storage, 'new', { ...stored, tabId: 'B' })
    expect(moveDraft(storage, 'new', 'page', { ...stored, summary: 'B', tabId: 'B' }, 'B')).toBe(false)
    expect(loadDraft(storage, 'page')).toEqual(theirs)
    expect(loadDraft(storage, 'new')).toEqual({ ...stored, tabId: 'B' })
  })

  it('keeps the old draft when no tab is named in it', () => {
    const storage = memory()
    storeDraft(storage, 'new', stored)
    expect(moveDraft(storage, 'new', 'page', { ...stored, tabId: 'B' }, 'B')).toBe(true)
    expect(loadDraft(storage, 'new')).toEqual(stored)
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
    const legacy = { ...stored, draft: { ...opened, content: 'from before the update' } }
    const now = new Date('2026-11-28T00:00:00.000Z')

    it('is offered again in a tab opened after the first was closed', () => {
      const local = memory()
      storeDraft(local, key, { ...stored, tabId: 'closed-tab' })
      // A new tab: a session storage of its own, the same local storage.
      const found = findDrafts({ storage: local, key }, { storage: memory(), key: sessionKey })
      expect(found).toEqual({ offer: { ...stored, tabId: 'closed-tab' }, unclaimed: false })
      // Restoring it is the same conflict handling as before.
      expect(restoreDraft(found.offer!, { revisionId: 'r2', fields: { ...opened, title: 'Renamed' } }).conflict).not.toBeNull()
    })

    // #273 review: a session draft names no member, and a tab outlives a sign-out.
    it('neither shows nor carries over a session draft to whoever signs in next', () => {
      const local = memory()
      const session = memory()
      storeDraft(session, sessionKey, legacy) // member A, before the update
      const asB = draftKey('mB', { pageId: 'p1' })
      const found = findDrafts({ storage: local, key: asB }, { storage: session, key: sessionKey })
      expect(found).toEqual({ offer: null, unclaimed: true })
      expect(local.map.size).toBe(0)
      expect(loadDraft(session, sessionKey)).toEqual(legacy)
    })

    it('is kept under the member who claims it, and the session copy dropped once that is written', () => {
      const local = memory()
      const session = memory()
      storeDraft(session, sessionKey, legacy)
      const claimed = claimSessionDraft({ storage: local, key }, { storage: session, key: sessionKey }, 'a', now)
      const mine = { ...legacy, savedAt: now.toISOString(), tabId: 'a' }
      expect(claimed).toEqual({ draft: mine, kept: true })
      expect(loadDraft(local, key)).toEqual(mine)
      expect(loadDraft(session, sessionKey)).toBeNull()
      expect(claimSessionDraft({ storage: local, key }, { storage: session, key: sessionKey }, 'a', now)).toBeNull()
    })

    const keptOf = (claimed: ReturnType<typeof claimSessionDraft>) => (claimed && claimed !== 'occupied' ? claimed.kept : claimed)

    it('keeps the session copy when the claimed draft cannot be written', () => {
      const session = memory()
      storeDraft(session, sessionKey, legacy)
      const local = memory()
      expect(keptOf(claimSessionDraft({ storage: full(local), key }, { storage: session, key: sessionKey }, 'a', now))).toBe(false)
      expect(loadDraft(session, sessionKey)).toEqual(legacy)
      expect(keptOf(claimSessionDraft({ storage: undefined, key }, { storage: session, key: sessionKey }, 'a', now))).toBe(false)
      expect(loadDraft(session, sessionKey)).toEqual(legacy)
    })

    it('does not write a claimed draft over one another tab keeps', () => {
      const local = memory()
      const session = memory()
      storeDraft(local, key, { ...stored, tabId: 'b' })
      storeDraft(session, sessionKey, legacy)
      expect(claimSessionDraft({ storage: local, key }, { storage: session, key: sessionKey }, 'a', now)).toBe('occupied')
      expect(loadDraft(local, key)).toEqual({ ...stored, tabId: 'b' })
      expect(loadDraft(session, sessionKey)).toEqual(legacy)
    })

    // #273 review: two different drafts, each acted on by itself.
    it('keeps both a member draft and a session draft until each is acted on', () => {
      const local = memory()
      const session = memory()
      const own = { ...stored, tabId: 'old-tab' }
      storeDraft(local, key, own)
      storeDraft(session, sessionKey, legacy)
      expect(findDrafts({ storage: local, key }, { storage: session, key: sessionKey })).toEqual({
        offer: own,
        unclaimed: true,
      })
      // Restoring the member's own one is taking it into the editor and keeping it as this tab's.
      storeDraft(local, key, { ...own, tabId: 'a' })
      expect(loadDraft(session, sessionKey)).toEqual(legacy)
      // Discarding the session one leaves the member's.
      dropDraft(session, sessionKey)
      expect(loadDraft(local, key)).toEqual({ ...own, tabId: 'a' })
    })

    it('leaves the member draft when the session draft is claimed, and the session draft when the member draft is discarded', () => {
      const local = memory()
      const session = memory()
      const own = { ...stored, tabId: 'old-tab' }
      storeDraft(local, key, own)
      storeDraft(session, sessionKey, legacy)
      dropShownDraft(local, key, own, 'a')
      expect(loadDraft(local, key)).toBeNull()
      expect(loadDraft(session, sessionKey)).toEqual(legacy)

      const other = draftKey('m1', { pageId: 'p2' })
      storeDraft(local, other, own)
      storeDraft(session, sessionKey, legacy)
      claimSessionDraft({ storage: local, key }, { storage: session, key: sessionKey }, 'a', now)
      expect(loadDraft(local, other)).toEqual(own)
    })

    // #273 re-review: typed while the notice was up, then the old one claimed.
    it('restores nothing over a draft this tab wrote under the same key, and keeps both', () => {
      const local = memory()
      const session = memory()
      storeDraft(session, sessionKey, legacy)
      expect(findDrafts({ storage: local, key }, { storage: session, key: sessionKey })).toEqual({ offer: null, unclaimed: true })
      // The person types in this tab: its own draft is kept under the member's key.
      const typed = { ...stored, draft: { ...stored.draft, content: 'typed just now' }, tabId: 'a' }
      storeDraft(local, key, typed)
      expect(claimSessionDraft({ storage: local, key }, { storage: session, key: sessionKey }, 'a', now)).toBe('occupied')
      expect(loadDraft(local, key)).toEqual(typed)
      expect(loadDraft(session, sessionKey)).toEqual(legacy)
      // Once the new one is saved (its draft dropped), the old one can be claimed.
      dropOwnDraft(local, key, 'a')
      expect(keptOf(claimSessionDraft({ storage: local, key }, { storage: session, key: sessionKey }, 'a', now))).toBe(true)
      expect(loadDraft(session, sessionKey)).toBeNull()
    })

    // #273 re-review: only the comments chosen to resolve changed, nothing else.
    it('counts comments chosen to resolve as unsaved work, and restores nothing over them', () => {
      expect(hasUnsavedWork({ dirty: false, pendingFiles: 0, resolves: [] })).toBe(false)
      expect(hasUnsavedWork({ dirty: false, pendingFiles: 0, resolves: ['c#1'] })).toBe(true)
      expect(hasUnsavedWork({ dirty: false, pendingFiles: 2, resolves: [] })).toBe(true)
      expect(hasUnsavedWork({ dirty: true, pendingFiles: 0, resolves: [] })).toBe(true)
      const local = memory()
      const session = memory()
      storeDraft(session, sessionKey, legacy)
      const busy = hasUnsavedWork({ dirty: false, pendingFiles: 0, resolves: ['c#1'] })
      expect(claimSessionDraft({ storage: local, key }, { storage: session, key: sessionKey }, 'a', now, busy)).toBe('occupied')
      expect(local.map.size).toBe(0)
      expect(loadDraft(session, sessionKey)).toEqual(legacy)
    })

    it('restores nothing while the editor holds changes not yet kept, and keeps the session copy', () => {
      const local = memory()
      const session = memory()
      storeDraft(session, sessionKey, legacy)
      // The keep failed, say: nothing under the member's key, but the editor is not clean.
      expect(claimSessionDraft({ storage: local, key }, { storage: session, key: sessionKey }, 'a', now, true)).toBe('occupied')
      expect(local.map.size).toBe(0)
      expect(loadDraft(session, sessionKey)).toEqual(legacy)
    })

    it('is this tab\'s to write and drop only when this tab wrote it', () => {
      expect(ownsDraft(null, 'a')).toBe(true)
      expect(ownsDraft({ ...stored, tabId: 'a' }, 'a')).toBe(true)
      expect(ownsDraft({ ...stored, tabId: 'b' }, 'a')).toBe(false)
      // A draft naming no tab is not taken to be this one's.
      expect(ownsDraft(stored, 'a')).toBe(false)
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

    it('discards the draft that was shown, and not one another tab wrote since', () => {
      const local = memory()
      const shown = { ...stored, tabId: 'b' }
      storeDraft(local, key, shown)
      dropShownDraft(local, key, shown, 'a')
      expect(loadDraft(local, key)).toBeNull()

      storeDraft(local, key, shown)
      const since = { ...shown, savedAt: '2026-11-12T00:00:00.000Z', draft: { ...opened, content: 'typed since' } }
      storeDraft(local, key, since)
      dropShownDraft(local, key, shown, 'a')
      expect(loadDraft(local, key)).toEqual(since)
    })

    it('lists this member\'s drafts, newest first, and nobody else\'s', () => {
      const local = memory()
      storeDraft(local, draftKey('m1', { pageId: 'p1' }), { ...stored, savedAt: '2026-11-01T00:00:00.000Z' })
      storeDraft(local, draftKey('m1', { type: 'issue', title: 'Plan' }), {
        ...stored,
        openedRevisionId: null,
        draft: { ...opened, type: 'issue', title: 'Plan' },
        savedAt: '2026-11-02T00:00:00.000Z',
      })
      storeDraft(local, draftKey('m2', { pageId: 'p1' }), stored)
      storeDraft(local, draftKey('m12', { pageId: 'p1' }), stored)
      local.setItem(draftKey('m1', { pageId: 'junk' }), '{')
      local.setItem('unrelated', 'x')
      const expected = [
        {
          key: draftKey('m1', { type: 'issue', title: 'Plan' }),
          kind: 'new',
          type: 'issue',
          title: 'Plan',
          savedAt: '2026-11-02T00:00:00.000Z',
        },
        { key: draftKey('m1', { pageId: 'p1' }), kind: 'page', type: 'document', title: 'Design', savedAt: '2026-11-01T00:00:00.000Z' },
      ]
      expect(memberDrafts(local.map, 'm1')).toEqual(expected)
      expect(listDrafts(local, 'm1')).toEqual(expected)
      expect(listDrafts(undefined, 'm1')).toEqual([])
    })

    it('keeps a draft after a full storage once another is discarded to make room', () => {
      const local = memory()
      let room = 1
      const tight: DraftStorage = {
        ...local,
        getItem: (one) => local.getItem(one),
        removeItem: (one) => {
          if (local.map.has(one)) room += 1
          local.removeItem(one)
        },
        key: (index) => local.key(index),
        get length() {
          return local.length
        },
        setItem: (one, value) => {
          if (!local.map.has(one) && room === 0) throw new Error('quota')
          if (!local.map.has(one)) room -= 1
          local.setItem(one, value)
        },
      }
      const other = draftKey('m1', { pageId: 'p2' })
      expect(storeDraft(tight, other, stored)).toBe(true)
      expect(storeDraft(tight, key, { ...stored, tabId: 'a' })).toBe(false)
      expect(listDrafts(tight, 'm1').map((one) => one.key)).toEqual([other])
      dropDraft(tight, other)
      expect(storeDraft(tight, key, { ...stored, tabId: 'a' })).toBe(true)
    })

    it('names the files a restored draft links but no longer has', () => {
      const local = memory()
      const withFiles = { ...stored, draft: { ...opened, content: 'see ![a.png](alayashiki-file:local-1) and [b](alayashiki-file:f1)' } }
      storeDraft(local, key, withFiles)
      const found = findDrafts({ storage: local, key }, { storage: memory(), key: sessionKey })
      // Reopened, the screen holds no files: the placeholder is flagged, the uploaded file is not.
      expect(lostPlaceholders(found.offer!.draft.content, new Map()).map((one) => one.localId)).toEqual(['local-1'])
      expect(lostPlaceholders(stored.draft.content, new Map())).toEqual([])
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

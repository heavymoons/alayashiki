import { describe, expect, it } from 'vitest'

import {
  LATELY_KINDS,
  MAX_CONTEXT_ANCHORS,
  MAX_TAGS_PER_OBJECT,
  MAX_TRANSACT_ACTIONS,
  MAX_WORKSPACE_DESCRIPTION_BYTES,
} from './constants'
import {
  LATELY_READ_WITH,
  latelyAffordable,
  latelyDeadline,
  latelyReachesCaller,
  wantsLately,
  MAX_PROJECT_SCOPE,
  belongsInLately,
  carriesLately,
  packLately,
  packPageLately,
  pageBelongsInLately,
  PAGE_FIELDS_CARRYING_LATELY,
  withoutLately,
  withLatelyMissing,
  LATELY_MISSING_NOT_READ,
  LATELY_MISSING_READ_WITH,
  descriptionBytes,
  descriptionOversize,
  scopeUnshowable,
  memberCountPhrase,
  membersContradictPurpose,
  addressedTo,
  attributedActor,
  attributedAgent,
  captureDecided,
  captureLines,
  captureProjectTag,
  CRITERIA_CLOSE,
  CRITERIA_OPEN,
  UNTIL_CLOSE,
  UNTIL_OPEN,
  bodyWithCriteria,
  bodyWithUntil,
  criteriaIn,
  untilIn,
  untouchedForDays,
  FINDING_WRITE_OVERHEAD,
  findingIndexCost,
  isCalendarDay,
  readLegacyDueAt,
  storedDueAt,
  validateDueAt,
  findingIndexFits,
  findingKeysOf,
  findingsToSupersede,
  transactionBudgetRefusal,
  finishedTags,
  localeFromAcceptLanguage,
  mergedTaskFacet,
  normalizeProjectScope,
  openCursor,
  placementAdvice,
  scopeFromForm,
  sealCursor,
  uploadMatchesDeclaration,
  validateFinding,
  validateLocale,
  taskStatusEditable,
  titleMergeKey,
  titleSearchKinds,
  titleSearchPrefix,
  validateCompletes,
  validateWorkspaceDescription,
  vocabularySignals,
  workLogTag,
} from './decisions'
import { FINDING_HOLDS, WORKSPACE_PURPOSES } from './constants'
import { finishedByTag } from './keys'

const cognito = { sub: 'member-1' }
const iam = { userArn: 'arn:aws:sts::1:assumed-role/mcp' }

describe('attribution', () => {
  it('records a signed-in caller as the web UI whatever it claims', () => {
    // An argument from a browser is a claim about somebody else's identity.
    expect(attributedAgent(cognito, 'totally-not-a-browser')).toBe('web')
    expect(attributedActor(cognito, 'somebody-else')).toBe('member-1')
  })

  it('lets the MCP handler name the agent and actor it verified', () => {
    expect(attributedAgent(iam, 'claude-code')).toBe('claude-code')
    expect(attributedActor(iam, 'member-2')).toBe('member-2')
  })

  it('refuses a caller that is neither', () => {
    expect(attributedActor(null, 'member-2')).toBeNull()
    expect(attributedActor(iam, undefined)).toBeNull()
  })
})

describe('mergedTaskFacet', () => {
  const done = { status: 'done', dueAt: '2026-09-01T00:00:00.000Z', priority: 2 }

  it('keeps what an update did not mention', () => {
    // Editing a title used to send a finished task back to todo.
    expect(mergedTaskFacet(done, { })).toEqual({
      status: 'done',
      dueAt: '2026-09-01T00:00:00.000Z',
      priority: 2,
    })
  })

  it('applies what it did', () => {
    expect(mergedTaskFacet(done, { status: 'next' }).status).toBe('next')
  })

  it('defaults only when there is nothing to keep', () => {
    // Capture first, decide later: an unstated status is an inbox item.
    expect(mergedTaskFacet(undefined, {}).status).toBe('inbox')
    expect(mergedTaskFacet(undefined, {}).dueAt).toBeUndefined()
  })
})

describe('findingsToSupersede', () => {
  const candidates = [
    { status: 'current', tags: ['repo:x', 'type:plan', 'subject:rollout'] },
    { status: 'current', tags: ['repo:x', 'url:y', 'type:plan', 'subject:rollout'] },
    { status: 'current', tags: ['repo:x', 'url:y', 'type:plan', 'subject:naming'] },
    { status: 'superseded', tags: ['repo:x', 'url:y', 'type:plan', 'subject:rollout'] },
  ]

  it('retires only what covers every anchor', () => {
    // A finding about one anchor is not replaced by one about two.
    const { superseded } = findingsToSupersede(candidates, ['repo:x', 'url:y'], 'rollout')
    expect(superseded).toHaveLength(1)
    expect(superseded[0]?.tags).toContain('url:y')
  })

  it('leaves a different subject alone under the same anchors', () => {
    // The fault this replaced: one decision about a project retired another
    // decision about the same project, which was about something else.
    const { superseded } = findingsToSupersede(candidates, ['repo:x', 'url:y'], 'naming')
    expect(superseded).toHaveLength(1)
    expect(superseded[0]?.tags).toContain('subject:naming')
  })

  it('never retires something already retired', () => {
    const { superseded } = findingsToSupersede(candidates, ['repo:x'], 'rollout')
    expect(superseded.every((f) => f.status === 'current')).toBe(true)
  })

  it('normalises the subject the same way the tag was written', () => {
    const { superseded } = findingsToSupersede(candidates, ['repo:x', 'url:y'], '  Rollout ')
    expect(superseded).toHaveLength(1)
  })

  it('will not guess about findings that predate subjects', () => {
    const older = [{ status: 'current', tags: ['repo:x', 'type:plan'] }]
    const { superseded, unclaimed } = findingsToSupersede(older, ['repo:x'], 'rollout')
    // Retiring it would be guessing at what it was about, which is the fault.
    expect(superseded).toHaveLength(0)
    expect(unclaimed).toHaveLength(1)
  })
})

describe('uploadMatchesDeclaration', () => {
  const declared = { size: 10, checksumSha256: 'abc=' }

  it('accepts bytes that match', () => {
    expect(
      uploadMatchesDeclaration({ ContentLength: 10, ChecksumSHA256: 'abc=', VersionId: 'v1' }, declared),
    ).toEqual({ ok: true })
  })

  it('refuses bytes that carry a Content-Encoding', () => {
    // A presigned PUT signs the checksum, the length and the content type; a
    // `content-encoding` added beside them is stored anyway and copied to the
    // committed key. S3 then reports the stored length while handing a decoding
    // client something else, so a few kilobytes become as much memory as the
    // uploader arranged — and the recorded size stops meaning anything.
    const result = uploadMatchesDeclaration(
      { ContentLength: 10, ChecksumSHA256: 'abc=', VersionId: 'v1', ContentEncoding: 'gzip' },
      declared,
    )
    expect(result).toEqual({ ok: false, reason: expect.stringContaining('Content-Encoding: gzip') })
  })

  it('fails closed when S3 returned no checksum', () => {
    // "Absent" is the case the declared checksum exists to catch, not a pass.
    const result = uploadMatchesDeclaration({ ContentLength: 10, VersionId: 'v1' }, declared)
    expect(result.ok).toBe(false)
  })

  it('refuses a mismatched checksum or size', () => {
    expect(
      uploadMatchesDeclaration({ ContentLength: 10, ChecksumSHA256: 'zzz=', VersionId: 'v1' }, declared).ok,
    ).toBe(false)
    expect(
      uploadMatchesDeclaration({ ContentLength: 11, ChecksumSHA256: 'abc=', VersionId: 'v1' }, declared).ok,
    ).toBe(false)
  })

  it('refuses to commit without a version', () => {
    // Without versioning, a key does not identify bytes.
    expect(uploadMatchesDeclaration({ ContentLength: 10, ChecksumSHA256: 'abc=' }, declared).ok).toBe(false)
  })
})

describe('validateFinding', () => {
  it('requires a durable type', () => {
    expect(validateFinding('progress', ['repo:x']).ok).toBe(false)
    expect(validateFinding('plan', ['repo:x']).ok).toBe(true)
  })

  it('takes every type that says what is true now', async () => {
    const { DURABLE_TYPES } = await import('./constants')
    // Read from the constant rather than listed here: a type the vocabulary
    // gains is one `suggest_tags` starts recommending, and a door that refused
    // it would be the mismatch this list exists to close.
    for (const type of DURABLE_TYPES) {
      expect(validateFinding(type, ['repo:x']), type).toEqual({ ok: true })
    }
  })

  it('sends the one event type to the door that appends rather than retires', async () => {
    const { EVENT_TYPE } = await import('./constants')
    const refusal = validateFinding(EVENT_TYPE, ['repo:x'])
    expect(refusal.ok).toBe(false)
    // Naming the other door is the whole of it. `suggest_tags` recommends
    // `progress`, so an agent arrives here having been told to use it, and a
    // refusal that only listed ten other types would read as the vocabulary
    // disagreeing with itself instead of as a fork in the road.
    expect(refusal.ok ? '' : refusal.reason).toContain('record_progress')
  })

  it('requires an anchor, because nothing could find it otherwise', () => {
    expect(validateFinding('plan', []).ok).toBe(false)
  })

  it('requires the anchor to say where the work is', () => {
    // The message has always promised these three namespaces. They are what the
    // finding index is partitioned by, so anything else would carry no row for
    // that anchor and be neither found nor retired.
    expect(validateFinding('plan', ['topic:rollout']).ok).toBe(false)
    expect(validateFinding('plan', ['url:example.com/a']).ok).toBe(true)
    expect(validateFinding('plan', ['project:alayashiki']).ok).toBe(true)
  })

  it('refuses more anchors than a retirement will read', () => {
    const many = Array.from({ length: MAX_CONTEXT_ANCHORS + 1 }, (_, i) => `repo:${i}`)
    expect(validateFinding('plan', many).ok).toBe(false)
    expect(validateFinding('plan', many.slice(0, MAX_CONTEXT_ANCHORS)).ok).toBe(true)
  })
})

describe('the type vocabularies and how they differ', () => {
  it('filters on the whole vocabulary and retires on all of it but the event', async () => {
    const { CONTEXT_TYPES, DURABLE_TYPES, EVENT_TYPE, TYPES } = await import('./constants')

    // Asking is not the same as retiring, and the difference is exactly one
    // type. Derived rather than written out, so neither can drift from the
    // vocabulary `suggest_tags` recommends from.
    expect([...CONTEXT_TYPES]).toEqual([...TYPES])
    expect([...DURABLE_TYPES]).toEqual(TYPES.filter((type) => type !== EVENT_TYPE))
    expect([...DURABLE_TYPES]).not.toContain(EVENT_TYPE)
    expect([...CONTEXT_TYPES]).toContain(EVENT_TYPE)
  })

  it('leaves a work log out of the index whatever else its tags say', async () => {
    const { findingKeysOf } = await import('./decisions')
    // What `appendToLog` writes, plus the one tag it does not: a log carrying
    // `status:current` as well would be a record claiming to be the current
    // one about its project, and the next entry would retire the thread it is
    // part of. The gate is the status, and the type being undurable is the
    // second lock on the same door.
    expect(findingKeysOf('note', ['project:alayashiki', 'type:progress', 'agent:a'])).toEqual([])
    expect(
      findingKeysOf('note', ['project:alayashiki', 'type:progress', 'status:current']),
    ).toEqual([])
  })
})

describe('what indexing an object would cost', () => {
  it('counts the heaviest write about it, not the lightest', () => {
    // A retirement: the revision, the object, the body action, every tag row
    // rewritten, plus the two it adds and the one it drops.
    expect(findingIndexCost(10, 3)).toBe(MAX_TAGS_PER_OBJECT + 3 + FINDING_WRITE_OVERHEAD)
  })

  it('bounds by what an object may become rather than by what it is', () => {
    // A note indexed while it carries eight tags may be edited up to forty
    // afterwards, and that edit is the write that would not fit — after the
    // rows are already there and every way out is a write of the same size.
    expect(findingIndexCost(8, 20)).toBe(findingIndexCost(MAX_TAGS_PER_OBJECT, 20))
  })

  it('fits exactly at the limit and not one row past it', () => {
    const room = MAX_TRANSACT_ACTIONS - MAX_TAGS_PER_OBJECT - FINDING_WRITE_OVERHEAD
    expect(findingIndexCost(MAX_TAGS_PER_OBJECT, room)).toBe(MAX_TRANSACT_ACTIONS)
    expect(findingIndexFits(MAX_TAGS_PER_OBJECT, room)).toBe(true)
    expect(findingIndexFits(MAX_TAGS_PER_OBJECT, room + 1)).toBe(false)
  })

  it('refuses the note the old rules allowed', () => {
    // Twenty anchors and four durable types, plus subject, status and the
    // participant tag: eighty rows, and a delete of a hundred and ten actions.
    expect(findingIndexFits(27, 80)).toBe(false)
    expect(findingIndexCost(27, 80)).toBeGreaterThan(MAX_TRANSACT_ACTIONS)
    // Five anchors of one type is what a conformant finding costs, and there is
    // room to spare.
    expect(findingIndexFits(27, 5)).toBe(true)
  })

  it('says what to do rather than repeating the limit', () => {
    expect(transactionBudgetRefusal({ actions: 100, doing: 'delete', tags: 27, rows: 80 })).toBe(null)
    const refusal = transactionBudgetRefusal({ actions: 110, doing: 'delete', tags: 27, rows: 80 })
    expect(refusal).toContain('delete')
    expect(refusal).toContain('27 tags')
    expect(refusal).toContain('80 finding index rows')
    expect(refusal).toContain('110 actions')
    expect(refusal).toContain('fewer anchors')
  })
})

describe('findingKeysOf', () => {
  const finding = ['repo:x', 'url:y', 'type:research', 'status:current', 'subject:rollout']

  it('names one row per anchor, which is what makes the intersection the rule', () => {
    expect(findingKeysOf('note', finding)).toEqual([
      { anchor: 'repo:x', type: 'research', subject: 'rollout' },
      { anchor: 'url:y', type: 'research', subject: 'rollout' },
    ])
  })

  it('claims nothing for what is not a current finding', () => {
    // A task filed under a type is somebody filing a task.
    expect(findingKeysOf('task', finding)).toEqual([])
    // Superseded is exactly what this table must not say is current.
    expect(findingKeysOf('note', finding.map((t) => (t === 'status:current' ? 'status:superseded' : t)))).toEqual([])
    // A log entry is not a finding.
    expect(findingKeysOf('note', ['repo:x', 'type:progress', 'status:current'])).toEqual([])
    // And a finding nothing is filed under could not be found again anyway.
    expect(findingKeysOf('note', ['type:research', 'status:current', 'subject:rollout'])).toEqual([])
  })

  it('files a finding with no subject under the empty one rather than leaving it out', () => {
    // Those predate the field, are never retired automatically, and are named
    // back to the caller instead — which needs somewhere to read them from.
    expect(findingKeysOf('note', ['repo:x', 'type:decision', 'status:current'])).toEqual([
      { anchor: 'repo:x', type: 'decision', subject: '' },
    ])
  })

  it('picks the same subject whatever order the tags arrive in', () => {
    const tags = ['repo:x', 'type:research', 'status:current', 'subject:b', 'subject:a']
    expect(findingKeysOf('note', tags)).toEqual(findingKeysOf('note', [...tags].reverse()))
  })
})

describe('rate limiting', () => {
  it('groups a minute together and separates the next', async () => {
    const { rateWindowOf, secondsUntilNextWindow } = await import('./ratelimit')
    const early = new Date('2026-08-29T13:04:01.000Z')
    const late = new Date('2026-08-29T13:04:59.000Z')
    const next = new Date('2026-08-29T13:05:00.000Z')

    expect(rateWindowOf(early)).toBe(rateWindowOf(late))
    expect(rateWindowOf(next)).not.toBe(rateWindowOf(late))
    // What a caller is told to wait: the rest of this window, not a guess.
    expect(secondsUntilNextWindow(late)).toBe(1)
    expect(secondsUntilNextWindow(early)).toBe(59)
  })
})

describe('task states and holding', () => {
  it('accepts the GTD vocabulary and nothing else', async () => {
    const { isTaskStatus } = await import('./decisions')
    for (const status of ['inbox', 'next', 'waiting', 'scheduled', 'someday', 'done']) {
      expect(isTaskStatus(status)).toBe(true)
    }
    // The values that were there before any of this was decided.
    expect(isTaskStatus('todo')).toBe(false)
    expect(isTaskStatus('doing')).toBe(false)
  })

  it('captures into the inbox when nobody has said what it is', async () => {
    const { mergedTaskFacet } = await import('./decisions')
    expect(mergedTaskFacet(undefined, {}).status).toBe('inbox')
  })

  it('reads who holds a task from the addressing tags', async () => {
    const { holdersOf } = await import('./decisions')
    // Two holders is a real state; a single field could not have said it.
    expect(holdersOf(['user:a', 'user:b', 'userId:c', 'project:x'])).toEqual(['a', 'b'])
    expect(holdersOf(['project:x'])).toEqual([])
  })

  it('lets an agent take only what was offered to agents and is unheld', async () => {
    const { claimableByAgent } = await import('./decisions')
    const claim = (status: string, tags: string[]) =>
      claimableByAgent({ status, tags, memberId: 'me' })
    expect(claim('next', ['context:agent']).ok).toBe(true)
    expect(claim('next', ['context:agent', 'user:me']).ok).toBe(true)
    expect(claim('next', ['context:agent', 'user:someone-else']).ok).toBe(false)
    // Silence is not consent: an untagged task is one a person wrote for themselves.
    expect(claim('next', ['project:x']).ok).toBe(false)
  })

  it('refuses a task in any state but next, which is where deciding has happened', async () => {
    const { claimableByAgent } = await import('./decisions')
    const claim = (status: string) =>
      claimableByAgent({ status, tags: ['context:agent'], memberId: 'me' })

    // The hole this closes: the guard read the tags and never the status, so a
    // captured line tagged for agents could be taken straight out of inbox —
    // with nobody having said what it is or what would finish it — and one put
    // off to scheduled or someday could be taken as though it were now.
    expect(claim('inbox').ok).toBe(false)
    expect(claim('scheduled').ok).toBe(false)
    expect(claim('someday').ok).toBe(false)
    expect(claim('waiting').ok).toBe(false)
    expect(claim('done').ok).toBe(false)
    expect(claim('next').ok).toBe(true)
  })

  it('says which of the refusals it is, in words the caller can act on', async () => {
    const { claimableByAgent } = await import('./decisions')
    const reason = (status: string, tags: string[]) => {
      const answer = claimableByAgent({ status, tags, memberId: 'me' })
      return answer.ok ? '' : answer.reason
    }
    // Four different things to do about it: clarify it, leave it alone, wait
    // for its date, or talk to whoever has it.
    expect(reason('inbox', ['context:agent'])).toContain('clarify_task')
    expect(reason('next', ['repo:x'])).toContain('context:agent')
    expect(reason('someday', ['context:agent'])).toContain('someday')
    expect(reason('next', ['context:agent', 'user:you'])).toContain('you')
  })
})

describe('a task offered to agents without saying what would finish it', () => {
  const offer = async (status: string, tags: string[], body = '') => {
    const { OFFER_EXITS, offerNeedsCriteria } = await import('./decisions')
    return offerNeedsCriteria({ status, tags, body }, OFFER_EXITS.creating)
  }

  const withCriteria = async (status: string, tags: string[]) => {
    const { CRITERIA_CLOSE, CRITERIA_OPEN } = await import('./decisions')
    return offer(status, tags, `${CRITERIA_OPEN}\nthe suite is green\n${CRITERIA_CLOSE}`)
  }

  it('is refused at next, which is the whole of what claim_task can take', async () => {
    expect((await offer('next', ['context:agent'])).ok).toBe(false)
  })

  it('is taken at next once the body says it', async () => {
    // Which is what makes this a rule about the task rather than about the
    // call: the same state passes or fails on what the body carries.
    expect((await withCriteria('next', ['context:agent'])).ok).toBe(true)
  })

  it('leaves every state nobody can take alone, tag or no tag', async () => {
    /*
     * The rule is exactly the takeable set and not one state wider.
     *
     * `inbox` is a captured line rather than an offer. `waiting`, `scheduled`
     * and `someday` are nobody's to take, and the only route out of them into
     * `next` is clarify_task, which writes the criteria itself. `done` is over.
     * Holding those to the rule bought nothing and would have refused to close
     * or park a task written before any of this — stopping whoever is tidying
     * up rather than whoever is taking work nobody defined.
     */
    for (const status of ['inbox', 'waiting', 'scheduled', 'someday', 'done']) {
      expect((await offer(status, ['context:agent', 'repo:x'])).ok, status).toBe(true)
    }
  })

  it('leaves a task nobody offered alone, next included', async () => {
    // Decided by its author, judged finished by its author. Nothing here is
    // about tasks in general; it is about the ones somebody else may take.
    for (const status of ['inbox', 'next', 'waiting', 'scheduled', 'someday', 'done']) {
      expect((await offer(status, ['repo:x', 'project:y'])).ok, status).toBe(true)
    }
  })

  it('counts a body whose markers do not parse as saying nothing', async () => {
    const { CRITERIA_OPEN } = await import('./decisions')
    // Half a block states no condition. Reading it as one would let a broken
    // body stand in for an agreement nobody made.
    expect((await offer('next', ['context:agent'], `${CRITERIA_OPEN}\nthe suite is green`)).ok).toBe(
      false,
    )
  })

  it('counts an empty block as saying nothing either', async () => {
    const { CRITERIA_CLOSE, CRITERIA_OPEN } = await import('./decisions')
    expect(
      (await offer('next', ['context:agent'], `${CRITERIA_OPEN}\n\n${CRITERIA_CLOSE}`)).ok,
    ).toBe(false)
  })

  it('names the route that exists rather than asking for criteria it cannot take', async () => {
    const answer = await offer('next', ['context:agent'])
    const reason = answer.ok ? '' : answer.reason
    // Both ways out, and neither of them "add criteria here": there is no
    // argument creation would have carried them in.
    expect(reason).toContain('clarify_task')
    expect(reason).toContain('context:agent')
    expect(reason).toContain('inbox')
    // The state it is about, so a caller reading the message knows which call
    // of several was the one refused.
    expect(reason).toContain('next')
  })

  it('gives every write path a way out that path actually has', async () => {
    const { OFFER_EXITS, offerNeedsCriteria } = await import('./decisions')
    // The enumeration, so that a route added without an exit is a failure here
    // rather than a refusal naming something the caller cannot do.
    expect(Object.keys(OFFER_EXITS).sort()).toEqual([
      'capturing',
      'creating',
      'editing',
      'renaming',
      'transitioning',
    ])
    for (const [route, exit] of Object.entries(OFFER_EXITS)) {
      const answer = offerNeedsCriteria({ status: 'next', tags: ['context:agent'], body: '' }, exit)
      const reason = answer.ok ? '' : answer.reason
      expect(reason, route).toContain(exit)
      /*
       * Every one of them names something the caller can do about it instead,
       * and for four of the five that is `clarify_task`: the call that writes
       * the criteria without disturbing anything else.
       *
       * `capture` is the fifth and the exception, because it is the one route
       * that carries the criteria and the offer as arguments of the same call.
       * Telling it to go away and clarify would be naming a second call where
       * the first one could have answered — which is the whole fault this
       * route was added to fix — so its way out is inside the call it is
       * already making.
       */
      expect(exit, route).toContain(route === 'capturing' ? 'forAgent' : 'clarify_task')
    }
  })
})

describe('what find_context is being asked for', () => {
  it('answers about findings and tasks together when neither is named', async () => {
    const { contextKinds } = await import('./decisions')
    // Where this ends up. Asking an agent to opt in to tasks is asking it to
    // know they exist, which is why they went unused.
    expect(contextKinds(undefined, undefined, true)).toEqual(['note', 'task'])
  })

  it('answers about notes alone while the mixed default is being held back', async () => {
    const { contextKinds } = await import('./decisions')
    // Held back for hooks installed before tasks were answerable, which omit
    // `kinds` and would print tasks as findings. See
    // NOTES_ONLY_BELOW_HOOK_VERSION for when it ends.
    expect(contextKinds(undefined, undefined, false)).toEqual(['note'])
  })

  it('keeps a caller that named types to notes alone, either way', async () => {
    const { contextKinds } = await import('./decisions')
    // The compatibility case, and nothing to do with the one above: those
    // callers asked for findings of a type, and a task has no type to match.
    for (const mixed of [true, false]) {
      expect(contextKinds(undefined, ['plan'], mixed)).toEqual(['note'])
      expect(contextKinds(null, ['research', 'review'], mixed)).toEqual(['note'])
    }
  })

  it('takes an explicit kinds over anything else, either way', async () => {
    const { contextKinds } = await import('./decisions')
    // The current hook, the search screen and any agent following the tool
    // description all name it, which is what keeps them out of the transition.
    for (const mixed of [true, false]) {
      expect(contextKinds(['task'], ['plan'], mixed)).toEqual(['task'])
      expect(contextKinds(['task', 'note'], undefined, mixed)).toEqual(['note', 'task'])
    }
  })

  it('answers about files, and only to a caller that named them', async () => {
    const { contextKinds } = await import('./decisions')
    expect(contextKinds(['file'], undefined, true)).toEqual(['file'])
    expect(contextKinds(['note', 'file'], undefined, true)).toEqual(['note', 'file'])
    // Named by nobody, answered to nobody. The session hook's ten lines are for
    // the findings, and a workspace full of files would spend them on files for
    // every caller that said nothing at all.
    for (const mixed of [true, false]) {
      expect(contextKinds(undefined, undefined, mixed)).not.toContain('file')
      expect(contextKinds(undefined, ['plan'], mixed)).not.toContain('file')
    }
  })

  it('refuses a kind it cannot answer about', async () => {
    const { contextKinds } = await import('./decisions')
    // A directory is a real kind of object and not one of these; answering it
    // with nothing would look like an empty workspace.
    expect(() => contextKinds(['directory'], undefined, true)).toThrow(/note, task, file/)
  })

  it('narrows to nothing when no type was named', async () => {
    const { contextTypes } = await import('./decisions')
    // Not the durable four, which is what used to be substituted here: a note
    // carrying no `type:` tag matched none of them, so nothing could ask for
    // one and an empty answer could not be read as an empty anchor.
    expect(contextTypes(undefined)).toEqual([])
    expect(contextTypes(null)).toEqual([])
    expect(contextTypes([])).toEqual([])
  })

  it('narrows to the types a caller did name, from the whole vocabulary', async () => {
    const { contextTypes } = await import('./decisions')
    const { TYPES } = await import('./constants')
    expect(contextTypes(['plan'])).toEqual(['plan'])
    // The types `suggest_tags` recommends and `find_context` could not filter
    // on until now, which is the mismatch this widening closes.
    // In the vocabulary's order rather than the caller's, as `contextKinds`
    // does with kinds: the filter is a set, and a caller's order says nothing.
    expect(contextTypes(['incident', 'runbook'])).toEqual(['runbook', 'incident'])
    // Every one of them, read from the constant: a type the vocabulary gains
    // must be askable here without anybody widening a list written by hand.
    expect(contextTypes([...TYPES]).sort()).toEqual([...TYPES].sort())
  })

  it('refuses a type it cannot filter on', async () => {
    const { contextTypes } = await import('./decisions')
    // Ignoring it would answer with the types it recognised and look like a
    // complete answer; dropping all of them would answer with nothing and look
    // like an empty workspace. Neither is something a caller can tell.
    expect(() => contextTypes(['postmortem'])).toThrow(/postmortem/)
    expect(() => contextTypes(['plan', 'nonsense'])).toThrow(/types must be drawn from/)
  })

  it('is the default that decides this, not the whole of what is answerable', async () => {
    const { CONTEXT_DEFAULT_KINDS, CONTEXT_KINDS } = await import('./constants')
    // The two are separate constants precisely because a kind becoming
    // answerable must not put it in front of a caller that asked for nothing.
    expect([...CONTEXT_DEFAULT_KINDS]).not.toEqual([...CONTEXT_KINDS])
  })
})

describe('what belongs in a find_context answer', () => {
  const finding = { kind: 'note', tags: ['repo:x', 'type:plan'] }
  const untyped = { kind: 'note', tags: ['repo:x'] }
  const task = { kind: 'task', tags: ['repo:x', 'context:agent'] }
  const file = { kind: 'file', tags: ['repo:x', 'type:plan'] }
  const untypedFile = { kind: 'file', tags: ['repo:x'] }

  it('applies types to notes and to nothing else', async () => {
    const { matchesContext } = await import('./decisions')
    expect(matchesContext(finding, ['note'], ['plan'])).toBe(true)
    expect(matchesContext(finding, ['note'], ['research'])).toBe(false)
    expect(matchesContext(untyped, ['note'], ['plan'])).toBe(false)
  })

  it('filters on nothing when no type was narrowed to', async () => {
    const { matchesContext } = await import('./decisions')
    // Including the note that carries no type at all, which is the one an
    // anchor could not reach before: there was no type to name that would
    // match it, so it was recorded and then invisible.
    expect(matchesContext(untyped, ['note'], [])).toBe(true)
    expect(matchesContext(finding, ['note'], [])).toBe(true)
    // A work log is reached the same way — and by naming its type, which is
    // how an agent reads the findings without the log among them.
    const log = { kind: 'note', tags: ['project:alayashiki', 'type:progress'] }
    expect(matchesContext(log, ['note'], [])).toBe(true)
    expect(matchesContext(log, ['note'], ['progress'])).toBe(true)
    expect(matchesContext(log, ['note'], ['plan'])).toBe(false)
  })

  it('returns tasks whether or not types were narrowed', async () => {
    const { matchesContext } = await import('./decisions')
    // A task carries no `type:` tag, so the finding filter would have excluded
    // every one of them had it been applied here too.
    expect(matchesContext(task, ['task'], ['plan'])).toBe(true)
    expect(matchesContext(task, ['task'], [])).toBe(true)
  })

  it('leaves tasks out when only notes were asked for', async () => {
    const { matchesContext } = await import('./decisions')
    expect(matchesContext(task, ['note'], ['plan'])).toBe(false)
  })

  it('leaves files out unless they were asked for', async () => {
    const { matchesContext } = await import('./decisions')
    expect(matchesContext(file, ['note', 'task'], ['plan'])).toBe(false)
    expect(matchesContext(file, ['file'], ['plan'])).toBe(true)
  })

  it('does not apply types to files', async () => {
    const { matchesContext } = await import('./decisions')
    // A file carries no `type:` tag — the one above has one only because a
    // caller may tag anything — so a filter applied to files as well as notes
    // would leave every real file out of an answer that named types.
    expect(matchesContext(untypedFile, ['file'], ['plan'])).toBe(true)
    expect(matchesContext(untypedFile, ['file'], [])).toBe(true)
  })
})

describe('how much of a page each kind may have', () => {
  it('gives the whole limit to the notes and tasks, and ends the page on them', async () => {
    const { contextQuota } = await import('./decisions')

    expect(contextQuota(['note'], 20)).toEqual({
      notesAndTasks: 20,
      files: 0,
      endsOn: 'notesAndTasks',
    })
  })

  it('lets files ride along in a budget of their own', async () => {
    const { contextQuota } = await import('./decisions')
    const { MIXED_ANSWER_FILE_LIMIT } = await import('./constants')

    // The findings keep the whole limit: what a tag knows is the same whether
    // one file was uploaded under it or a thousand.
    expect(contextQuota(['note', 'task', 'file'], 20)).toEqual({
      notesAndTasks: 20,
      files: MIXED_ANSWER_FILE_LIMIT,
      endsOn: 'notesAndTasks',
    })
    // A caller that asked for two gets at most two files. The cap has an
    // effect only below five, and without it `limit: 1` would come back with
    // six rows.
    expect(contextQuota(['note', 'file'], 2).files).toBe(2)
  })

  it('lets a mixed page come to more than the limit, which is what the budget is for', async () => {
    const { contextQuota } = await import('./decisions')
    const { MIXED_ANSWER_FILE_LIMIT } = await import('./constants')
    const quota = contextQuota(['note', 'file'], 20)

    // The files are beside the limit, not inside it, so a mixed page really can
    // carry twenty findings and five files. Inside it, a stretch of files would
    // be spending exactly what the caller asked for the findings — which is the
    // thing this whole arrangement exists to stop.
    expect(quota.notesAndTasks + quota.files).toBe(20 + MIXED_ANSWER_FILE_LIMIT)
  })

  it('gives the whole limit to files when nothing else was asked for', async () => {
    const { contextQuota } = await import('./decisions')

    // The route that loses nothing: files take the limit and decide the end of
    // the page, so a cursor reaches every one of them.
    expect(contextQuota(['file'], 20)).toEqual({ notesAndTasks: 0, files: 20, endsOn: 'files' })
  })
})

describe('what a reader may do with a task it can see', () => {
  const availability = async (status: string, tags: string[]) => {
    const { taskAvailability } = await import('./decisions')
    return taskAvailability({ status, tags, memberId: 'me' })
  }

  it('calls an inbox task undecided whatever else is true of it', async () => {
    // Read before the offer: a captured line tagged for agents and addressed to
    // somebody still has nobody who decided what it is — and a captured line
    // with no routing at all is undecided rather than merely unoffered, which
    // is what tells a reader it wants a person and not that it is none of
    // their business.
    expect(await availability('inbox', ['context:agent', 'user:me'])).toBe('needsClarification')
    expect(await availability('inbox', ['repo:x'])).toBe('needsClarification')
  })

  it('does not offer what nobody offered', async () => {
    expect(await availability('next', ['repo:x'])).toBe('notOffered')
    // Unheld is not the same as offered. Silence is not consent.
    expect(await availability('next', [])).toBe('notOffered')
  })

  it('does not offer what is not actionable yet', async () => {
    for (const status of ['waiting', 'scheduled', 'someday']) {
      expect(await availability(status, ['context:agent'])).toBe('notNow')
    }
  })

  it('tells a caller among the holders that it already has it', async () => {
    // `user:` can name several people; being one of them is holding it.
    expect(await availability('next', ['context:agent', 'user:me', 'user:you'])).toBe('heldBySelf')
  })

  it('names somebody else\'s work as somebody else\'s', async () => {
    expect(await availability('next', ['context:agent', 'user:you'])).toBe('heldByOther')
  })

  it('invites a claim only when every condition holds', async () => {
    expect(await availability('next', ['context:agent'])).toBe('available')
  })
})

describe('addressedTo', () => {
  it('replaces the holder rather than adding a second one', () => {
    expect(addressedTo(['project:x', 'user:alice'], 'bob', true)).toEqual(['project:x', 'user:bob'])
  })

  it('releases the task when nobody is named', () => {
    expect(addressedTo(['project:x', 'user:alice'], undefined, true)).toEqual(['project:x'])
  })

  it('leaves the holder alone when the transition is not about holding', () => {
    expect(addressedTo(['user:alice'], undefined, false)).toEqual(['user:alice'])
  })

  it('does not duplicate an address the task already carries', () => {
    expect(addressedTo(['user:bob'], 'bob', true)).toEqual(['user:bob'])
  })
})

/**
 * The two things finishing says, which one namespace was saying badly.
 *
 * Releasing alone lost the record of who did the work; keeping the address left
 * the task in that member's owed list for good. Both are said here, in the one
 * place both paths to `done` go through.
 */
describe('finishedTags', () => {
  it('releases whoever held it and records who finished it', () => {
    expect(finishedTags(['project:x', 'user:alice'], 'alice')).toEqual([
      'project:x',
      finishedByTag('alice'),
    ])
  })

  it('signs the member who finished it, not the one who was holding it', () => {
    // Finishing somebody else's task is releasing theirs, not inheriting it.
    expect(finishedTags(['user:alice'], 'bob')).toEqual([finishedByTag('bob')])
  })

  it('does not write a second signature when it is applied twice', () => {
    const once = finishedTags(['project:x', 'user:alice'], 'alice')
    expect(finishedTags(once, 'alice')).toEqual(once)
  })

  it('leaves what the task is about alone', () => {
    expect(finishedTags(['repo:github.com/o/n', 'context:agent'], 'alice')).toEqual([
      'repo:github.com/o/n',
      'context:agent',
      finishedByTag('alice'),
    ])
  })

  it('signs with a namespace neither the owed list nor the offer can see', () => {
    // `user:` drives what a member owes, and `unheld` — the offer to agents —
    // is the absence of one. A signature that started with it would put every
    // finished task back into both.
    const signed = finishedTags([], 'alice')
    expect(signed.some((tag) => tag.startsWith('user:'))).toBe(false)
    expect(signed).toEqual([finishedByTag('alice')])
  })
})

describe('taskStatusEditable', () => {
  it('refuses to move a task out of done', () => {
    const moved = taskStatusEditable('done', 'next')
    expect(moved.ok).toBe(false)
    expect(moved.ok === false && moved.reason).toMatch(/already done/)
  })

  it('lets a finished task be edited while it stays finished', () => {
    // A title or a body corrected after the fact is not reopening the work.
    expect(taskStatusEditable('done', 'done').ok).toBe(true)
  })

  it('lets a task be finished through this door, which is the one the screen uses', () => {
    expect(taskStatusEditable('next', 'done').ok).toBe(true)
    expect(taskStatusEditable(undefined, 'done').ok).toBe(true)
  })
})

describe('captureLines', () => {
  const limits = { maxItems: 20, maxTitleLength: 200 }

  it('splits an item on newlines, because a line is a task', () => {
    expect(captureLines(['first\nsecond'], limits)).toEqual(['first', 'second'])
  })

  it('drops blank lines rather than refusing the batch', () => {
    expect(captureLines(['a\n\n  \nb', '  '], limits)).toEqual(['a', 'b'])
  })

  it('refuses a request that would write nothing', () => {
    expect(() => captureLines(['   ', '\n'], limits)).toThrow(/nothing to capture/)
    expect(() => captureLines([], limits)).toThrow(/nothing to capture/)
  })

  it('keeps the first of a repeated line', () => {
    expect(captureLines(['a', 'b', 'a'], limits)).toEqual(['a', 'b'])
  })

  it('counts the limit after splitting, not before', () => {
    expect(() => captureLines([Array.from({ length: 21 }, (_, i) => `t${i}`).join('\n')], limits)).toThrow(
      /at most 20/,
    )
    expect(captureLines([Array.from({ length: 20 }, (_, i) => `t${i}`).join('\n')], limits)).toHaveLength(20)
  })

  it('measures a title in code points, so a limit does not depend on the language', () => {
    const kanji = 'あ'.repeat(200)
    expect(captureLines([kanji], limits)).toEqual([kanji])
    expect(() => captureLines(['あ'.repeat(201)], limits)).toThrow(/at most 200 characters/)
    // Astral characters are one each here, though UTF-16 stores them as two.
    expect(captureLines(['🙂'.repeat(200)], limits)).toHaveLength(1)
    expect(() => captureLines(['🙂'.repeat(201)], limits)).toThrow(/at most 200 characters/)
  })

  it('does not write a line the decided half of the batch already claimed', () => {
    // One line, one task. A caller that sent the same line both ways gets the
    // decided one, because somebody said what would finish it — and two tasks
    // for one line is a thing a caller cannot see and cannot undo in one call.
    expect(captureLines(['a', 'b'], { ...limits, beside: ['a'] })).toEqual(['b'])
  })

  it('counts the whole batch against the limit, not its own half', () => {
    const decided = Array.from({ length: 11 }, (_, i) => `d${i}`)
    expect(() =>
      captureLines(Array.from({ length: 10 }, (_, i) => `t${i}`), { ...limits, beside: decided }),
    ).toThrow(/at most 20 lines can be captured at once; this is 21/)
  })

  it('does not say there is nothing to capture when the other half has something', () => {
    expect(captureLines([], { ...limits, beside: ['decided'] })).toEqual([])
    expect(() => captureLines([], { ...limits, beside: [] })).toThrow(/nothing to capture/)
  })
})

describe('captureDecided', () => {
  const limits = { maxTitleLength: 200, maxCriteriaLength: 1000 }

  it('writes the criteria where clarify_task writes them, and lands in next', () => {
    expect(
      captureDecided([{ line: ' ship it ', criteria: ' the suite is green ' }], limits),
    ).toEqual([
      {
        title: 'ship it',
        body: `${CRITERIA_OPEN}\nthe suite is green\n${CRITERIA_CLOSE}`,
        status: 'next',
        offered: false,
      },
    ])
  })

  it('offers it to agents only when asked, and never by omission', () => {
    const offered = (forAgent?: boolean) =>
      captureDecided([{ line: 'a', criteria: 'done', forAgent }], limits)[0]!.offered
    expect(offered(true)).toBe(true)
    expect(offered(false)).toBe(false)
    expect(offered(undefined)).toBe(false)
  })

  it('refuses criteria that say nothing', () => {
    // The same refusal clarify_task gives, from the same function: a task
    // offered with an empty condition is one only its author can judge.
    expect(() => captureDecided([{ line: 'a', criteria: '   ' }], limits)).toThrow(
      /criteria is required/,
    )
    expect(() => captureDecided([{ line: 'a' }], limits)).toThrow(/criteria is required/)
  })

  it('refuses criteria carrying the markers that say where criteria go', () => {
    expect(() =>
      captureDecided([{ line: 'a', criteria: `x ${CRITERIA_OPEN} y` }], limits),
    ).toThrow(/those mark where it goes/)
    expect(() =>
      captureDecided([{ line: 'a', criteria: `x ${CRITERIA_CLOSE} y` }], limits),
    ).toThrow(/those mark where it goes/)
  })

  it('refuses a line with no line in it, rather than skipping it', () => {
    // Unlike a blank line in `items`: an entry carrying criteria meant to say
    // something, and dropping it would report a batch written without it.
    expect(() => captureDecided([{ line: '  ', criteria: 'done' }], limits)).toThrow(
      /needs a line/,
    )
  })

  it('refuses a line containing a newline, because one criteria cannot finish two tasks', () => {
    expect(() => captureDecided([{ line: 'a\nb', criteria: 'done' }], limits)).toThrow(
      /one task/,
    )
  })

  it('holds a decided line to the same length rule as a captured one', () => {
    expect(captureDecided([{ line: 'あ'.repeat(200), criteria: 'done' }], limits)).toHaveLength(1)
    expect(() =>
      captureDecided([{ line: 'あ'.repeat(201), criteria: 'done' }], limits),
    ).toThrow(/at most 200 characters/)
  })

  it('refuses criteria long enough to be the body rather than the condition', () => {
    expect(() =>
      captureDecided([{ line: 'a', criteria: 'x'.repeat(1001) }], limits),
    ).toThrow(/criteria may be at most 1000 characters/)
    expect(captureDecided([{ line: 'a', criteria: 'x'.repeat(1000) }], limits)).toHaveLength(1)
  })

  it('keeps the first of a repeated line', () => {
    const lines = captureDecided(
      [
        { line: 'a', criteria: 'first' },
        { line: 'a', criteria: 'second' },
      ],
      limits,
    )
    expect(lines).toHaveLength(1)
    expect(lines[0]!.body).toContain('first')
  })
})

describe('validateCompletes', () => {
  it('takes nothing as nothing to close', () => {
    expect(validateCompletes(undefined, 3)).toEqual({ ok: true, objectIds: [] })
    expect(validateCompletes(null, 3)).toEqual({ ok: true, objectIds: [] })
  })

  it('counts distinct ids, so a repetition is not what refuses a call', () => {
    expect(validateCompletes(['a', 'a', ' a ', 'b', ''], 2)).toEqual({
      ok: true,
      objectIds: ['a', 'b'],
    })
  })

  it('refuses more than the cap, saying what the rest of them are', () => {
    const refused = validateCompletes(['a', 'b', 'c', 'd'], 3)
    expect(refused.ok).toBe(false)
    expect(refused.ok ? '' : refused.reason).toContain('at most 3 tasks')
    expect(refused.ok ? '' : refused.reason).toContain('complete_task')
  })
})

describe('captureProjectTag', () => {
  it('takes a bare name', () => {
    expect(captureProjectTag('alayashiki')).toBe('project:alayashiki')
  })

  it('does not prefix a name that already carries the namespace', () => {
    expect(captureProjectTag('project:alayashiki')).toBe('project:alayashiki')
  })

  it('keeps a namespace that is not project:, rather than burying it', () => {
    // The tag this used to write — `project:repo:github.com/...` — matches
    // nothing anybody will search for. An old caller passing a repo tag is
    // exactly the case that produced the one in the workspace already.
    expect(captureProjectTag('repo:github.com/heavymoons/alayashiki')).toBe(
      'repo:github.com/heavymoons/alayashiki',
    )
    expect(captureProjectTag('url:example.com/a')).toBe('url:example.com/a')
  })

  it('reads a name that merely contains a colon as a bare name', () => {
    expect(captureProjectTag('10:00 standup')).toBe('project:10:00-standup')
  })

  it('is absent when no project is given', () => {
    expect(captureProjectTag(undefined)).toBeUndefined()
    expect(captureProjectTag('  ')).toBeUndefined()
    expect(captureProjectTag('project:')).toBeUndefined()
  })
})

describe('cursors carry the deployment that issued them', () => {
  const ours = 'ref-a'

  it('round-trips a key', () => {
    const opened = openCursor(ours, sealCursor(ours, { pk: 'x', sk: 'y' }))
    expect(opened).toEqual({ kind: 'ours', k: { pk: 'x', sk: 'y' } })
  })

  it('refuses a cursor from another alayashiki rather than skipping history', () => {
    expect(() => openCursor(ours, sealCursor('ref-b', { pk: 'x' }))).toThrow(/different alayashiki/)
  })

  it('cannot be mistaken for a page position by an older listing', () => {
    // Node's base64 decoder skips characters outside the alphabet, so the mark
    // does not stop an old server recovering the envelope. What stops it is the
    // shape: `{ref, k}` is not a table key, so DynamoDB refuses it as an
    // ExclusiveStartKey rather than paging from somewhere arbitrary.
    const sealed = sealCursor(ours, { workspaceId: 'ws-default', objectId: 'o' })
    const asAnOldServerWouldRead = JSON.parse(Buffer.from(sealed, 'base64').toString('utf8'))
    expect(asAnOldServerWouldRead).toHaveProperty('ref')
    expect(asAnOldServerWouldRead).not.toHaveProperty('workspaceId')
    expect(asAnOldServerWouldRead).not.toHaveProperty('objectId')
  })

  it('marks a sealed cursor so an older deployment restarts rather than skipping', () => {
    const sealed = sealCursor(ours, 'x')
    expect(sealed.startsWith('!')).toBe(true)
    // A deployment that has never heard of the envelope uses this raw as a
    // `wsUpdatedSk > :since` bound. It must sort before every real key, or it
    // answers with nothing and the history in between is lost.
    expect(sealed < '2026-08-30T00:00:00.000Z#obj-1').toBe(true)
    expect(sealed < '0').toBe(true)
  })

  it('restarts on the change feed cursors that predate sealing', () => {
    // A bare sort key: `{updatedAt}#{objectId}`.
    expect(openCursor(ours, '2026-08-30T00:00:00.000Z#obj-1')).toEqual({ kind: 'legacy' })
  })

  it('restarts on a base64 LastEvaluatedKey that predates sealing', () => {
    const old = Buffer.from(JSON.stringify({ workspaceId: 'ws-default', objectId: 'o' })).toString('base64')
    expect(openCursor(ours, old)).toEqual({ kind: 'legacy' })
  })

  it('treats a missing cursor as the start', () => {
    expect(openCursor(ours, undefined)).toEqual({ kind: 'none' })
    expect(openCursor(ours, '')).toEqual({ kind: 'none' })
  })

  it('seals a bare string as readily as a key', () => {
    expect(openCursor(ours, sealCursor(ours, 'x#y'))).toEqual({ kind: 'ours', k: 'x#y' })
  })
})

describe('normalizeProjectScope', () => {
  it('treats only an empty list as "everything"', () => {
    expect(normalizeProjectScope([])).toEqual([])
  })

  it('refuses a blank entry rather than widening the scope to everything', () => {
    // The whole point: `[""]` must not become `[]`, which means all work.
    expect(() => normalizeProjectScope([''])).toThrow(/empty name/)
    expect(() => normalizeProjectScope(['   '])).toThrow(/empty name/)
    expect(() => normalizeProjectScope(['project:'])).toThrow(/empty name/)
    expect(() => normalizeProjectScope(['acme', ''])).toThrow(/empty name/)
  })

  it('still turns an ordinary space into a hyphen', () => {
    expect(normalizeProjectScope(['Acme  B', 'project:my project'])).toEqual(['acme-b', 'my-project'])
  })

  // Refused rather than hyphenated: the name is printed on the `Covers:` line (#113).
  it.each([
    ['BEL', 'a\u0007b'],
    ['NEL (U+0085)', 'a\u0085b'],
    ['LINE SEPARATOR (U+2028)', 'a\u2028b'],
    ['a line feed', 'a\nb'],
    ['a tab', 'a\tb'],
    ['a trailing carriage return', 'acme\r'],
  ])('refuses a name with %s in it', (_what, name) => {
    expect(() => normalizeProjectScope([name])).toThrow(/a project name is one line/)
    expect(() => normalizeProjectScope([`project:${name}`])).toThrow(/a project name is one line/)
  })

  it('accepts a name written either with or without the namespace', () => {
    expect(normalizeProjectScope(['project:Acme', 'acme'])).toEqual(['acme'])
  })

  it('refuses a tag from another namespace', () => {
    expect(() => normalizeProjectScope(['repo:github.com/x/y'])).toThrow(/not repo: tags/)
  })

  it('counts the limit after deduping', () => {
    const fifty = Array.from({ length: MAX_PROJECT_SCOPE }, (_, i) => `p${i}`)
    expect(normalizeProjectScope([...fifty, 'p0', 'P0'])).toHaveLength(MAX_PROJECT_SCOPE)
    expect(() => normalizeProjectScope([...fifty, 'one-more'])).toThrow(/at most 50/)
  })

  it('measures the length of what will be stored', () => {
    // 64 after the namespace is stripped, not before.
    expect(normalizeProjectScope([`project:${'a'.repeat(64)}`])).toHaveLength(1)
    expect(() => normalizeProjectScope(['a'.repeat(65)])).toThrow(/at most 64/)
  })
})

describe('placementAdvice', () => {
  const first = (purpose: string, holds: string) => placementAdvice({ purpose, holds, isCopy: false })

  it('covers all nine combinations of who reads this and how widely it holds', () => {
    const expected: Record<string, Record<string, [string[], string[]]>> = {
      project: {
        here: [[], []],
        organization: [['organization'], []],
        anywhere: [['personal'], ['organization']],
      },
      organization: {
        here: [['project'], []],
        organization: [[], ['project']],
        anywhere: [['personal'], ['project']],
      },
      personal: {
        here: [['project'], []],
        organization: [['organization'], ['project']],
        anywhere: [[], ['organization', 'project']],
      },
    }

    for (const purpose of WORKSPACE_PURPOSES) {
      for (const holds of FINDING_HOLDS) {
        const [canonicalIn, copyTo] = expected[purpose]![holds]!
        const advice = first(purpose, holds)
        expect({ purpose, holds, ...advice }).toMatchObject({ purpose, holds, canonicalIn, copyTo })
        expect(advice.determined).toBe(true)
        expect(advice.advice).not.toBe('')
      }
    }
  })

  it('sends an organization convention to the project teams, who cannot see it otherwise', () => {
    // The case the single-list version silently lost.
    expect(first('organization', 'organization').copyTo).toEqual(['project'])
    expect(first('personal', 'anywhere').copyTo).toEqual(['organization', 'project'])
  })

  it('never names the workspace it is already in', () => {
    for (const purpose of WORKSPACE_PURPOSES) {
      for (const holds of FINDING_HOLDS) {
        const { canonicalIn, copyTo } = first(purpose, holds)
        expect([...canonicalIn, ...copyTo]).not.toContain(purpose)
      }
    }
  })

  it('gives a copy nothing to do, so following advice cannot bounce between workspaces', () => {
    for (const purpose of WORKSPACE_PURPOSES) {
      for (const holds of FINDING_HOLDS) {
        const advice = placementAdvice({ purpose, holds, isCopy: true, originRef: 'ref-x' })
        expect(advice.canonicalIn).toEqual([])
        expect(advice.copyTo).toEqual([])
        expect(advice.determined).toBe(true)
      }
    }
  })

  it('admits it cannot tell when nobody has described the workspace', () => {
    for (const holds of FINDING_HOLDS) {
      const advice = placementAdvice({ purpose: undefined, holds, isCopy: false })
      expect(advice.determined).toBe(false)
      expect(advice.canonicalIn).toEqual([])
      expect(advice.copyTo).toEqual([])
      expect(advice.advice).toMatch(/not been described/)
    }
  })

  it('admits it cannot tell when the scope it would read is too large to be shown', () => {
    // Every row of the table below reads the scope, and the session was not
    // shown one. `here` is the case that matters most: it would otherwise
    // answer "this is that project" about a project nobody could see named.
    for (const purpose of WORKSPACE_PURPOSES) {
      for (const holds of FINDING_HOLDS) {
        const advice = placementAdvice({ purpose, holds, isCopy: false, descriptionOversize: true })
        expect(advice.determined).toBe(false)
        expect(advice.canonicalIn).toEqual([])
        expect(advice.copyTo).toEqual([])
        expect(advice.advice).toMatch(/ask a person/)
      }
    }
  })

  it('reads the oversize description before it reads the origin', () => {
    // A copy is still being placed somewhere. Answering "nothing further to
    // place" would settle, on the strength of the origin alone, a question the
    // missing scope is what makes unanswerable.
    const advice = placementAdvice({
      purpose: 'project',
      holds: 'here',
      isCopy: true,
      originRef: 'ref-x',
      descriptionOversize: true,
    })
    expect(advice.determined).toBe(false)
    expect(advice.advice).toMatch(/ask a person/)
  })

  it('says nothing about the size when the description fits', () => {
    expect(placementAdvice({ purpose: 'project', holds: 'here', isCopy: false }).determined).toBe(true)
    expect(
      placementAdvice({ purpose: 'project', holds: 'here', isCopy: false, descriptionOversize: false })
        .determined,
    ).toBe(true)
  })
})

describe('how large a workspace may say it is', () => {
  const ok = { label: 'heavymoons-acme-b', purpose: 'project' }

  it('counts the label and every project, in UTF-8 bytes', () => {
    // Characters would make the limit mean three different things in three
    // scripts, and the payload it protects is measured in bytes.
    expect(descriptionBytes({ label: 'ab', projectScope: ['cd', 'e'] })).toBe(5)
    expect(descriptionBytes({ label: '案', projectScope: ['件'] })).toBe(6)
    expect(descriptionBytes({})).toBe(0)
  })

  it('refuses a description that would not fit what every session is told', () => {
    const scope = Array.from({ length: MAX_PROJECT_SCOPE }, (_, i) => `${i}-${'長'.repeat(60)}`)
    expect(() => validateWorkspaceDescription({ ...ok, projectScope: scope })).toThrow(
      new RegExp(String(MAX_WORKSPACE_DESCRIPTION_BYTES)),
    )
  })

  it('accepts one that fills the limit exactly', () => {
    const project = 'a'.repeat(60)
    const room = MAX_WORKSPACE_DESCRIPTION_BYTES - ok.label.length
    const scope = Array.from({ length: Math.floor(room / project.length) }, (_, i) =>
      `${project.slice(0, project.length - 2)}${String(i).padStart(2, '0')}`,
    )
    expect(() => validateWorkspaceDescription({ ...ok, projectScope: scope })).not.toThrow()
    expect(descriptionOversize({ label: ok.label, projectScope: scope })).toBe(false)
  })
})

describe('validateWorkspaceDescription', () => {
  const ok = { label: 'heavymoons-acme-b', purpose: 'project', projectScope: ['acme-b'] }

  it('accepts a description and normalises the scope', () => {
    expect(validateWorkspaceDescription({ ...ok, projectScope: ['project:Acme-B'] })).toEqual({
      label: 'heavymoons-acme-b',
      purpose: 'project',
      projectScope: ['acme-b'],
    })
  })

  it('accepts an empty scope, which means all work', () => {
    expect(validateWorkspaceDescription({ ...ok, projectScope: [] }).projectScope).toEqual([])
  })

  it('refuses a purpose outside the three', () => {
    expect(() => validateWorkspaceDescription({ ...ok, purpose: 'team' })).toThrow(/purpose must be/)
  })

  it('refuses a label that is blank or too long', () => {
    expect(() => validateWorkspaceDescription({ ...ok, label: '   ' })).toThrow(/1 to 64/)
    expect(() => validateWorkspaceDescription({ ...ok, label: 'a'.repeat(65) })).toThrow(/1 to 64/)
  })

  // Checked before trimming, as a page title is: a break at either end is
  // refused, not quietly dropped (#113 review).
  it.each([
    ['a leading line feed', '\nacme'],
    ['a trailing line feed', 'acme\n'],
    ['a trailing tab', 'acme\t'],
    ['a trailing line separator', 'acme\u2028'],
  ])('refuses a label with %s', (_what, label) => {
    expect(() => validateWorkspaceDescription({ ...ok, label })).toThrow(/a label is one line/)
  })

  it('still trims ordinary spaces from a label', () => {
    expect(validateWorkspaceDescription({ ...ok, label: '  acme  ' }).label).toBe('acme')
  })

  it('refuses control characters in a label', () => {
    expect(() => validateWorkspaceDescription({ ...ok, label: 'a\u0007b' })).toThrow(/control character/)
  })

  // A label is printed on one line of every connection's instructions (#113).
  it.each([
    ['a line feed', 'a\nb'],
    ['a carriage return', 'a\rb'],
    ['a tab', 'a\tb'],
    ['NUL', 'a\u0000b'],
    ['NEL (U+0085)', 'a\u0085b'],
    ['LINE SEPARATOR (U+2028)', 'a\u2028b'],
    ['PARAGRAPH SEPARATOR (U+2029)', 'a\u2029b'],
  ])('refuses a label with %s in it', (_what, label) => {
    expect(() => validateWorkspaceDescription({ ...ok, label })).toThrow(/a label is one line/)
  })

  it('accepts a heading-looking label that is one line, and a Japanese one', () => {
    expect(validateWorkspaceDescription({ ...ok, label: '## looks like a heading' }).label).toBe('## looks like a heading')
    expect(validateWorkspaceDescription({ ...ok, label: '株式会社アクメの共有ワークスペース' }).label).toBe(
      '株式会社アクメの共有ワークスペース',
    )
  })

  it('refuses a project name with a line break in it, through the whole description', () => {
    expect(() => validateWorkspaceDescription({ ...ok, projectScope: ['a\u0085b'] })).toThrow(/a project name is one line/)
  })

  it('refuses a blank scope entry rather than widening to all work', () => {
    expect(() => validateWorkspaceDescription({ ...ok, projectScope: ['acme-b', ''] })).toThrow(/empty name/)
  })
})

describe('validateLocale', () => {
  it('accepts every supported locale', () => {
    expect(validateLocale('en')).toBe('en')
    expect(validateLocale('ja')).toBe('ja')
  })

  it('refuses a locale the UI has no strings for', () => {
    expect(() => validateLocale('fr')).toThrow(/must be one of/)
  })

  it('refuses an empty string', () => {
    expect(() => validateLocale('')).toThrow(/must be one of/)
  })
})

describe('localeFromAcceptLanguage', () => {
  const cases: [string | null, string][] = [
    ['en;q=0,*;q=1', 'ja'],
    ['ja;q=0,*;q=1', 'en'],
    ['*;q=0', 'en'],
    ['en;q=0,ja;q=0,*;q=1', 'en'],
    ['ja-JP,en;q=0.9', 'ja'],
    ['ja', 'ja'],
    ['en', 'en'],
    ['fr', 'en'],
    ['', 'en'],
    [null, 'en'],
    ['ja;q=0.5,en;q=0.9', 'en'],
    ['ja;q=0.9,en;q=0.9', 'ja'],
    ['en;q=0.9,ja;q=0.9', 'en'],
    ['JA-jp', 'ja'],
    ['ja-JP;q=0.9,ja;q=0.5', 'ja'],
  ]

  it.each(cases)('resolves %s to %s', (header, expected) => {
    expect(localeFromAcceptLanguage(header)).toBe(expected)
  })

  it('is undecided about English vs Japanese without an explicit q, tied on wildcard', () => {
    // Neither locale is named, so both fall back to the same wildcard range;
    // the tie then breaks on declaration order in SUPPORTED_LOCALES, not on
    // anything the header said — pinning it so a reorder is a visible change.
    expect(localeFromAcceptLanguage('*')).toBe('en')
  })

  it('an explicit q on one supported locale does not affect the other, absent one', () => {
    // Only `ja` is named; `en` has nothing to fall back to since there is no
    // wildcard, so it never becomes a candidate at all.
    expect(localeFromAcceptLanguage('ja;q=0.1')).toBe('ja')
  })

  it('treats a malformed q as 1 rather than refusing the range', () => {
    expect(localeFromAcceptLanguage('en;q=notanumber')).toBe('en')
    expect(localeFromAcceptLanguage('ja;q=')).toBe('ja')
  })

  it('ignores empty entries from stray commas', () => {
    expect(localeFromAcceptLanguage(',,ja,,')).toBe('ja')
  })
})

describe('scopeFromForm', () => {
  it('reads an empty box as "all work"', () => {
    expect(scopeFromForm('')).toEqual([])
  })

  it('does not turn typed characters into "all work"', () => {
    // The bug this exists to stop: a box of spaces became [], which is every
    // project rather than none.
    expect(scopeFromForm('   ')).toEqual(['   '])
    expect(scopeFromForm('\n\n')).not.toEqual([])
  })

  it('drops the empty last line a textarea gets from a newline', () => {
    expect(scopeFromForm('acme-b\n')).toEqual(['acme-b'])
    expect(scopeFromForm('acme-a\nacme-b\n\n')).toEqual(['acme-a', 'acme-b'])
  })

  it('keeps a trailing line of spaces, which somebody actually typed', () => {
    expect(scopeFromForm('acme-b\n   ')).toEqual(['acme-b', '   '])
  })

  it('keeps a blank line between names, for the server to refuse', () => {
    expect(scopeFromForm('acme-a\n\nacme-b')).toEqual(['acme-a', '', 'acme-b'])
  })
})

describe('workLogTag', () => {
  it('files a bare name under the project namespace', () => {
    expect(workLogTag('alayashiki')).toBe('project:alayashiki')
  })

  it('keeps a tag that already names its namespace', () => {
    // `project:repo:github.com/...` matches nothing anyone will search for, so
    // the log would be written and then lost.
    expect(workLogTag('repo:github.com/heavymoons/alayashiki')).toBe(
      'repo:github.com/heavymoons/alayashiki',
    )
    expect(workLogTag('project:alayashiki')).toBe('project:alayashiki')
    expect(workLogTag('url:example.com/x')).toBe('url:example.com/x')
  })

  it('normalises what it stores', () => {
    expect(workLogTag('  Alayashiki  ')).toBe('project:alayashiki')
  })
})

describe('vocabularySignals', () => {
  const signals = (input: Parameters<typeof vocabularySignals>[0]) =>
    vocabularySignals(input).map((s) => `${s.kind}:${s.tags.join('+')}`)

  it('reports a tag that excludes almost nothing', () => {
    expect(
      signals({ tags: [{ tag: 'topic:技術', count: 40 }], pairs: [], totalObjects: 50 }),
    ).toContain('over-broad:topic:技術')
  })

  it('leaves a specific concept alone however often it is used', () => {
    // Frequency is the symptom; generality is the fault.
    expect(
      signals({ tags: [{ tag: 'topic:計算量', count: 40 }], pairs: [], totalObjects: 500 }),
    ).not.toContain('over-broad:topic:計算量')
  })

  it('reports two spellings that never travel together', () => {
    const out = signals({
      tags: [
        { tag: 'topic:dynamodb', count: 8 },
        { tag: 'topic:dynamo-db', count: 3 },
      ],
      pairs: [],
      totalObjects: 100,
    })
    expect(out.some((s) => s.startsWith('near-duplicate:'))).toBe(true)
  })

  it('does not call two tags duplicates when they are used together', () => {
    // A writer who meant both used both, so they are not two names for one thing.
    const out = signals({
      tags: [
        { tag: 'topic:dynamodb', count: 8 },
        { tag: 'topic:dynamo-db', count: 3 },
      ],
      pairs: [{ pair: 'topic:dynamo-db|topic:dynamodb', count: 3 }],
      totalObjects: 100,
    })
    expect(out.some((s) => s.startsWith('near-duplicate:'))).toBe(false)
  })

  it('reports a tag that has never appeared alone', () => {
    const out = signals({
      tags: [
        { tag: 'topic:cursor', count: 10 },
        { tag: 'topic:pagination', count: 10 },
      ],
      pairs: [{ pair: 'topic:cursor|topic:pagination', count: 10 }],
      totalObjects: 100,
    })
    expect(out.some((s) => s.startsWith('redundant:'))).toBe(true)
  })

  it('ignores namespaces that only say where a record is filed', () => {
    const out = signals({
      tags: [
        { tag: 'project:alayashiki', count: 4 },
        { tag: 'project:alayashiki-web', count: 3 },
      ],
      pairs: [],
      totalObjects: 100,
    })
    expect(out.some((s) => s.startsWith('near-duplicate:'))).toBe(false)
  })
})

describe('vocabularySignals leaves machine namespaces alone', () => {
  it('does not report what the transaction maintains', () => {
    // userId: is on everything by construction, so it would be the loudest
    // signal and the one nothing can act on — retag refuses to touch it.
    const out = vocabularySignals({
      tags: [{ tag: 'userId:someone', count: 48 }],
      pairs: [],
      totalObjects: 50,
    })
    expect(out).toEqual([])
  })
})

describe('what clarifying a task decides, and what it refuses to', () => {
  it('handles the three states where deciding is the whole of the act', async () => {
    const { validateClarification } = await import('./decisions')
    expect(validateClarification({ status: 'next' }).ok).toBe(true)
    expect(validateClarification({ status: 'someday' }).ok).toBe(true)
    expect(validateClarification({ status: 'scheduled', dueAt: '2026-09-30' }).ok).toBe(true)
  })

  it('sends waiting and done to the tools that carry what they need', async () => {
    const { validateClarification } = await import('./decisions')
    // Two tools answering one request means one of them records something that
    // did not happen: block_task names who can answer, complete_task takes the
    // evidence, and neither is anything this call has.
    const waiting = validateClarification({ status: 'waiting' })
    expect(waiting.ok).toBe(false)
    expect(waiting.ok === false && waiting.reason).toContain('block_task')
    const done = validateClarification({ status: 'done' })
    expect(done.ok).toBe(false)
    expect(done.ok === false && done.reason).toContain('complete_task')
  })

  it('refuses to put a task back where it started, or into a state that is not one', async () => {
    const { validateClarification } = await import('./decisions')
    expect(validateClarification({ status: 'inbox' }).ok).toBe(false)
    expect(validateClarification({ status: 'todo' }).ok).toBe(false)
  })

  it('refuses scheduled with no date, which says nothing at all', async () => {
    const { validateClarification } = await import('./decisions')
    // It would leave the task in a state meaning "not until", with no until —
    // out of every list `next` is read by, and back in nobody's sight.
    expect(validateClarification({ status: 'scheduled' }).ok).toBe(false)
    expect(validateClarification({ status: 'scheduled', dueAt: '  ' }).ok).toBe(false)
  })

  it('holds the date it is given to being a day, in every state that takes one', async () => {
    const { validateClarification } = await import('./decisions')
    // The same rule as the other two doors, asked here as well: this is one of
    // the two an agent can reach at all.
    const impossible = validateClarification({ status: 'scheduled', dueAt: '2026-02-30' })
    expect(impossible.ok).toBe(false)
    expect(impossible.ok === false && impossible.reason).toContain('no such day')

    const instant = validateClarification({ status: 'next', dueAt: '2026-09-02T00:00:00.000Z' })
    expect(instant.ok).toBe(false)
    expect(instant.ok === false && instant.reason).toContain('YYYY-MM-DD')
  })
})

/**
 * The rule that makes a due date a day, and the one that reads what was stored
 * before there was a rule at all.
 *
 * Both are here rather than at their callers because both are pure, and because
 * what they decide is not obvious from either end: a regular expression has no
 * opinion about February, and an instant carrying an offset names two different
 * days depending on which way it is read.
 */
describe('what may be stored as a due date', () => {
  it('takes a calendar day', () => {
    expect(validateDueAt('2026-09-02').ok).toBe(true)
    expect(validateDueAt('2024-02-29').ok).toBe(true)
    expect(validateDueAt('9999-12-31').ok).toBe(true)
  })

  it('leaves absent alone, which means no date on the way in and unchanged on an edit', () => {
    expect(validateDueAt(undefined).ok).toBe(true)
    expect(validateDueAt(null).ok).toBe(true)
  })

  it('refuses an instant, which is what the old description asked for', () => {
    const refused = validateDueAt('2026-09-02T00:00:00.000Z')
    expect(refused.ok).toBe(false)
    expect(refused.ok === false && refused.reason).toContain('YYYY-MM-DD')
  })

  it('refuses anything that is not that shape, however close', () => {
    // The sort key is compared as bytes and orders by date only because every
    // value in front of the first `#` is the same length.
    for (const value of ['', '  ', '2026-9-2', '26-09-02', '2026-09-02 ', 'sometime soon', '2026-09-02#x']) {
      expect(validateDueAt(value).ok).toBe(false)
    }
  })

  it('refuses a day that does not exist, which the shape cannot catch', () => {
    for (const value of ['2026-02-30', '2026-13-01', '2026-00-10', '2026-04-31', '2026-01-32', '2025-02-29']) {
      const refused = validateDueAt(value)
      expect(refused.ok).toBe(false)
      expect(refused.ok === false && refused.reason).toContain('no such day')
    }
  })

  it('knows the century rule, which is where a leap year is usually got wrong', () => {
    expect(isCalendarDay('2000-02-29')).toBe(true)
    expect(isCalendarDay('1900-02-29')).toBe(false)
    expect(isCalendarDay('2100-02-29')).toBe(false)
    expect(isCalendarDay('2400-02-29')).toBe(true)
  })
})

describe('what a due date written before that rule can be read as', () => {
  it('reads exact midnight UTC as the day it was picked', () => {
    expect(readLegacyDueAt('2026-09-02T00:00:00.000Z')).toEqual({
      form: 'midnight',
      day: '2026-09-02',
    })
    // The same instant with the fraction left off, which `toISOString` never
    // writes and a hand-written value may.
    expect(readLegacyDueAt('2026-09-02T00:00:00Z')).toEqual({
      form: 'midnight',
      day: '2026-09-02',
    })
  })

  it('reads a day as already being one', () => {
    expect(readLegacyDueAt('2026-09-02')).toEqual({ form: 'day', day: '2026-09-02' })
  })

  it('will not read an instant carrying an offset, because it names two days', () => {
    // Normalised it is the 3rd; read as a wall-clock day it is the 2nd. Nothing
    // stored which was meant, so nothing here decides.
    expect(readLegacyDueAt('2026-09-02T23:00:00-08:00')).toEqual({ form: 'offset' })
    // Including one whose offset happens to be zero: it is still not the form
    // anything in this system wrote, and it is not this migration's to widen.
    expect(readLegacyDueAt('2026-09-02T00:00:00+00:00')).toEqual({ form: 'offset' })
  })

  it('will not read an instant that is not midnight', () => {
    expect(readLegacyDueAt('2026-09-02T09:00:00.000Z')).toEqual({ form: 'non-midnight' })
    expect(readLegacyDueAt('2026-09-02T00:00:01.000Z')).toEqual({ form: 'non-midnight' })
    expect(readLegacyDueAt('2026-09-02T00:01:00.000Z')).toEqual({ form: 'non-midnight' })
  })

  it('names a day that does not exist as that, whatever else is wrong with it', () => {
    expect(readLegacyDueAt('2026-02-30')).toEqual({ form: 'impossible' })
    expect(readLegacyDueAt('2026-02-30T00:00:00.000Z')).toEqual({ form: 'impossible' })
    expect(readLegacyDueAt('2026-02-30T13:00:00-08:00')).toEqual({ form: 'impossible' })
  })

  it('names anything else unreadable rather than guessing at it', () => {
    for (const value of ['', 'next tuesday', '2026/09/02', '1757030400', '2026-09-02#00']) {
      expect(readLegacyDueAt(value)).toEqual({ form: 'unreadable' })
    }
  })
})

/**
 * The same question, asked on the way in rather than during the migration.
 *
 * A facet is rewritten whole on every save, and most saves carry through a date
 * they read rather than one a caller gave — so without this, a save that lands
 * after the migration puts the old spelling back, and the flag saying every due
 * date is a day is already false when it goes up.
 */
describe('a due date on its way into a facet', () => {
  it('converts the one instant whose day is not in question', () => {
    expect(storedDueAt('2026-09-02T00:00:00.000Z')).toBe('2026-09-02')
    expect(storedDueAt('2026-09-02T00:00:00Z')).toBe('2026-09-02')
  })

  it('leaves a day exactly as it is', () => {
    expect(storedDueAt('2026-09-02')).toBe('2026-09-02')
  })

  it('writes back untouched every value a person has to decide', () => {
    // Converting any of these would be the guess the migration refuses to make,
    // and it would also take the row out of the count holding the flag down —
    // silently, since nothing would then be left to count.
    for (const value of [
      '2026-09-02T23:00:00-08:00',
      '2026-09-02T00:00:00+00:00',
      '2026-09-02T09:00:00.000Z',
      '2026-02-30',
      'next tuesday',
      '2026-09-02#maybe',
      '',
    ]) {
      expect(storedDueAt(value)).toBe(value)
    }
  })

  it('is nothing at all for a task with no date', () => {
    expect(storedDueAt(undefined)).toBeUndefined()
    expect(storedDueAt(null)).toBeUndefined()
  })
})

describe('who may clarify a task', () => {
  it('leaves an unheld task, and one the caller holds, to the caller', async () => {
    const { clarifiableBy } = await import('./decisions')
    expect(clarifiableBy(['context:agent'], 'me').ok).toBe(true)
    expect(clarifiableBy(['context:agent', 'user:me'], 'me').ok).toBe(true)
  })

  it('refuses while another member holds it, status and criteria alike', async () => {
    const { clarifiableBy } = await import('./decisions')
    // Not only the criteria. Moving a held `next` to `scheduled` leaves the
    // holder's user: tag exactly where it was while the task drops out of what
    // they are shown as owing — taken from them without being released.
    const answer = clarifiableBy(['context:agent', 'user:you'], 'me')
    expect(answer.ok).toBe(false)
    expect(answer.ok === false && answer.reason).toContain('you')
  })
})

describe('the tags a clarified task carries', () => {
  const clarified = async (args: {
    tags: string[]
    status: string
    forAgent?: boolean | null
  }) => {
    const { clarifiedTags } = await import('./decisions')
    return clarifiedTags({ ...args, memberId: 'me' })
  }

  it('makes the offer when asked, and does not make it twice', async () => {
    expect(await clarified({ tags: ['repo:x'], status: 'next', forAgent: true })).toEqual([
      'repo:x',
      'context:agent',
    ])
    expect(
      await clarified({ tags: ['context:agent'], status: 'next', forAgent: true }),
    ).toEqual(['context:agent'])
  })

  it('withdraws the offer when told to', async () => {
    expect(
      await clarified({ tags: ['repo:x', 'context:agent'], status: 'next', forAgent: false }),
    ).toEqual(['repo:x'])
  })

  it('leaves the offer alone when nothing was said about it', async () => {
    // Clarifying a date should neither make an offer nor withdraw one.
    expect(await clarified({ tags: ['context:agent'], status: 'scheduled' })).toEqual([
      'context:agent',
    ])
    expect(await clarified({ tags: ['repo:x'], status: 'scheduled' })).toEqual(['repo:x'])
  })

  it('releases the caller\'s own hold when the task is put away, and nobody else\'s', async () => {
    // "Not now" and "owed by me" cannot both be true. Somebody else's hold is
    // theirs; clarifiableBy is what refuses that case before this is reached.
    expect(
      await clarified({ tags: ['user:me', 'user:you', 'context:agent'], status: 'someday' }),
    ).toEqual(['user:you', 'context:agent'])
    expect(await clarified({ tags: ['user:me'], status: 'next' })).toEqual(['user:me'])
  })
})

describe('where what would finish a task lives in its body', () => {
  const write = async (body: string, criteria: string) => {
    const { bodyWithCriteria } = await import('./decisions')
    return bodyWithCriteria(body, criteria)
  }
  // Written out rather than imported: these two strings are a stored format,
  // already sitting in bodies nobody is going to rewrite. Changing them orphans
  // every criteria block that exists, so the test says what they are.
  const CRITERIA_OPEN = '<!-- criteria -->'
  const CRITERIA_CLOSE = '<!-- /criteria -->'

  it('puts the criteria at the top of an empty body', async () => {
    const written = await write('', 'the migration runs twice with the same result')
    expect(written.ok).toBe(true)
    expect(written.ok === true && written.content).toBe(
      `${CRITERIA_OPEN}\nthe migration runs twice with the same result\n${CRITERIA_CLOSE}`,
    )
  })

  it('puts them above a body that was already written, keeping every word of it', async () => {
    const written = await write('what somebody found out about this\n\nand a second paragraph', 'done when it is green')
    expect(written.ok === true && written.content).toBe(
      `${CRITERIA_OPEN}\ndone when it is green\n${CRITERIA_CLOSE}\n\n` +
        'what somebody found out about this\n\nand a second paragraph',
    )
  })

  it('replaces the block in place, leaving one of them and the rest of the body', async () => {
    // The case that decided the shape: clarifying happens more than once, and
    // prepending would accumulate answers while replacing the body would throw
    // away everything written into the task since.
    const first = await write('notes taken while working on it', 'done when it is green')
    const again = await write(
      first.ok === true ? first.content : '',
      'done when it is green and deployed',
    )
    expect(again.ok).toBe(true)
    const content = again.ok === true ? again.content : ''
    expect(content.split(CRITERIA_OPEN)).toHaveLength(2)
    expect(content.split(CRITERIA_CLOSE)).toHaveLength(2)
    expect(content).toContain('done when it is green and deployed')
    expect(content).not.toContain('done when it is green\n')
    expect(content).toContain('notes taken while working on it')
  })

  it('refuses a body carrying half a pair', async () => {
    // Either somebody hand-edited it or a rewrite half-landed. Both are bodies
    // where guessing at the boundary would delete text nobody asked to touch.
    expect((await write(`${CRITERIA_OPEN}\nno close`, 'x')).ok).toBe(false)
    expect((await write(`no open\n${CRITERIA_CLOSE}`, 'x')).ok).toBe(false)
  })

  it('refuses a body carrying two pairs', async () => {
    const two = `${CRITERIA_OPEN}\na\n${CRITERIA_CLOSE}\n\n${CRITERIA_OPEN}\nb\n${CRITERIA_CLOSE}`
    expect((await write(two, 'x')).ok).toBe(false)
  })

  it('refuses a pair that is not at the top, rather than moving the text above it', async () => {
    const below = `a paragraph first\n\n${CRITERIA_OPEN}\na\n${CRITERIA_CLOSE}`
    expect((await write(below, 'x')).ok).toBe(false)
    // And a closing marker before its opening one is not a pair either.
    expect((await write(`${CRITERIA_CLOSE}\n${CRITERIA_OPEN}`, 'x')).ok).toBe(false)
  })

  it('refuses criteria that carry the markers themselves', async () => {
    // Otherwise the next rewrite reads its own markers back and finds several,
    // which is the refusal above — with the body already overwritten.
    expect((await write('', `done ${CRITERIA_OPEN} when`)).ok).toBe(false)
    expect((await write('', `done ${CRITERIA_CLOSE} when`)).ok).toBe(false)
  })

  it('refuses criteria that say nothing', async () => {
    expect((await write('a body', '')).ok).toBe(false)
    expect((await write('a body', '   \n ')).ok).toBe(false)
  })
})

/**
 * The half of the criteria rule that is not `clarify_task`'s.
 *
 * A marker somebody agreed to is only an invariant if every route to the body
 * keeps it, and `clarify_task` is not every route: the generic GraphQL update
 * stays open to the web screen, to old clients, and to anything else holding a
 * revision id. So the same parse answers the opposite question here — not
 * "where do the criteria go" but "did this edit take them away".
 */
describe('an edit to a task body that is not a clarification', () => {
  const CRITERIA_OPEN = '<!-- criteria -->'
  const CRITERIA_CLOSE = '<!-- /criteria -->'
  const clarified = `${CRITERIA_OPEN}\ndone when it is green\n${CRITERIA_CLOSE}`
  const keeps = async (before: string, after: string) => {
    const { contentKeepsCriteria } = await import('./decisions')
    return contentKeepsCriteria(before, after)
  }

  it('takes an edit that leaves the block alone and rewrites the prose under it', async () => {
    expect(await keeps(`${clarified}\n\nold notes`, `${clarified}\n\nnotes taken since`)).toEqual({
      ok: true,
    })
  })

  it('refuses an edit that drops the block', async () => {
    const verdict = await keeps(`${clarified}\n\nnotes`, 'notes')
    expect(verdict.ok).toBe(false)
    expect(verdict.ok === false && verdict.reason).toContain('drops what would finish this task')
  })

  it('refuses an edit that rewrites what the block says', async () => {
    // Not a broken marker: a well-formed block saying something the holder
    // never agreed to, which is the quieter half of the same theft.
    const verdict = await keeps(
      clarified,
      `${CRITERIA_OPEN}\ndone when somebody says so\n${CRITERIA_CLOSE}`,
    )
    expect(verdict.ok).toBe(false)
    expect(verdict.ok === false && verdict.reason).toContain('clarify_task')
  })

  it('refuses an edit that pushes the block below new prose', async () => {
    // Still one complete pair, and still unreadable to the next clarification:
    // a block below prose is one this refuses to rewrite.
    const verdict = await keeps(clarified, `a paragraph first\n\n${clarified}`)
    expect(verdict.ok).toBe(false)
    expect(verdict.ok === false && verdict.reason).toContain('exactly one criteria block')
  })

  it('refuses an edit that leaves half a pair behind', async () => {
    const verdict = await keeps(clarified, `${CRITERIA_OPEN}\ndone when it is green`)
    expect(verdict.ok).toBe(false)
  })

  it('ignores whitespace around the criteria, which the writer trims anyway', async () => {
    expect(
      await keeps(clarified, `${CRITERIA_OPEN}\n  done when it is green  \n${CRITERIA_CLOSE}`),
    ).toEqual({ ok: true })
  })

  it('lets a body that never carried a block be written a shape this cannot read', async () => {
    // There is nothing here to defend, and refusing would mean a task could
    // never be given a body containing the markers as text.
    expect(await keeps('just notes', `${CRITERIA_OPEN}\nhalf a pair`)).toEqual({ ok: true })
  })

  it('refuses to write a whole block where there was none', async () => {
    // The other direction of the same theft. Left open, clarify_task would be
    // the one route that can take criteria away and no route at all that has
    // to be used to put them there — anybody could type the markers into a
    // body and walk out with a task that looks agreed.
    const verdict = await keeps('just notes', `${clarified}\n\njust notes`)
    expect(verdict.ok).toBe(false)
    expect(verdict.ok === false && verdict.reason).toContain('clarify_task decides')
  })

  it('lets a body whose markers were already unreadable be repaired', async () => {
    // The refusal `bodyWithCriteria` gives tells the reader to fix the markers
    // by hand. Refusing that edit here would leave them nowhere to do it.
    expect(await keeps(`${CRITERIA_OPEN}\nhalf a pair`, clarified)).toEqual({ ok: true })
  })
})

describe('what belongs in the recent list', () => {
  const row = (over: Record<string, unknown>) => ({ kind: 'note', ...over })

  it.each([
    ['a note', row({}), true],
    ['a task', row({ kind: 'task' }), true],
    // `byWorkspaceUpdated` carries these beside the notes, and answering with
    // one would hand back a file nobody asked for.
    ['a file', row({ kind: 'file' }), false],
    ['a directory', row({ kind: 'directory' }), false],
    ['a tombstone', row({ deletedAt: '2026-09-10T00:00:00.000Z' }), false],
    ['a file still being uploaded', row({ pendingUntil: '2026-09-10T00:00:00.000Z' }), false],
    ['a kind nothing here knows', row({ kind: 'sketch' }), false],
  ])('%s', (_name, object, expected) => {
    expect(belongsInLately(object)).toBe(expected)
  })

  it('answers about exactly the kinds the constant names', () => {
    // Tied to the constant so that widening one without the other fails here
    // rather than quietly letting a new kind through.
    for (const kind of LATELY_KINDS) expect(belongsInLately({ kind })).toBe(true)
  })
})

describe('packing the block under a byte cap', () => {
  const rows = (count: number, over: Partial<{ snippet: string; title: string }> = {}) =>
    Array.from({ length: count }, (_unused, index) => ({
      objectId: `object-${index}`,
      kind: 'note',
      title: over.title ?? `title ${index}`,
      snippet: over.snippet,
      tags: ['topic:x'],
      updatedAt: `2026-09-10T00:00:0${index}.000Z`,
    }))

  const vocabulary = [
    { namespace: 'repo', tags: [{ tag: 'repo:a', count: 9 }, { tag: 'repo:b', count: 4 }] },
    { namespace: 'topic', tags: [{ tag: 'topic:x', count: 3 }] },
  ]

  it.each([
    ['takes at most the number shown', 9, 3, 3],
    ['takes fewer when there are fewer', 2, 5, 2],
    ['takes none when there are none', 0, 5, 0],
  ])('%s', (_name, available, shown, expected) => {
    const block = packLately({ rows: rows(available), vocabulary, shown, snippetBytes: 40, cap: 100_000 })
    expect(block?.recent).toHaveLength(expected)
  })

  it('says how to read a row, since a list of ids says nothing about that', () => {
    const block = packLately({ rows: rows(1), shown: 5, snippetBytes: 40, cap: 100_000 })
    expect(block?.readWith).toBe(LATELY_READ_WITH)
    expect(block?.readWith).toContain('get_object')
  })

  it('keeps every row\'s own objectId, which is the half a reader cannot do without', () => {
    const block = packLately({ rows: rows(3), shown: 5, snippetBytes: 40, cap: 100_000 })
    expect(block?.recent.map((item) => item.objectId)).toEqual(['object-0', 'object-1', 'object-2'])
  })

  it('cuts a snippet to its own budget rather than carrying the note', () => {
    const block = packLately({
      rows: rows(1, { snippet: 'x'.repeat(500) }),
      shown: 5,
      snippetBytes: 40,
      cap: 100_000,
    })
    expect(Buffer.byteLength(block!.recent[0]!.snippet!, 'utf8')).toBeLessThanOrEqual(40)
  })

  it('leaves a row with no snippet without one, rather than inventing an empty string', () => {
    const block = packLately({ rows: rows(1), shown: 5, snippetBytes: 40, cap: 100_000 })
    expect(block?.recent[0]).not.toHaveProperty('snippet')
  })

  /**
   * The order is the meaning: newest first. A cap that skipped the row that did
   * not fit and took an older, shorter one would answer a different question
   * while looking like an answer to this one.
   */
  it('stops at the row that does not fit rather than reaching past it', () => {
    const long = {
      objectId: 'object-long',
      kind: 'note',
      title: 'y'.repeat(400),
      tags: [],
      updatedAt: '2026-09-10T00:00:09.000Z',
    }
    const short = {
      objectId: 'object-short',
      kind: 'note',
      title: 'z',
      tags: [],
      updatedAt: '2026-09-10T00:00:08.000Z',
    }
    // Room for the short row on its own, and not for the long one in front of
    // it. What comes back is neither, and that is the point: the second row is
    // not offered a place the first could not take.
    expect(
      packLately({ rows: [short], vocabulary, shown: 5, snippetBytes: 40, cap: 340 })?.recent,
    ).toHaveLength(1)
    const block = packLately({ rows: [long, short], vocabulary, shown: 5, snippetBytes: 40, cap: 340 })
    expect(block?.recent.map((item) => item.objectId)).toEqual([])
  })

  it('spends what is left on the vocabulary, and stops there too', () => {
    const wide = [
      { namespace: 'repo', tags: Array.from({ length: 200 }, (_u, i) => ({ tag: `repo:${'n'.repeat(20)}${i}`, count: 1 })) },
      { namespace: 'topic', tags: [{ tag: 'topic:x', count: 1 }] },
    ]
    const block = packLately({ rows: rows(2), vocabulary: wide, shown: 5, snippetBytes: 40, cap: 1_500 })
    expect(block?.recent).toHaveLength(2)
    expect(block?.vocabulary?.[0]?.tags.length).toBeGreaterThan(0)
    expect(block?.vocabulary?.[0]?.tags.length).toBeLessThan(200)
    // The room ran out inside the first namespace, so there is none for a
    // second heading either.
    expect(block?.vocabulary).toHaveLength(1)
  })

  /**
   * Absent, not empty. The exclusion an open cleanup job asks for is
   * all-or-nothing — a list that came up short may still name the tag a purge
   * exists to destroy — and an empty array reads as "this workspace uses no
   * tags", which is a different and false statement.
   */
  it('omits the vocabulary half entirely when it was not answered', () => {
    const block = packLately({ rows: rows(2), shown: 5, snippetBytes: 40, cap: 100_000 })
    expect(block?.recent).toHaveLength(2)
    expect(block).not.toHaveProperty('vocabulary')
  })

  it('still answers with the tags when nothing has been touched lately', () => {
    const block = packLately({ rows: [], vocabulary, shown: 5, snippetBytes: 40, cap: 100_000 })
    expect(block?.recent).toEqual([])
    expect(block?.vocabulary).toHaveLength(2)
  })

  it('is nothing at all rather than an empty block, when neither half fits', () => {
    expect(packLately({ rows: rows(3), vocabulary, shown: 5, snippetBytes: 40, cap: 10 })).toBeUndefined()
  })

  it('is nothing at all when there was nothing to say', () => {
    expect(packLately({ rows: [], shown: 5, snippetBytes: 40, cap: 100_000 })).toBeUndefined()
  })

  /**
   * Short, and why.
   *
   * A short list has two causes that mean opposite things: the workspace is
   * quiet, or the search stopped before it had five. A reader whose only window
   * on this workspace is this block cannot tell them apart from the rows, and
   * would take the second for the first — which is the misreading the whole
   * block exists to prevent.
   */
  it('says nothing was cut off when nothing was', () => {
    expect(packLately({ rows: rows(2), shown: 5, snippetBytes: 40, cap: 100_000 })?.cutShort).toBe(
      false,
    )
  })

  it('carries word that the search ran out of pages', () => {
    expect(
      packLately({ rows: rows(2), cutShort: true, shown: 5, snippetBytes: 40, cap: 100_000 })
        ?.cutShort,
    ).toBe(true)
  })

  it('says so too when the cap is what made the list short', () => {
    // The same fact to a reader: fewer rows than were asked for, for a reason
    // that is not "nothing happened".
    const block = packLately({
      rows: rows(5, { snippet: 'x'.repeat(400) }),
      vocabulary,
      shown: 5,
      snippetBytes: 300,
      cap: 900,
    })
    expect(block!.recent.length).toBeLessThan(5)
    expect(block?.cutShort).toBe(true)
  })

  /**
   * "Could not answer" and "answered, and there were none" are different facts.
   *
   * The first means the exclusion an open cleanup job asks for could not be
   * applied — a name a purge exists to destroy may still be in there. The
   * second means this workspace uses no tags. Collapsing them into one absent
   * field is what the doc says not to do.
   */
  it('answers with an empty vocabulary when that is the true answer', () => {
    const block = packLately({ rows: rows(2), vocabulary: [], shown: 5, snippetBytes: 40, cap: 100_000 })
    expect(block?.vocabulary).toEqual([])
  })

  /**
   * An empty vocabulary is still bytes.
   *
   * `,"vocabulary":[]` is sixteen of them, and assigning it and then only
   * checking the cap inside the loop meant a list with nothing in it was never
   * checked at all. Five rows landing exactly on the cap came back over it —
   * the one thing the cap exists to stop.
   */
  it('does not overflow the cap by adding an empty vocabulary to a full block', () => {
    // The rows alone come to exactly the cap, so anything at all beside them
    // is over it.
    const full = packLately({ rows: rows(5), shown: 5, snippetBytes: 40, cap: 100_000 })
    const cap = Buffer.byteLength(JSON.stringify(full), 'utf8')

    const block = packLately({ rows: rows(5), vocabulary: [], shown: 5, snippetBytes: 40, cap })
    expect(Buffer.byteLength(JSON.stringify(block), 'utf8')).toBeLessThanOrEqual(cap)
    // Absent, not empty: there was no room to say anything, which is "cannot
    // say" rather than "there are none".
    expect(block).not.toHaveProperty('vocabulary')
    expect(block?.recent).toHaveLength(5)
  })

  it('omits it when there were tags and no room for any of them', () => {
    // Not empty: an empty list here would claim the workspace uses no tags,
    // which is a statement about the workspace rather than about the cap.
    const block = packLately({
      rows: rows(1),
      vocabulary,
      shown: 5,
      snippetBytes: 20,
      cap: 320,
    })
    expect(block?.recent).toHaveLength(1)
    expect(block).not.toHaveProperty('vocabulary')
  })

  it.each([64, 128, 256, 512, 1_024, 4_096])('never exceeds a cap of %i bytes', (cap) => {
    const block = packLately({
      rows: rows(5, { snippet: 'summary '.repeat(30) }),
      vocabulary,
      shown: 5,
      snippetBytes: 160,
      cap,
    })
    if (block) expect(Buffer.byteLength(JSON.stringify(block), 'utf8')).toBeLessThanOrEqual(cap)
  })
})

/**
 * Taking the block off an answer that cannot carry it.
 *
 * The guarantee is one-directional and it is the whole of what the block
 * promises: it can be dropped, and dropping it changes nothing else. An answer
 * that never had one comes back as nothing to drop, which is what tells the
 * caller that the size problem is somewhere else.
 */
describe('dropping the block from an answer', () => {
  it('returns the same answer without it', () => {
    const value = { objectId: 'o-1', revisionId: 'r-1', lately: { readWith: 'x', recent: [] } }
    expect(withoutLately(value)).toEqual({ objectId: 'o-1', revisionId: 'r-1' })
  })

  it('does not touch the answer it was given', () => {
    const value = { objectId: 'o-1', lately: { readWith: 'x', recent: [] } }
    withoutLately(value)
    expect(value).toHaveProperty('lately')
  })

  /**
   * The shape it actually meets, which is not the shape it was written for.
   *
   * `callAppSync` returns `payload.data`, so a tool's value is
   * `{ createObject: { …, lately } }` — the block is inside the root field. A
   * rule that looked only at the top level found nothing to drop on every real
   * answer, and every test agreed with it because every fixture was flat.
   */
  it('takes it out of the root field a GraphQL answer puts it in', () => {
    const value = {
      createObject: { objectId: 'o-1', revisionId: 'r-1', lately: { readWith: 'x', recent: [] } },
    }
    expect(withoutLately(value)).toEqual({
      createObject: { objectId: 'o-1', revisionId: 'r-1' },
    })
  })

  it.each([
    ['recordFinding'],
    ['claimTask'],
    ['capture'],
    ['findContext'],
  ])('takes it out of %s too, whatever the root field is called', (field) => {
    const value = { [field]: { objectId: 'o-1', lately: { readWith: 'x', recent: [] } } }
    expect(withoutLately(value)).toEqual({ [field]: { objectId: 'o-1' } })
  })

  it('leaves everything else in the root field alone', () => {
    const value = {
      recordFinding: {
        objectId: 'o-1',
        placement: { advice: 'here' },
        openTasks: [{ objectId: 't-1' }],
        lately: { readWith: 'x', recent: [] },
      },
    }
    // The block is optional and the rest of the answer is not. Taking the news
    // off must not take `placement` or `openTasks` with it.
    expect(withoutLately(value)).toEqual({
      recordFinding: {
        objectId: 'o-1',
        placement: { advice: 'here' },
        openTasks: [{ objectId: 't-1' }],
      },
    })
  })

  it.each([
    ['an answer with no such field', { objectId: 'o-1' }],
    ['a root field with no such field', { createObject: { objectId: 'o-1' } }],
    ['a field the resolver left null', { objectId: 'o-1', lately: null }],
    ['a root field the resolver left null', { createObject: { objectId: 'o-1', lately: null } }],
    ['a field that never arrived', { objectId: 'o-1', lately: undefined }],
    ['a list', [1, 2, 3]],
    ['nothing at all', null],
    ['a string', 'plain'],
  ])('says there is nothing to drop for %s', (_name, value) => {
    expect(withoutLately(value)).toBeUndefined()
  })
})

/**
 * Saying the block is missing, rather than leaving its absence to be read as a
 * quiet workspace (#150).
 *
 * In the root field, which is where a real answer has it — the lesson
 * `withoutLately` paid for — and only in a root field that carries one, so an
 * answer that never had a block is never handed a note about it.
 */
describe('noting a block that did not arrive', () => {
  const note = { missing: LATELY_MISSING_NOT_READ, readWith: LATELY_MISSING_READ_WITH }

  it.each([
    ['left null by the resolver', { writePage: { pageId: 'p-1', revisionId: 'r-1', lately: null } }],
    ['absent, as after it was taken off', { writePage: { pageId: 'p-1', revisionId: 'r-1' } }],
  ])('puts the note where the block would be when it was %s', (_name, value) => {
    expect(withLatelyMissing(value, LATELY_MISSING_NOT_READ)).toEqual({
      writePage: { pageId: 'p-1', revisionId: 'r-1', lately: note },
    })
  })

  it.each(PAGE_FIELDS_CARRYING_LATELY.map((field) => [field]))(
    'notes it on %s, whichever carrying field it is',
    (field) => {
      expect(withLatelyMissing({ [field]: { pageId: 'p-1' } }, LATELY_MISSING_NOT_READ)).toEqual({
        [field]: { pageId: 'p-1', lately: note },
      })
    },
  )

  it.each([
    ['a block that did arrive', { writePage: { pageId: 'p-1', lately: { readWith: 'x', recent: [] } } }],
    ['a field that never carries one', { readPage: { pageId: 'p-1', content: 'c' } }],
    ['the same with a null of its own', { readPage: { pageId: 'p-1', lately: null } }],
    ['a flat record, which names no field', { pageId: 'p-1', lately: null }],
    ['a carrying field the resolver left null', { writePage: null }],
    ['a list', [1, 2, 3]],
    ['nothing at all', null],
  ])('has nothing to note for %s', (_name, value) => {
    expect(withLatelyMissing(value, LATELY_MISSING_NOT_READ)).toBeUndefined()
  })

  it('does not touch the answer it was given', () => {
    const value = { writePage: { pageId: 'p-1', lately: null } }
    withLatelyMissing(value, LATELY_MISSING_NOT_READ)
    expect(value).toEqual({ writePage: { pageId: 'p-1', lately: null } })
  })
})

/**
 * Whether there is time for the news, over a whole invocation rather than one
 * call.
 *
 * A deadline on one fetch bounds one fetch. Twenty of them in sequence inside
 * one thirty-second Lambda are bounded by nothing: every write commits, every
 * block is correctly omitted, and the batch never returns — the same loss the
 * per-call deadline exists to prevent, by a route it cannot see.
 */
describe('whether an invocation can still afford the news', () => {
  const ask = (over: Partial<Parameters<typeof latelyAffordable>[0]>) =>
    latelyAffordable({
      msLeft: 30_000,
      callsLeft: 20,
      deadlineMs: 1_500,
      perCallMs: 1_000,
      replyMs: 1_000,
      ...over,
    })

  it.each([
    ['a fresh batch of twenty', {}, true],
    ['a fresh single call', { callsLeft: 1 }, true],
    // 23,000 - 1,500 = 21,500 against 20 x 1,000 + 1,000 = 21,000.
    ['a batch that has already spent most of its time', { msLeft: 23_000 }, true],
    ['the same batch a moment later', { msLeft: 22_000 }, false],
    ['almost no time left, and one call to make', { msLeft: 3_000, callsLeft: 1 }, false],
    ['exactly enough', { msLeft: 22_500, callsLeft: 20 }, true],
    ['one millisecond short of enough', { msLeft: 22_499, callsLeft: 20 }, false],
    // No clock at all: the shape everything had before this existed.
    ['a caller with no clock', { msLeft: Number.POSITIVE_INFINITY }, true],
  ])('%s', (_name, over, expected) => {
    expect(ask(over)).toBe(expected)
  })

  /**
   * The property the whole rule is for: twenty calls cannot each wait.
   *
   * Walked rather than asserted at a point, because the danger is cumulative
   * and a single call never shows it.
   */
  it('stops asking before the waiting could spend the invocation', () => {
    const deadlineMs = 1_500
    let msLeft = 30_000
    let waited = 0
    for (let callsLeft = 20; callsLeft > 0; callsLeft -= 1) {
      const affordable = latelyAffordable({
        msLeft,
        callsLeft,
        deadlineMs,
        perCallMs: 1_000,
        replyMs: 1_000,
      })
      // The worst case for each call: the fetch runs to its deadline.
      const spent = affordable ? deadlineMs : 50
      if (affordable) waited += deadlineMs
      msLeft -= spent
    }
    expect(waited).toBeLessThan(30_000)
    // And something is left for the reply, which is the point of the reserve.
    expect(msLeft).toBeGreaterThan(1_000)
  })
})

describe('how long one fetch may take', () => {
  it.each([
    ['the constant, when there is plenty of time', { msLeft: 30_000 }, 1_500],
    ['what is left, when that is less', { msLeft: 3_000 }, 1_000],
    ['nothing, when the reserve is all there is', { msLeft: 2_000 }, 0],
    // Never negative: no time is no time, and the caller reads that as "do not
    // ask at all" rather than as a deadline in the past.
    ['nothing, when there is less than the reserve', { msLeft: 500 }, 0],
    ['the constant, for a caller with no clock', { msLeft: Number.POSITIVE_INFINITY }, 1_500],
  ])('%s', (_name, over, expected) => {
    expect(latelyDeadline({ cap: 1_500, reserve: 2_000, ...over })).toBe(expected)
  })
})

/**
 * Whether the caller has time for the block, said in the only place that
 * reaches this code.
 *
 * The first attempt asked `info.selectionSetList`, and there is no `info`: the
 * mapping template this repository's `@function` handlers are given builds a
 * payload of `typeName`, `fieldName`, `arguments`, `identity`, `source`,
 * `request` and `prev`. The gate therefore read `undefined` on every call,
 * answered "assemble", and the MCP layer's decision reached nothing — while the
 * test that injected `info` directly agreed that it worked. A fixture standing
 * in for the boundary, again.
 *
 * `arguments` arrives, and `actorId` already travels that way for the same
 * reason. Absent still means yes, so every caller that has not been taught to
 * say is served rather than silently cut off.
 */
describe('whether the caller has time for the block', () => {
  it.each([
    ['arguments that say nothing about it', { objectId: 'o-1' }, true],
    ['no arguments at all', undefined, true],
    ['an explicit yes', { objectId: 'o-1', withLately: true }, true],
    ['an explicit no', { objectId: 'o-1', withLately: false }, false],
    // Only `false` declines. A null or a missing value is a caller that has not
    // been taught to say, and those are served.
    ['a null', { objectId: 'o-1', withLately: null }, true],
    ['an undefined', { objectId: 'o-1', withLately: undefined }, true],
    // Not a boolean, so not a refusal: this is a hint, and a malformed hint
    // must not be read as one. Falsy is not `false` — reading it that way would
    // let a zero or an empty string, from a client that got the type wrong,
    // quietly switch the block off for that caller.
    ['the string "false"', { objectId: 'o-1', withLately: 'false' }, true],
    ['a zero', { objectId: 'o-1', withLately: 0 }, true],
    ['an empty string', { objectId: 'o-1', withLately: '' }, true],
    ['a list', [1, 2, 3], true],
    ['nothing at all', null, true],
  ])('%s', (_name, args, expected) => {
    expect(wantsLately(args)).toBe(expected)
  })
})

/**
 * Who the block is for.
 *
 * It exists because a client with no session hook has no other route to what
 * other agents did. A person on the web has `/search`, the notes and tasks
 * screens and `/files` — the same information, presented properly — so the
 * answer to a write is not where they should meet it, and the reads behind it
 * are spent on a field their page never renders.
 *
 * This is the distinction `requireMember` and `purgeCaller` already turn on,
 * and it is the only one that can be made here: a browser cannot obtain an IAM
 * identity, and the MCP handler reaches this API with nothing else.
 */
describe('whether the block reaches this caller at all', () => {
  it.each([
    ['an agent, which is who it is for', { userArn: 'arn:aws:sts::1:assumed-role/mcp/s' }, true],
    ['a signed-in person, who has screens for this', { sub: 'member-1' }, false],
    // Phrased as "not a person", so a caller this cannot place is over-served
    // rather than silently cut off. A new door arriving with an identity shape
    // nobody anticipated should not turn the feature off for it.
    ['a caller this cannot place', {}, true],
    ['no identity at all', undefined, true],
    ['a null identity', null, true],
    // The subject decides even when both are somehow present: `attributedActor`
    // reads it the same way, and a person's claim about an agent is still a
    // person's claim.
    ['both, which the rest of this file also reads as the person', { sub: 'member-1', userArn: 'arn:x' }, false],
  ])('%s', (_name, identity, expected) => {
    expect(latelyReachesCaller(identity)).toBe(expected)
  })
})

/**
 * A number of people, said in a way that cannot be read as more than it is.
 *
 * Three answers, not two: a total, a floor, and nothing. The third is the one
 * worth having a test for — an unknown count is not a small one, and the ways
 * of getting that wrong all render as a perfectly ordinary-looking number.
 */
describe('how a member count is said', () => {
  it.each([
    ['one person, counted to the end', { count: 1, complete: true }, '1 person'],
    ['several, counted to the end', { count: 4, complete: true }, '4 people'],
    // The floor is said as a floor. "4 people" about a count that gave up at
    // four is the failure this whole pair of fields exists to avoid.
    ['a walk that gave up', { count: 4, complete: false }, 'at least 4 people'],
    ['a floor of one, which is still a floor', { count: 1, complete: false }, 'at least 1 person'],
    // Nothing was learnt, so nothing is said. Not "0 people", which is a claim.
    ['a count that failed', undefined, undefined],
    ['a count that was never carried', null, undefined],
    // True of every workspace that has ever existed, so it is not worth a line.
    ['a floor of nobody', { count: 0, complete: false }, undefined],
    // A counted zero is a different thing: it finished, and it found nobody.
    ['a counted zero', { count: 0, complete: true }, '0 people'],
  ])('%s', (_name, members, expected) => {
    expect(memberCountPhrase(members)).toBe(expected)
  })

  it('never says a bare number about a count that is not a total', () => {
    // Asked as the property rather than as a string, because the string is what
    // a rewording would change and the property is what must survive one.
    expect(memberCountPhrase({ count: 9, complete: false })).toContain('at least')
    expect(memberCountPhrase({ count: 9, complete: true })).not.toContain('at least')
  })
})

/**
 * A purpose the membership contradicts.
 *
 * `personal` and two people is very nearly always a mistake, and it is the one
 * mismatch worth saying out loud: the other purposes cover any number. What
 * this must not do is invent the mismatch out of a count nobody obtained.
 */
describe('whether the membership contradicts what the workspace says it is for', () => {
  it.each([
    ['personal, and two people', 'personal', { count: 2, complete: true }, true],
    ['personal, and forty', 'personal', { count: 40, complete: true }, true],
    // A floor of two is two or more, which is the same contradiction.
    ['personal, and at least two', 'personal', { count: 2, complete: false }, true],
    ['personal, and one person', 'personal', { count: 1, complete: true }, false],
    ['personal, and nobody counted yet', 'personal', { count: 0, complete: true }, false],
    // Unknown is not two, and a warning raised by a failed query is a warning
    // people learn to click past.
    ['personal, and an unknown count', 'personal', undefined, false],
    ['personal, and no count carried', 'personal', null, false],
    // A floor of one says nothing: the workspace may hold one person or fifty,
    // and warning on it would warn on every workspace whose count gave up.
    ['personal, and at least one', 'personal', { count: 1, complete: false }, false],
    ['an organization of two, which is what one is', 'organization', { count: 2, complete: true }, false],
    ['a project of forty', 'project', { count: 40, complete: true }, false],
    ['a workspace nobody has described', undefined, { count: 9, complete: true }, false],
  ])('%s', (_name, purpose, members, expected) => {
    expect(membersContradictPurpose(purpose, members)).toBe(expected)
  })
})

/**
 * What a waiting task is waiting for, kept apart from who can answer.
 *
 * `waitingOn` becomes a `user:` tag and is therefore an address; an event put
 * there invents a member and gives them the task. These hold the block that
 * exists so it does not have to.
 */
describe('what a waiting task says it is waiting for', () => {
  it('reads nothing out of a body that carries no block', () => {
    expect(untilIn('just prose')).toEqual({ ok: true, until: null, rest: 'just prose' })
  })

  it('writes the condition into an empty body and reads it back', () => {
    const written = bodyWithUntil('', 'the video is published')
    expect(written).toEqual({ ok: true, content: `${UNTIL_OPEN}\nthe video is published\n${UNTIL_CLOSE}` })
    expect(untilIn((written as { content: string }).content)).toMatchObject({
      ok: true,
      until: 'the video is published',
    })
  })

  it('replaces the condition rather than leaving two of them', () => {
    // Blocking happens more than once, and a task carrying both with nothing
    // saying which is current is the fault `bodyWithCriteria` was written to
    // avoid, in the same shape.
    const first = bodyWithUntil('the note', 'the video is published') as { content: string }
    const second = bodyWithUntil(first.content, 'https://example.test/pr/1') as { content: string }
    expect(second.content.split(UNTIL_OPEN)).toHaveLength(2)
    expect(untilIn(second.content)).toMatchObject({ ok: true, until: 'https://example.test/pr/1' })
    // And the task is still there: what is replaced is the condition.
    expect(second.content).toContain('the note')
  })

  it('leaves the criteria block where the criteria rules require it', () => {
    // The criteria must be the first thing in the body or `criteriaIn` refuses
    // the whole body. An until block that landed above them would make that
    // false for every task that had ever been blocked.
    const clarified = bodyWithCriteria('', 'the page answers') as { content: string }
    const blocked = bodyWithUntil(clarified.content, 'the API key arrives') as { content: string }
    expect(criteriaIn(blocked.content)).toMatchObject({ ok: true, criteria: 'the page answers' })
    expect(blocked.content.indexOf(CRITERIA_OPEN)).toBe(0)
  })

  it('refuses a blank condition and one carrying the markers', () => {
    expect(bodyWithUntil('x', '   ')).toMatchObject({ ok: false })
    expect(bodyWithUntil('x', `a ${UNTIL_OPEN} b`)).toMatchObject({ ok: false })
  })

  it('refuses a body whose markers it cannot read, rather than repairing it', () => {
    // A refusal costs a call; a guess costs the body, and the body is the only
    // place the task says anything.
    expect(untilIn(`${UNTIL_OPEN} half`)).toMatchObject({ ok: false })
    expect(bodyWithUntil(`${UNTIL_OPEN} half`, 'something')).toMatchObject({ ok: false })
  })
})

describe('how long since anything was written to a task', () => {
  const now = new Date('2026-10-16T12:00:00.000Z')

  it('counts whole days and floors them', () => {
    expect(untouchedForDays('2026-10-16T00:00:00.000Z', now)).toBe(0)
    expect(untouchedForDays('2026-10-15T00:00:00.000Z', now)).toBe(1)
    expect(untouchedForDays('2026-09-16T12:00:00.000Z', now)).toBe(30)
  })

  it('never answers with a negative number', () => {
    // A stamp in the future is a clock that disagreed, not a task touched
    // tomorrow, and "-1 days untouched" is not a thing to print at anybody.
    expect(untouchedForDays('2027-01-01T00:00:00.000Z', now)).toBe(0)
  })

  it('answers zero for a stamp it cannot read', () => {
    expect(untouchedForDays('not a date', now)).toBe(0)
  })
})

describe('what a title search is looking for', () => {
  it('normalises a prefix the way the index was written', () => {
    // `byKindTitle`'s sort key is `normalizeName(title)`, so these three are one
    // question. A prefix left as typed asks a question the index cannot answer.
    expect(titleSearchPrefix('Design')).toBe('design')
    expect(titleSearchPrefix('ＤＥＳＩＧＮ')).toBe('design')
    expect(titleSearchPrefix('  design ')).toBe('design')
  })

  it('refuses a prefix that normalises to nothing', () => {
    // Which is not a wide search. It is `kindTitlePk = :pk` with no sort-key
    // condition at all: every note and every task, paged until the budget ends
    // it, because somebody pressed return on an empty box.
    expect(() => titleSearchPrefix('')).toThrow(/needs something to match/)
    expect(() => titleSearchPrefix('   ')).toThrow(/needs something to match/)
    expect(() => titleSearchPrefix('　')).toThrow(/needs something to match/)
    expect(() => titleSearchPrefix(null)).toThrow(/needs something to match/)
    expect(() => titleSearchPrefix(undefined)).toThrow(/needs something to match/)
  })

  it('answers about notes and tasks when the caller names no kinds', () => {
    expect(titleSearchKinds(undefined)).toEqual(['note', 'task'])
    expect(titleSearchKinds([])).toEqual(['note', 'task'])
  })

  it('lets a caller name any kind the index holds, in the index\'s own order', () => {
    expect(titleSearchKinds(['directory'])).toEqual(['directory'])
    expect(titleSearchKinds(['file', 'note'])).toEqual(['note', 'file'])
  })

  it('refuses a kind nothing is partitioned under', () => {
    // An unknown kind drives a partition that cannot exist, and an empty
    // partition answers at once — so the page would come back empty and read as
    // "nothing matches" rather than "nobody asked a real question".
    expect(() => titleSearchKinds(['notes'])).toThrow(/must be drawn from/)
  })
})

describe('the key a row of the title index is merged on', () => {
  it('tells two objects with the same title apart', () => {
    // `anchorMerge` reads two heads with one key as one object under two
    // anchors: it consumes both and returns one. Two notes called `meeting` are
    // not that, and the second would vanish from the answer.
    expect(titleMergeKey('meeting', 'o-1')).not.toBe(titleMergeKey('meeting', 'o-2'))
  })

  it('orders by title first, and in the order the index does', () => {
    // The index sorts `a` before `a b`. A separator above the space — `#`, the
    // obvious choice — reverses exactly that pair, and the page comes back in an
    // order nobody chose.
    const keys = [titleMergeKey('a b', 'o-2'), titleMergeKey('a', 'o-1')].sort()
    expect(keys).toEqual([titleMergeKey('a', 'o-1'), titleMergeKey('a b', 'o-2')])
  })

  it('leaves the title at the front of the key', () => {
    // So that the merge of two kinds is in title order, not in id order within
    // a title's neighbourhood.
    expect(titleMergeKey('design notes', 'o-1').startsWith('design notes')).toBe(true)
  })
})

/**
 * The page fields that carry the news, and the block they carry.
 *
 * The only list there is now. The object fields carried a block of their own
 * until the MCP tools moved onto pages (#127 §7-5), and since then only the
 * web UI reaches them — which is never sent one.
 */
describe('the page fields that carry what has happened lately', () => {
  it('names them', () => {
    expect([...PAGE_FIELDS_CARRYING_LATELY]).toEqual([
      'commentOnPage',
      'pagesLinking',
      'setCommentStatus',
      'setPageStatus',
      'writePage',
    ])
  })

  it.each([...PAGE_FIELDS_CARRYING_LATELY])('%s carries it', (field) => {
    expect(carriesLately(field)).toBe(true)
  })

  it.each([['readPage'], ['pageHistory'], ['listDerivedPages'], ['listKeywords'], ['listPageChanges'], ['deletePage'], ['seedPages']])(
    '%s does not',
    (field) => {
      expect(carriesLately(field)).toBe(false)
    },
  )

  it.each([
    // The object fields, which carried a block of their own until the tools
    // moved onto pages. Only the web UI reaches them now, and it is never sent
    // one, so assembling one there would be four reads for nobody.
    ['createObject'],
    ['updateObject'],
    ['recordFinding'],
    ['recordProgress'],
    ['capture'],
    ['claimTask'],
    ['completeTask'],
    ['blockTask'],
    ['clarifyTask'],
    ['findContext'],
    ['orient'],
    ['listChanges'],
  ])('%s, an object field, no longer does', (field) => {
    expect(carriesLately(field)).toBe(false)
  })

  it('leaves a deleted page out: it is not there to open', () => {
    expect(pageBelongsInLately({ deletedAt: '2026-10-29T00:00:00.000Z' })).toBe(false)
    expect(pageBelongsInLately({})).toBe(true)
  })
})

describe('packing the page block', () => {
  const row = (n: number) => ({
    pageId: `page-${n}`,
    type: 'document',
    title: `title ${n}`,
    status: 'active',
    snippet: 'x'.repeat(400),
    updatedAt: `2026-10-29T00:00:0${n}.000Z`,
  })
  const vocabulary = [
    { keyword: 'repo:github.com/o/r', count: 3 },
    { keyword: 'topic:pages', count: 1 },
  ]

  it('carries rows newest first, snippets clamped, then the keywords, with the line that says how to read one', () => {
    const block = packPageLately({ rows: [row(1), row(2)], vocabulary, shown: 5, snippetBytes: 40, cap: 100_000 })
    expect(block?.readWith).toContain('read_page')
    expect(block?.recent.map((r) => r.pageId)).toEqual(['page-1', 'page-2'])
    expect(block?.recent[0]!.snippet!.length).toBeLessThanOrEqual(40)
    expect(block?.vocabulary).toEqual(vocabulary)
    expect(block?.cutShort).toBe(false)
  })

  it('stops at the row that does not fit, and says the list was cut short', () => {
    const one = packPageLately({ rows: [row(1)], shown: 5, snippetBytes: 40, cap: 100_000 })!
    const cap = Buffer.byteLength(JSON.stringify(one)) + 10
    const block = packPageLately({ rows: [row(1), row(2), row(3)], shown: 5, snippetBytes: 40, cap })
    expect(block?.recent).toHaveLength(1)
    expect(block?.cutShort).toBe(true)
  })

  it('keeps an empty vocabulary as a fact, and leaves out one the cap had no room for', () => {
    expect(packPageLately({ rows: [row(1)], vocabulary: [], shown: 5, snippetBytes: 40, cap: 100_000 })?.vocabulary).toEqual([])
    const rowsOnly = packPageLately({ rows: [row(1)], shown: 5, snippetBytes: 40, cap: 100_000 })!
    const cap = Buffer.byteLength(JSON.stringify(rowsOnly)) + 16
    expect(packPageLately({ rows: [row(1)], vocabulary, shown: 5, snippetBytes: 40, cap })?.vocabulary).toBeUndefined()
  })

  it('answers nothing rather than an empty block', () => {
    expect(packPageLately({ rows: [], shown: 5, snippetBytes: 40, cap: 100_000 })).toBeUndefined()
    expect(packPageLately({ rows: [row(1)], shown: 5, snippetBytes: 40, cap: 10 })).toBeUndefined()
  })
})

describe('scopeUnshowable', () => {
  it('is false for names as they are saved now, however long', () => {
    expect(scopeUnshowable({ projectScope: ['acme-b', `p-${'x'.repeat(300)}`] })).toBe(false)
    expect(scopeUnshowable({ projectScope: [] })).toBe(false)
    expect(scopeUnshowable({})).toBe(false)
  })

  // An earlier version, or an archive, can hold a name that folding would change.
  it.each([
    ['a line feed', 'a\nb'],
    ['NEL', 'a\u0085b'],
    ['a bell', 'a\u0007'],
    ['a line separator', 'a\u2028b'],
    ['a run of spaces', 'a  b'],
    ['a space at the end', 'a '],
  ])('is true for a name with %s', (_what, name) => {
    expect(scopeUnshowable({ projectScope: ['acme-b', name] })).toBe(true)
  })
})

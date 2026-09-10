import { describe, expect, it } from 'vitest'

import { purgeOffered, purgeRefusal, showsWhatWasDestroyed } from './purge'

/*
 * The messages `purgeObject` actually throws, copied from
 * `amplify/functions/objects/handler.ts` rather than paraphrased.
 *
 * A paraphrase would pass while the screen showed "the operation failed" for
 * every one of them: what is being tested is that these exact strings are
 * recognised, so they have to be these exact strings. If the resolver's wording
 * changes, this is what says the screen stopped understanding it.
 */
const REFUSALS = {
  notEnabled:
    'purge is not enabled in this deployment: the worker that carries one out has not been' +
    ' deployed, and a request without it would destroy what a reader can see and leave the' +
    ' bytes in place for ever',
  backfillUnsettled:
    'purge cannot run until the ObjectBlob backfill has finished and settled: a file stored' +
    ' before those rows existed would be purged with its bytes left in the bucket',
  conflict: 'this file changed while the purge was being prepared; read it again and retry',
  notAPerson: 'a purge is asked for by a person; an agent cannot request one',
  notAMember: 'not an active member of this workspace',
  notTheCreator: 'a purge is for whoever placed this file, or for an administrator',
}

const creator = { memberId: 'her', role: 'member' }
const somebodyElse = { memberId: 'him', role: 'member' }
const admin = { memberId: 'them', role: 'admin' }

describe('who is offered the destruction of a file', () => {
  it('offers it to whoever placed it, without their being an admin', () => {
    expect(purgeOffered({ kind: 'file', createdByActorId: 'her', viewer: creator })).toBe(true)
  })

  it('offers it to an admin who did not place it, because the creator may have left', () => {
    expect(purgeOffered({ kind: 'file', createdByActorId: 'her', viewer: admin })).toBe(true)
    // Including a file with no recorded creator, which is otherwise a file
    // nobody could ever destroy.
    expect(purgeOffered({ kind: 'file', createdByActorId: null, viewer: admin })).toBe(true)
  })

  it('does not offer it to a member who neither placed it nor administers', () => {
    expect(purgeOffered({ kind: 'file', createdByActorId: 'her', viewer: somebodyElse })).toBe(
      false,
    )
  })

  it('does not offer it for a directory, which the resolver refuses', () => {
    expect(purgeOffered({ kind: 'directory', createdByActorId: 'her', viewer: creator })).toBe(
      false,
    )
    // Not even to an admin: the refusal is about the kind, not about the role.
    expect(purgeOffered({ kind: 'directory', createdByActorId: 'her', viewer: admin })).toBe(false)
  })

  it('does not offer it to nobody, which is what an unadmitted account is', () => {
    expect(purgeOffered({ kind: 'file', createdByActorId: 'her', viewer: null })).toBe(false)
  })

  it('treats an absent creator as nobody, the way the server compares it', () => {
    expect(purgeOffered({ kind: 'file', createdByActorId: null, viewer: creator })).toBe(false)
    expect(purgeOffered({ kind: 'file', viewer: creator })).toBe(false)
  })
})

describe('whether the pane on screen is the thing that was destroyed', () => {
  it('closes the file it destroyed', () => {
    expect(showsWhatWasDestroyed('a', 'a')).toBe(true)
  })

  it('leaves a different file open, because nothing happened to it', () => {
    expect(showsWhatWasDestroyed('a', 'b')).toBe(false)
  })

  it('closes the same file re-selected while the purge was in flight', () => {
    /*
     * The case a selection token gets wrong, and why this is not `applies`.
     *
     * Clicking A's row again starts a new episode without changing what is on
     * screen. Asked as "does this answer belong to the episode it was asked
     * from?" the answer is no and the pane stays open — showing A's title, A's
     * history and A's *Destroy the content* button, for a file that has just
     * left the listing. Asked as "is this the thing I destroyed?" it is yes,
     * because re-selecting A does not make the detail stop being A's.
     */
    const reselected = 'a'
    expect(showsWhatWasDestroyed('a', reselected)).toBe(true)
  })

  it('has nothing to close when no detail is open', () => {
    expect(showsWhatWasDestroyed('a', null)).toBe(false)
    expect(showsWhatWasDestroyed('a', undefined)).toBe(false)
    // An id is never the empty string, and an empty `showing` is not a pane.
    expect(showsWhatWasDestroyed('', null)).toBe(false)
  })
})

describe('which refusal came back', () => {
  it('tells the switch apart, and says an administrator moves it', () => {
    const refusal = purgeRefusal(REFUSALS.notEnabled)
    expect(refusal.kind).toBe('notEnabled')
    expect(refusal.guidance).toContain('An administrator turns it on')
    expect(refusal.guidance).toContain('Nothing was destroyed')
  })

  it('tells the backfill gate apart, and says to run it and wait', () => {
    const refusal = purgeRefusal(REFUSALS.backfillUnsettled)
    expect(refusal.kind).toBe('backfillUnsettled')
    expect(refusal.guidance).toContain('Run the backfill')
    expect(refusal.guidance).toContain('Nothing was destroyed')
  })

  it('tells the conflict apart, and says asking again is what to do', () => {
    const refusal = purgeRefusal(REFUSALS.conflict)
    expect(refusal.kind).toBe('conflict')
    expect(refusal.guidance).toContain('Ask again')
    expect(refusal.guidance).toContain('Nothing was destroyed')
  })

  it('tells all three ways of being the wrong caller apart from the gates', () => {
    for (const message of [REFUSALS.notAPerson, REFUSALS.notAMember, REFUSALS.notTheCreator]) {
      expect(purgeRefusal(message).kind).toBe('notAllowed')
      expect(purgeRefusal(message).guidance).toContain('Nothing was destroyed')
    }
  })

  it('gives the four their own words rather than one message four times', () => {
    const said = [
      REFUSALS.notEnabled,
      REFUSALS.backfillUnsettled,
      REFUSALS.conflict,
      REFUSALS.notTheCreator,
    ].map((message) => purgeRefusal(message).guidance)
    expect(new Set(said).size).toBe(4)
  })

  it('keeps what the server said, whichever refusal it was', () => {
    for (const message of Object.values(REFUSALS)) {
      expect(purgeRefusal(message).message).toBe(message)
    }
  })

  it('invents no advice for a failure it does not recognise', () => {
    const refusal = purgeRefusal('object not found')
    expect(refusal.kind).toBe('other')
    expect(refusal.guidance).toBeNull()
    // Still shown, because a person who pressed the button is owed the answer.
    expect(refusal.message).toBe('object not found')
  })
})

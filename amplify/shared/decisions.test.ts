import { describe, expect, it } from 'vitest'

import {
  attributedActor,
  attributedAgent,
  findingsToSupersede,
  mergedTaskFacet,
  uploadMatchesDeclaration,
  validateFinding,
} from './decisions'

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
    expect(mergedTaskFacet(done, { status: 'todo' }).status).toBe('todo')
  })

  it('defaults only when there is nothing to keep', () => {
    expect(mergedTaskFacet(undefined, {}).status).toBe('todo')
    expect(mergedTaskFacet(undefined, {}).dueAt).toBeUndefined()
  })
})

describe('findingsToSupersede', () => {
  const candidates = [
    { status: 'current', tags: ['repo:x', 'type:plan'] },
    { status: 'current', tags: ['repo:x', 'url:y', 'type:plan'] },
    { status: 'superseded', tags: ['repo:x', 'url:y', 'type:plan'] },
  ]

  it('retires only what covers every anchor', () => {
    // A finding about one anchor is not replaced by one about two.
    const retired = findingsToSupersede(candidates, ['repo:x', 'url:y'])
    expect(retired).toHaveLength(1)
    expect(retired[0]?.tags).toContain('url:y')
  })

  it('never retires something already retired', () => {
    expect(findingsToSupersede(candidates, ['repo:x']).every((f) => f.status === 'current')).toBe(true)
  })
})

describe('uploadMatchesDeclaration', () => {
  const declared = { size: 10, checksumSha256: 'abc=' }

  it('accepts bytes that match', () => {
    expect(
      uploadMatchesDeclaration({ ContentLength: 10, ChecksumSHA256: 'abc=', VersionId: 'v1' }, declared),
    ).toEqual({ ok: true })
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

  it('requires an anchor, because nothing could find it otherwise', () => {
    expect(validateFinding('plan', []).ok).toBe(false)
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

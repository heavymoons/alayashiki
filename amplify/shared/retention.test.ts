import { describe, expect, it } from 'vitest'

import { EPHEMERAL_RETENTION_DAYS } from './constants'
import { lifecycleRules } from './lifecycle'
import {
  ARTIFACT_PREFIX,
  artifactKey,
  asRetention,
  epochSeconds,
  readWindow,
  retentionExpiry,
} from './retention'

const at = new Date('2026-09-03T00:00:00.000Z')

describe('which prefix bytes land under', () => {
  it('separates the two kinds, because a lifecycle rule can only read a prefix', () => {
    expect(artifactKey('ephemeral', 'art-1')).toBe('ephemeral/art-1')
    // `committed/` keeps its name: every key and every revision already written
    // says it, and renaming it would mean rewriting history to match a word.
    expect(artifactKey('permanent', 'art-1')).toBe('committed/art-1')
  })

  it('refuses a value it does not recognise rather than guessing', () => {
    expect(asRetention(null, 'permanent')).toBe('permanent')
    expect(asRetention(undefined, 'ephemeral')).toBe('ephemeral')
    expect(asRetention('', 'ephemeral')).toBe('ephemeral')
    expect(asRetention('permanent', 'ephemeral')).toBe('permanent')
    // The two answers differ in whether the bytes exist next week. A typo
    // quietly resolved to a default is found only once they are gone.
    expect(() => asRetention('for ever', 'permanent')).toThrow(/ephemeral, permanent/)
  })
})

describe('when the bytes stop being readable', () => {
  it('gives ephemeral bytes exactly the fixed period', () => {
    expect(retentionExpiry('ephemeral', at)).toBe(
      new Date(at.getTime() + EPHEMERAL_RETENTION_DAYS * 86_400_000).toISOString(),
    )
  })

  it('gives permanent bytes no deadline at all, rather than a distant one', () => {
    // A sentinel far in the future would be a deadline every reader has to know
    // to disbelieve.
    expect(retentionExpiry('permanent', at)).toBeUndefined()
  })

  it('converts to the seconds a TTL understands', () => {
    // Milliseconds, or a string, are accepted by DynamoDB and then silently
    // never fire.
    expect(epochSeconds('2026-09-03T00:00:00.000Z')).toBe(1_788_393_600)
    // Rounded down, so the row never goes before the moment it names.
    expect(epochSeconds('2026-09-03T00:00:00.999Z')).toBe(1_788_393_600)
  })
})

describe('whether a link may be issued, and for how long', () => {
  const deadline = '2026-09-10T00:00:00.000Z'
  const max = 300

  it('leaves bytes without a deadline on the full window', () => {
    expect(readWindow(undefined, at, max)).toEqual({ ok: true, expiresInSeconds: max })
  })

  it('gives the full window while the deadline is far off', () => {
    expect(readWindow(deadline, new Date('2026-09-09T00:00:00.000Z'), max)).toEqual({
      ok: true,
      expiresInSeconds: max,
    })
  })

  it('caps the link at what is left, rather than merely checking it', () => {
    // A five-minute link issued a second before expiry would read the bytes for
    // five minutes after they were meant to be gone, which makes the deadline
    // approximate in exactly the way a deadline must not be.
    expect(readWindow(deadline, new Date('2026-09-09T23:59:59.000Z'), max)).toEqual({
      ok: true,
      expiresInSeconds: 1,
    })
  })

  it('answers the same on both sides of the moment itself', () => {
    expect(readWindow(deadline, new Date('2026-09-09T23:59:58.000Z'), max)).toMatchObject({
      ok: true,
    })
    // At the deadline exactly, and after it, there is nothing to hand out.
    expect(readWindow(deadline, new Date(deadline), max)).toMatchObject({ ok: false })
    expect(readWindow(deadline, new Date('2026-09-10T00:00:01.000Z'), max)).toMatchObject({
      ok: false,
    })
  })

  it('refuses inside the last second, where a link would have no life to give', () => {
    // Under a second left rounds to none, and a link good for zero seconds is
    // not a shorter link — it is a link that cannot be followed.
    expect(readWindow(deadline, new Date('2026-09-09T23:59:59.999Z'), max)).toMatchObject({
      ok: false,
    })
  })

  it('refuses when the recorded deadline cannot be read', () => {
    // Not a reason to hand the bytes over.
    expect(readWindow('some time next week', at, max)).toMatchObject({ ok: false })
  })
})

describe('what the bucket collects on its own, if nothing else does', () => {
  const rules = lifecycleRules()
  const ephemeral = rules.find((rule) => rule.prefix === ARTIFACT_PREFIX.ephemeral)

  it('expires ephemeral bytes on both the current version and the ones under it', () => {
    // A backstop rather than the mechanism: on a versioned bucket an expiration
    // writes a delete marker and only then starts the noncurrent clock, so
    // seven and seven keeps the bytes for fourteen days. What makes the deadline
    // exact is the sweep in `reconcile`. Both numbers still have to be here —
    // without the second, the versions under the marker would never go at all,
    // and a revision names a version id, which reads straight past a marker.
    expect(ephemeral).toMatchObject({
      status: 'Enabled',
      expirationInDays: EPHEMERAL_RETENTION_DAYS,
      noncurrentVersionExpiration: { noncurrentDays: EPHEMERAL_RETENTION_DAYS },
    })
  })

  it('lets no rule reach the permanent prefix', () => {
    // A rule that could reach it would eventually take away what a revision
    // points at, and history would start lying about what it names.
    for (const rule of rules) {
      expect(ARTIFACT_PREFIX.permanent.startsWith(rule.prefix)).toBe(false)
      expect(rule.prefix).not.toBe('')
    }
  })
})

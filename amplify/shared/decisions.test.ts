import { describe, expect, it } from 'vitest'

import { MAX_WORKSPACE_DESCRIPTION_BYTES } from './constants'
import {
  latelyAffordable,
  latelyDeadline,
  latelyReachesCaller,
  wantsLately,
  MAX_PROJECT_SCOPE,
  carriesLately,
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
  attributedActor,
  attributedAgent,
  displayNameIssue,
  localeFromAcceptLanguage,
  normalizeProjectScope,
  openCursor,
  redactionCaller,
  scopeFromForm,
  sealCursor,
  validateDisplayName,
  validateLocale,
  validateWorkspaceDescription,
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

/**
 * Which key a redaction is held to (#231). The same trust as attribution: a
 * browser's claim about a key is discarded, and only the MCP handler — the
 * one IAM caller — names one, which it must.
 */
describe('the caller a redaction checks', () => {
  it('is a signed-in person\'s session, whatever key they name', () => {
    expect(redactionCaller(cognito, 'somebody-elses-hash')).toEqual({ via: 'session' })
    expect(redactionCaller(cognito, undefined)).toEqual({ via: 'session' })
    // The subject decides even beside an IAM identity, as it does for the actor.
    expect(redactionCaller({ ...cognito, ...iam }, 'hash')).toEqual({ via: 'session' })
  })

  it('is the key the MCP handler names, and only one it names', () => {
    expect(redactionCaller(iam, 'hash-1')).toEqual({ via: 'key', tokenHash: 'hash-1' })
    for (const credential of [undefined, null, '']) expect(redactionCaller(iam, credential)).toBeNull()
  })

  it('is nobody without an identity', () => {
    expect(redactionCaller(null, 'hash-1')).toBeNull()
    expect(redactionCaller(undefined, 'hash-1')).toBeNull()
    expect(redactionCaller({}, 'hash-1')).toBeNull()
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

describe('validateDisplayName', () => {
  it('trims what it keeps', () => {
    expect(validateDisplayName('  Ishinao  ')).toBe('Ishinao')
    expect(validateDisplayName('石野 直')).toBe('石野 直')
  })

  it('takes an empty name, or one of only spaces, as removing it', () => {
    expect(validateDisplayName('')).toBeUndefined()
    expect(validateDisplayName('   ')).toBeUndefined()
    expect(validateDisplayName('　')).toBeUndefined()
  })

  it('refuses a line break or another control character, at either end too', () => {
    expect(() => validateDisplayName('a\nb')).toThrow(/invalid display name: it is one line/)
    expect(() => validateDisplayName('name\n')).toThrow(/one line/)
    expect(() => validateDisplayName('\tname')).toThrow(/one line/)
    expect(() => validateDisplayName('a b')).toThrow(/one line/)
    expect(() => validateDisplayName('a\u0000b')).toThrow(/one line/)
    expect(displayNameIssue('a\rb')).toEqual({ kind: 'lineBreak' })
  })

  it('allows 64 characters and refuses 65', () => {
    expect(validateDisplayName('a'.repeat(64))).toBe('a'.repeat(64))
    expect(() => validateDisplayName('a'.repeat(65))).toThrow(/at most 64 characters; got 65/)
    // Counted after trimming.
    expect(validateDisplayName(` ${'a'.repeat(64)} `)).toBe('a'.repeat(64))
  })

  it('counts an emoji as one character, not two UTF-16 units', () => {
    // 32 emoji are 64 UTF-16 units but 32 characters, and 128 bytes.
    const emoji = '😀'.repeat(32)
    expect(validateDisplayName(emoji)).toBe(emoji)
    expect(displayNameIssue('😀'.repeat(33))).toEqual({ kind: 'tooManyBytes', bytes: 132, max: 128 })
  })

  it('allows 128 bytes of UTF-8 and refuses 129, whatever the character count', () => {
    // あ is 3 bytes: 42 of them are 126 bytes, plus "ab" is 128.
    expect(validateDisplayName(`${'あ'.repeat(42)}ab`)).toBe(`${'あ'.repeat(42)}ab`)
    expect(() => validateDisplayName(`${'あ'.repeat(42)}abc`)).toThrow(/at most 128 bytes of UTF-8; got 129/)
    // 43 characters, well under 64, are still 129 bytes.
    expect(displayNameIssue('あ'.repeat(43))).toEqual({ kind: 'tooManyBytes', bytes: 129, max: 128 })
  })

  it('reports the character limit before the byte limit', () => {
    expect(displayNameIssue('あ'.repeat(65))).toEqual({ kind: 'tooLong', length: 65, max: 64 })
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
 * other agents did. A person on the web has the page listings — the same
 * information, presented properly — so the answer to a write is not where they
 * should meet it, and the reads behind it are spent on a field their page
 * never renders.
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

import { describe, expect, it } from 'vitest'

import { MAX_ANCHOR_SOURCE_CHARS } from './constants'

import {
  captureRoutingTags,
  isOverBroad,
  isRedundant,
  isoWeek,
  normalizeTags,
  repoTag,
  similarTags,
  suggestTags,
  topicPairs,
  urlTag,
  vocabularyTargets,
  weekAttribute,
} from './vocabulary'

describe('repoTag', () => {
  it('reads the same repository out of either remote form', () => {
    const ssh = repoTag('git@github.com:heavymoons/alayashiki.git')
    const https = repoTag('https://github.com/heavymoons/alayashiki.git')
    // An agent has whichever form the remote happens to hold; both have to land
    // on one tag or the anchor stops anchoring.
    expect(ssh).toBe('repo:github.com/heavymoons/alayashiki')
    expect(https).toBe(ssh)
  })

  it('works for hosts other than GitHub', () => {
    expect(repoTag('git@gitlab.com:team/thing.git')).toBe('repo:gitlab.com/team/thing')
  })

  it('reports what it cannot read rather than inventing a tag', () => {
    expect(repoTag('not a remote')).toBeNull()
  })
})

describe('urlTag', () => {
  it('drops the query and fragment so one document is one tag', () => {
    const bookmarked = urlTag('https://docs.example.com/a/b')
    const fromSearch = urlTag('https://docs.example.com/a/b?utm_source=x#section-2')
    expect(fromSearch).toBe(bookmarked)
  })

  it('ignores www and trailing slashes', () => {
    expect(urlTag('https://www.example.com/page/')).toBe('url:example.com/page')
  })

  it('refuses anything that is not http(s)', () => {
    expect(urlTag('file:///Users/me/secret.txt')).toBeNull()
  })
})

describe('a path that is mostly slashes', () => {
  /*
   * The shape that made the trailing-slash trim quadratic: a run of slashes
   * with something after it, so a backtracking engine restarts the match at
   * every position and fails at the end of each. These assert the answer, and
   * the time they take is the point — a hundred thousand slashes used to cost
   * four seconds, and the cap and the single walk together make that the same
   * work as any other refusal.
   */
  const runOf = (slashes: number) => 'https://example.com/a' + '/'.repeat(slashes) + 'x'

  it('is trimmed from the end once, whatever lies in front of it', () => {
    expect(urlTag('https://example.com/a' + '/'.repeat(300))).toBe('url:example.com/a')
    expect(urlTag(runOf(300))).toBe('url:example.com/a' + '/'.repeat(300) + 'x')
  })

  it('answers a run that would once have taken seconds, in the time a refusal takes', () => {
    const started = Date.now()
    expect(urlTag(runOf(100_000))).toBeNull()
    expect(repoTag(runOf(100_000))).toBeNull()
    // Generous enough not to fail on a loaded machine, and far under the four
    // seconds one of these cost before: this can only pass if neither the trim
    // nor anything before it walks the string more than a few times.
    expect(Date.now() - started).toBeLessThan(1_000)
  })

  it('refuses a source longer than an anchor may be, before normalising it', () => {
    const under = 'https://example.com/' + 'a'.repeat(MAX_ANCHOR_SOURCE_CHARS - 21)
    expect(under.length).toBeLessThanOrEqual(MAX_ANCHOR_SOURCE_CHARS)
    expect(urlTag(under)).not.toBeNull()
    expect(urlTag('https://example.com/' + 'a'.repeat(MAX_ANCHOR_SOURCE_CHARS))).toBeNull()
    expect(repoTag('git@github.com:owner/' + 'a'.repeat(MAX_ANCHOR_SOURCE_CHARS))).toBeNull()
  })

  it('still trims both ends of a repository path', () => {
    expect(repoTag('https://github.com//owner/name//')).toBe('repo:github.com/owner/name')
  })
})

describe('suggestTags', () => {
  it('yields both the page and its repository for a GitHub URL', () => {
    const { tags } = suggestTags({ urls: ['https://github.com/heavymoons/alayashiki/issues/4'] })
    // "work on this issue" and "work on this repository" are different
    // questions; collapsing them loses the second.
    expect(tags).toContain('url:github.com/heavymoons/alayashiki/issues/4')
    expect(tags).toContain('repo:github.com/heavymoons/alayashiki')
  })

  it('maps a synonym onto the controlled vocabulary', () => {
    expect(suggestTags({ type: 'ADR' }).tags).toEqual(['type:decision'])
    expect(suggestTags({ type: '議事録' }).tags).toEqual(['type:meeting'])
    expect(suggestTags({ status: 'outdated' }).tags).toEqual(['status:superseded'])
  })

  it('reports an unmapped type instead of guessing', () => {
    const { tags, dropped } = suggestTags({ type: 'vibes' })
    expect(tags).toEqual([])
    expect(dropped[0]?.reason).toMatch(/decision/)
  })

  it('folds a project name written two ways onto one tag', () => {
    expect(suggestTags({ project: 'Alayashiki Core' }).tags).toEqual(['project:alayashiki-core'])
    expect(suggestTags({ project: 'ａｌａｙａｓｈｉｋｉ　core' }).tags).toEqual([
      'project:alayashiki-core',
    ])
  })

  it('keeps unfamiliar namespaces rather than refusing the work', () => {
    expect(suggestTags({ extra: ['Client:ACME Corp'] }).tags).toEqual(['client:acme-corp'])
  })

  it('never repeats a tag', () => {
    const { tags } = suggestTags({
      gitRemote: 'git@github.com:heavymoons/alayashiki.git',
      urls: ['https://github.com/heavymoons/alayashiki'],
    })
    expect(tags.filter((t) => t.startsWith('repo:'))).toHaveLength(1)
  })
})

describe('normalizeTags', () => {
  it('applies the same folding to tags that arrive on a write', () => {
    expect(normalizeTags(['Project:Alayashiki Core'])).toEqual(['project:alayashiki-core'])
  })

  it('leaves machine-maintained namespaces untouched', () => {
    // These carry ids. Folding their case would break the row they point at.
    const machine = [
      'userId:87542A98-3051',
      'objectId:AB-CD',
      'agent:Claude Code',
      'user:XY',
      // And the namespace itself has a capital in it, so folding would file
      // every finished task under a tag nothing queries.
      'finishedBy:87542A98-3051',
    ]
    expect(normalizeTags(machine)).toEqual(machine)
  })
})

describe('captureRoutingTags', () => {
  it('keeps a tag that already names a namespace, rather than burying it', () => {
    // This is the whole defect: `project:repo:github.com/...` matches nothing
    // anybody will ever search for, so the task is written and then lost.
    expect(captureRoutingTags(['repo:github.com/heavymoons/alayashiki'])).toEqual([
      'repo:github.com/heavymoons/alayashiki',
    ])
    expect(captureRoutingTags(['url:example.com/a', 'project:alayashiki'])).toEqual([
      'url:example.com/a',
      'project:alayashiki',
    ])
  })

  it('folds and de-duplicates, so the count the line limit is drawn from is the real one', () => {
    expect(captureRoutingTags(['Project:Alayashiki', ' project:alayashiki ', ''])).toEqual([
      'project:alayashiki',
    ])
  })

  it('refuses a tag that would decide who does the task', () => {
    // capture writes into inbox and settles nothing. One carrying context:agent
    // would skip the triage claim_task exists to require.
    expect(() => captureRoutingTags(['project:x', 'context:agent'])).toThrow(/context:agent/)
    expect(() => captureRoutingTags(['user:member-1'])).toThrow(/decides nothing/)
    expect(() => captureRoutingTags(['userId:member-1'])).toThrow(/decides nothing/)
    // Nothing is finished at the moment it is written down, and this tag is
    // written by the transaction that finishes it rather than by a caller.
    expect(() => captureRoutingTags(['finishedBy:member-1'])).toThrow(/decides nothing/)
  })
})

describe('similarTags', () => {
  const known = [
    { tag: 'project:alayashiki', count: 40, lastUsedAt: '2026-08-29T00:00:00.000Z' },
    { tag: 'project:ampless', count: 12 },
    { tag: 'type:decision', count: 5 },
  ]

  it('offers the established name when a near-duplicate is about to be minted', () => {
    // Normalisation cannot merge these: the difference is a person's choice of
    // name, not a difference in form.
    const [best] = similarTags('project:alayashiki-本体', known)
    expect(best?.tag).toBe('project:alayashiki')
    expect(best?.count).toBe(40)
  })

  it('stays inside the namespace', () => {
    expect(similarTags('type:decisions', known).map((s) => s.tag)).toEqual(['type:decision'])
  })

  it('says nothing when nothing is close', () => {
    expect(similarTags('project:completely-unrelated', known)).toEqual([])
  })

  it('does not offer the candidate back to itself', () => {
    expect(similarTags('project:ampless', known)).toEqual([])
  })
})

describe('isoWeek', () => {
  it('groups a week together across the month boundary', () => {
    expect(isoWeek(new Date('2026-08-31T00:00:00Z'))).toBe(isoWeek(new Date('2026-09-04T00:00:00Z')))
  })

  it('puts the turn of the year in the week owning its Thursday', () => {
    // 2026-12-31 is a Thursday, so it belongs to 2026's last week, and
    // 2027-01-01 (Friday) belongs to the same one.
    expect(isoWeek(new Date('2026-12-31T00:00:00Z'))).toBe(isoWeek(new Date('2027-01-01T00:00:00Z')))
  })

  it('produces an attribute name an update expression accepts', () => {
    // Expression identifiers cannot start with a digit or contain a hyphen.
    expect(weekAttribute(isoWeek(new Date('2026-08-29T00:00:00Z')))).toMatch(/^w\d{4}W\d{2}$/)
  })
})

describe('similarTags ranking', () => {
  const known = [
    { tag: 'project:alayashiki-old', count: 300, recentCount: 0 },
    { tag: 'project:alayashiki-now', count: 9, recentCount: 7 },
  ]

  it('prefers the name in active use over the one that used to be busy', () => {
    const [best] = similarTags('project:alayashiki-nows', known, { threshold: 0.5 })
    expect(best?.tag).toBe('project:alayashiki-now')
  })
})

describe('isOverBroad', () => {
  it('is about what a tag fails to exclude, not how often it appears', () => {
    // 40 uses out of 50 objects: "not this" is almost nothing.
    expect(isOverBroad(40, 50)).toBe(true)
    // The same 40 uses across a larger workspace still excludes most of it.
    expect(isOverBroad(40, 500)).toBe(false)
  })

  it('says nothing about a workspace too small to judge', () => {
    // Everything looks over-broad when there are five objects.
    expect(isOverBroad(5, 5)).toBe(false)
    expect(isOverBroad(19, 19)).toBe(false)
  })
})

describe('isRedundant', () => {
  it('flags a tag that never appears without another', () => {
    expect(isRedundant(20, 20)).toBe(true)
    expect(isRedundant(19, 20)).toBe(true)
  })

  it('leaves a tag that stands on its own sometimes', () => {
    expect(isRedundant(15, 20)).toBe(false)
  })

  it('will not judge a pair it has barely seen', () => {
    // Two objects agreeing proves nothing.
    expect(isRedundant(2, 2)).toBe(false)
  })
})

describe('topicPairs', () => {
  it('pairs subjects with each other', () => {
    expect(topicPairs(['topic:cursor', 'topic:pagination'])).toEqual(['topic:cursor|topic:pagination'])
  })

  it('gives one pair one name however it arrives', () => {
    expect(topicPairs(['topic:pagination', 'topic:cursor'])).toEqual(
      topicPairs(['topic:cursor', 'topic:pagination']),
    )
  })

  it('ignores namespaces that say where a record is filed', () => {
    // Sharing a project is not being related.
    expect(topicPairs(['project:alayashiki', 'repo:github.com/x/y', 'type:decision'])).toEqual([])
    expect(topicPairs(['project:alayashiki', 'topic:cursor'])).toEqual([])
  })

  it('grows with the square, which is why only topics pair', () => {
    expect(topicPairs(['topic:a', 'topic:b', 'topic:c'])).toHaveLength(3)
  })
})

describe('topicPairs as a difference', () => {
  const delta = (before: string[], after: string[]) => {
    const from = new Set(topicPairs(before))
    const to = new Set(topicPairs(after))
    return {
      added: [...to].filter((p) => !from.has(p)),
      removed: [...from].filter((p) => !to.has(p)),
    }
  }

  it('does not re-count a pair that already existed', () => {
    // Adding a third topic must not make a|b rise again. A tally would, and
    // then redundancy — which divides a pair by an object count — compares two
    // different things.
    expect(delta(['topic:a', 'topic:b'], ['topic:a', 'topic:b', 'topic:c'])).toEqual({
      added: ['topic:a|topic:c', 'topic:b|topic:c'],
      removed: [],
    })
  })

  it('falls when a write breaks the pair', () => {
    expect(delta(['topic:a', 'topic:b'], ['topic:a'])).toEqual({
      added: [],
      removed: ['topic:a|topic:b'],
    })
  })

  it('breaks every pair when an object goes', () => {
    expect(delta(['topic:a', 'topic:b'], []).removed).toEqual(['topic:a|topic:b'])
  })

  it('moves nothing when only filing tags change', () => {
    expect(delta(['topic:a', 'project:x'], ['topic:a', 'project:y'])).toEqual({
      added: [],
      removed: [],
    })
  })
})

describe('vocabularyTargets', () => {
  it('names the tags first and the pairs they make after', () => {
    expect(vocabularyTargets(['topic:b', 'topic:a'])).toEqual([
      { kind: 'tag', key: 'topic:b' },
      { kind: 'tag', key: 'topic:a' },
      { kind: 'pair', key: 'topic:a|topic:b' },
    ])
  })

  it('answers the same list to the same tags, which is what a position means', () => {
    // A job's progress is an index into this. Two invocations days apart have
    // nothing but the stored tags to rebuild it from, so a list that depended on
    // anything else would resume somewhere it had never been.
    const tags = ['project:x', 'topic:a', 'topic:b', 'topic:c']
    expect(vocabularyTargets(tags)).toEqual(vocabularyTargets([...tags]))
  })

  it('counts what a delete at the tag limit owes', () => {
    // Forty tags, all of them subjects: 40 rows and the 780 pairs they form.
    // This is the number that decides the work cannot happen in the request's
    // own transaction.
    const tags = Array.from({ length: 40 }, (_, i) => `topic:t${String(i).padStart(2, '0')}`)
    expect(vocabularyTargets(tags)).toHaveLength(40 + 780)
  })

  it('leaves filing tags without pairs', () => {
    expect(vocabularyTargets(['project:x', 'type:decision'])).toEqual([
      { kind: 'tag', key: 'project:x' },
      { kind: 'tag', key: 'type:decision' },
    ])
  })
})

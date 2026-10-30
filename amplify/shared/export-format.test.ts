import { describe, expect, it } from 'vitest'

import {
  FORMAT_VERSION,
  PRE_WIKI_REFUSAL,
  markdownIndex,
  nameProblems,
  pageMarkdown,
  pagePath,
  pageProblems,
  sequenceProblems,
  serialise,
  sha256Hex,
  verifyArchive,
} from './export-format'
import type { ArchiveCounts, ArchiveName, ArchivePage, ArchiveSequence, Manifest } from './export-format'

type Files = Map<string, Buffer>

/**
 * The verifier, one rule at a time.
 *
 * Every case starts from an archive that verifies and breaks exactly one thing,
 * so a case that passes says that rule is checked, and a regression in one rule
 * fails one case rather than all of them.
 */

const document = (): ArchivePage => ({
  pageId: 'p-doc',
  type: 'document',
  status: 'active',
  title: 'Home',
  currentRevisionId: 'r2',
  createdAt: '2026-10-01T00:00:00.000Z',
  updatedAt: '2026-10-03T00:00:00.000Z',
  createdByActorId: 'a',
  lastEditedByActorId: 'a',
  commentCount: 2,
  activeCommentCount: 1,
  keywords: [{ keyword: 'design', linkedAt: '2026-10-02T00:00:00.000Z' }, { keyword: '#1' }],
  revisions: [
    { revisionId: 'r1', title: 'Home', type: 'document', content: 'first', createdAt: '2026-10-01T00:00:00.000Z', createdByActorId: 'a' },
    {
      revisionId: 'r2',
      parentRevisionId: 'r1',
      title: 'Home',
      type: 'document',
      content: 'see [[Design]] and #1',
      createdAt: '2026-10-02T00:00:00.000Z',
      createdByActorId: 'a',
    },
  ],
  comments: [
    {
      commentId: 'c1',
      kind: 'comment',
      body: 'taken in',
      status: 'inactive',
      resolvedRevisionId: 'r2',
      hiddenAt: '2026-10-02T00:00:00.000Z',
      hiddenByActorId: 'a',
      createdAt: '2026-10-01T12:00:00.000Z',
      createdByActorId: 'a',
    },
    { commentId: 'c2', kind: 'comment', body: 'still open', status: 'active', createdAt: '2026-10-03T00:00:00.000Z', createdByActorId: 'a' },
  ],
})

const issue = (): ArchivePage => ({
  pageId: 'p-issue',
  type: 'issue',
  status: 'inactive',
  title: 'Fix it',
  issueNumber: 1,
  currentRevisionId: 'r1',
  createdAt: '2026-10-01T00:00:00.000Z',
  updatedAt: '2026-10-04T00:00:00.000Z',
  createdByActorId: 'a',
  lastEditedByActorId: 'a',
  commentCount: 0,
  activeCommentCount: 0,
  keywords: [],
  revisions: [{ revisionId: 'r1', title: 'Fix it', type: 'issue', content: 'broken', createdAt: '2026-10-01T00:00:00.000Z', createdByActorId: 'a' }],
  comments: [
    { commentId: 'e1', kind: 'event', body: 'status: active → inactive', fromStatus: 'active', toStatus: 'inactive', createdAt: '2026-10-02T00:00:00.000Z', createdByActorId: 'a' },
    { commentId: 'e2', kind: 'event', body: 'status: inactive → active', fromStatus: 'inactive', toStatus: 'active', createdAt: '2026-10-03T00:00:00.000Z', createdByActorId: 'a' },
    { commentId: 'e3', kind: 'event', body: 'status: active → inactive', fromStatus: 'active', toStatus: 'inactive', createdAt: '2026-10-04T00:00:00.000Z', createdByActorId: 'a' },
  ],
})

const gone = (): ArchivePage => ({
  pageId: 'p-gone',
  type: 'document',
  status: 'active',
  title: 'Old',
  currentRevisionId: 'r2',
  createdAt: '2026-10-01T00:00:00.000Z',
  updatedAt: '2026-10-05T00:00:00.000Z',
  deletedAt: '2026-10-05T00:00:00.000Z',
  commentCount: 0,
  activeCommentCount: 0,
  keywords: [],
  revisions: [
    { revisionId: 'r1', title: 'Old', type: 'document', content: 'was [[Design]]', createdAt: '2026-10-01T00:00:00.000Z', createdByActorId: 'a' },
    { revisionId: 'r2', parentRevisionId: 'r1', title: 'Old', type: 'document', content: '', createdAt: '2026-10-05T00:00:00.000Z', createdByActorId: 'a' },
  ],
  comments: [],
})

const basePages = (): ArchivePage[] => [document(), issue(), gone()]

const baseNames = (): ArchiveName[] => [
  { name: 'n:1', pageId: 'p-issue', createdAt: '2026-10-01T00:00:00.000Z' },
  { name: 't:home', pageId: 'p-doc', createdAt: '2026-10-01T00:00:00.000Z' },
]

const baseSequences = (): ArchiveSequence[] => [
  { name: 'issue', value: 3 },
  { name: 'seeds', completedAt: '2026-10-01T00:00:00.000Z' },
]

const counts = (pages: ArchivePage[], extra: Partial<ArchiveCounts> = {}): ArchiveCounts => ({
  pages: pages.length,
  deletedPages: pages.filter((page) => page.deletedAt).length,
  revisions: pages.reduce((n, page) => n + page.revisions.length, 0),
  comments: pages.reduce((n, page) => n + page.comments.filter((c) => c.kind === 'comment').length, 0),
  hiddenComments: pages.reduce((n, page) => n + page.comments.filter((c) => c.kind === 'comment' && c.status === 'inactive').length, 0),
  events: pages.reduce((n, page) => n + page.comments.filter((c) => c.kind === 'event').length, 0),
  names: 2,
  sequences: 2,
  auditEvents: 1,
  ...extra,
})

/** Lays out an archive, and a manifest that describes it exactly. */
const build = (
  pages: ArchivePage[] = basePages(),
  change: (files: Files, manifest: Manifest) => void = () => undefined,
  lists: { names?: ArchiveName[]; sequences?: ArchiveSequence[] } = {},
): Files => {
  const files: Files = new Map()
  const names = lists.names ?? baseNames()
  const sequences = lists.sequences ?? baseSequences()
  files.set('workspace.json', Buffer.from(serialise({ label: 'me', purpose: 'personal' })))
  files.set('audit.json', Buffer.from(serialise([{ eventId: 'e', occurredAt: 't', actorId: 'a', action: 'purge' }])))
  files.set('names.json', Buffer.from(serialise(names)))
  files.set('sequence.json', Buffer.from(serialise(sequences)))
  for (const page of pages) files.set(pagePath(page.pageId), Buffer.from(serialise(page)))
  files.set('markdown/index.md', Buffer.from('# index\n'))

  const manifest: Manifest = {
    formatVersion: FORMAT_VERSION,
    exportId: 'exp-1',
    exportedAt: 't0',
    completedAt: 't1',
    source: { purpose: 'personal' },
    actors: [{ actorId: 'a', member: true }],
    counts: counts(pages, { names: names.length, sequences: sequences.length }),
    files: [],
  }
  change(files, manifest)
  if (manifest.files.length === 0) {
    manifest.files = [...files.keys()]
      .filter((path) => path !== 'manifest.json')
      .sort()
      .map((path) => ({ path, size: files.get(path)!.length, sha256: sha256Hex(files.get(path)!) }))
  }
  if (!files.has('manifest.json')) files.set('manifest.json', Buffer.from(serialise(manifest)))
  return files
}

const verify = (files: Files) => verifyArchive(async (path) => files.get(path))

const problemsOf = async (files: Files) => (await verify(files)).problems

/** The archive with one page changed, and everything else — the manifest included — consistent with it. */
const withPage = (pageId: string, change: (page: ArchivePage) => void, lists?: Parameters<typeof build>[2]) =>
  build(
    basePages().map((page) => {
      if (page.pageId === pageId) change(page)
      return page
    }),
    undefined,
    lists,
  )

describe('verifyArchive', () => {
  it('passes an archive that is whole', async () => {
    const result = await verify(build())
    expect(result.problems).toEqual([])
    expect(result.ok).toBe(true)
    expect(result.manifest?.exportId).toBe('exp-1')
  })

  it('refuses an archive with no manifest', async () => {
    const files = build()
    files.delete('manifest.json')
    const result = await verify(files)
    expect(result.ok).toBe(false)
    expect(result.problems).toEqual([expect.objectContaining({ path: 'manifest.json', problem: expect.stringMatching(/^missing/) })])
  })

  it('refuses a manifest that is not JSON', async () => {
    const files = build()
    files.set('manifest.json', Buffer.from('{ nope'))
    expect(await problemsOf(files)).toEqual([expect.objectContaining({ path: 'manifest.json', problem: expect.stringMatching(/not a JSON object/) })])
  })

  it('refuses version 1 as the archive of the model before the wiki, and says so', async () => {
    const files = build(undefined, (_files, manifest) => {
      manifest.formatVersion = 1
    })
    expect(await problemsOf(files)).toEqual([{ path: 'manifest.json', problem: PRE_WIKI_REFUSAL }])
    expect(PRE_WIKI_REFUSAL).toMatch(/^formatVersion 1 is an archive of the model before the wiki/)
    expect(PRE_WIKI_REFUSAL).toMatch(/cannot be imported/)
  })

  it('refuses a format version it does not know', async () => {
    const files = build(undefined, (_files, manifest) => {
      manifest.formatVersion = FORMAT_VERSION + 1
    })
    expect(await problemsOf(files)).toEqual([
      expect.objectContaining({ path: 'manifest.json', problem: expect.stringMatching(/formatVersion 3 is not one this reader knows/) }),
    ])
  })

  it('names a file whose contents changed by one byte', async () => {
    const files = build()
    const changed = Buffer.from(files.get(pagePath('p-doc'))!)
    changed[10] = changed[10]! ^ 1
    files.set(pagePath('p-doc'), changed)
    expect(await problemsOf(files)).toContainEqual(
      expect.objectContaining({ path: pagePath('p-doc'), problem: expect.stringMatching(/^sha256 is .*; the manifest says/) }),
    )
  })

  it('names a file whose size is not what the manifest says', async () => {
    const files = build()
    files.set('markdown/index.md', Buffer.from('# index\nmore\n'))
    expect(await problemsOf(files)).toContainEqual(
      expect.objectContaining({ path: 'markdown/index.md', problem: expect.stringMatching(/^size is 13 bytes; the manifest says 8/) }),
    )
  })

  it('names a listed file that is not there', async () => {
    const files = build()
    files.delete('markdown/index.md')
    expect(await problemsOf(files)).toContainEqual({ path: 'markdown/index.md', problem: 'listed in the manifest but not in the archive' })
  })

  it('names a page file that is not JSON', async () => {
    const files = build(undefined, (all) => {
      all.set(pagePath('p-doc'), Buffer.from('{ broken'))
    })
    expect(await problemsOf(files)).toContainEqual(
      expect.objectContaining({ path: pagePath('p-doc'), problem: expect.stringMatching(/^not valid JSON/) }),
    )
  })

  it('refuses a manifest that lists an unsafe path or itself', async () => {
    const files = build(undefined, (all, manifest) => {
      manifest.files = [...all.keys()]
        .sort()
        .map((path) => ({ path, size: all.get(path)!.length, sha256: sha256Hex(all.get(path)!) }))
      manifest.files.push({ path: '../etc/passwd', size: 1, sha256: 'x' }, { path: 'manifest.json', size: 1, sha256: 'x' })
    })
    const problems = await problemsOf(files)
    expect(problems).toContainEqual(expect.objectContaining({ problem: expect.stringMatching(/^not a usable file entry/) }))
    expect(problems).toContainEqual({ path: 'manifest.json', problem: 'the manifest lists itself' })
  })

  it('requires workspace.json, audit.json, names.json and sequence.json', async () => {
    const files = build(undefined, (all) => {
      for (const path of ['workspace.json', 'audit.json', 'names.json', 'sequence.json']) all.delete(path)
    })
    const problems = await problemsOf(files)
    for (const path of ['workspace.json', 'audit.json', 'names.json', 'sequence.json']) {
      expect(problems).toContainEqual({ path, problem: 'not listed in the manifest' })
    }
  })

  it('names a page file that holds a different page', async () => {
    const files = build(undefined, (all) => {
      all.set(pagePath('p-other'), all.get(pagePath('p-gone'))!)
      all.delete(pagePath('p-gone'))
    })
    expect(await problemsOf(files)).toContainEqual({ path: pagePath('p-other'), problem: `names page p-gone, which belongs at ${pagePath('p-gone')}` })
  })

  it('names a chain that breaks', async () => {
    const files = withPage('p-doc', (page) => {
      page.revisions = page.revisions.filter((revision) => revision.revisionId !== 'r1')
    })
    expect(await problemsOf(files)).toContainEqual({
      path: pagePath('p-doc'),
      problem: 'the chain breaks: revision r1 is named as a parent but is not in the archive',
    })
  })

  it('names a currentRevisionId that is not among the revisions', async () => {
    const files = withPage('p-doc', (page) => {
      page.currentRevisionId = 'r9'
    })
    expect(await problemsOf(files)).toContainEqual({ path: pagePath('p-doc'), problem: 'currentRevisionId r9 is not among its revisions' })
  })

  it('names a chain that loops', async () => {
    const files = withPage('p-doc', (page) => {
      page.revisions[0]!.parentRevisionId = 'r2'
    })
    expect(await problemsOf(files)).toContainEqual({ path: pagePath('p-doc'), problem: 'the chain loops at revision r2' })
  })

  it('names a revision that is not on the chain', async () => {
    const files = withPage('p-doc', (page) => {
      page.revisions.push({ ...page.revisions[1]!, revisionId: 'r3', parentRevisionId: 'r2' })
    })
    expect(await problemsOf(files)).toContainEqual({ path: pagePath('p-doc'), problem: 'revision r3 is not on the chain from currentRevisionId' })
  })

  it('names keywords that are not the ones the current body declares', async () => {
    const files = withPage('p-doc', (page) => {
      page.keywords = [{ keyword: 'design' }]
    })
    expect(await problemsOf(files)).toContainEqual({
      path: pagePath('p-doc'),
      problem: 'its keywords are [design], and its current body declares [design, #1]',
    })
  })

  it('names a current body no page could have been written with', async () => {
    const links = Array.from({ length: 101 }, (_, i) => `[[k${i}]]`).join(' ')
    const files = withPage('p-doc', (page) => {
      page.revisions[1]!.content = links
      page.keywords = Array.from({ length: 101 }, (_, i) => ({ keyword: `k${i}` }))
    })
    expect(await problemsOf(files)).toContainEqual(
      expect.objectContaining({ path: pagePath('p-doc'), problem: expect.stringMatching(/^the current body could not have been written: this page declares 101 keywords/) }),
    )
  })

  it('names a comment resolved by a revision the archive does not have', async () => {
    const files = withPage('p-doc', (page) => {
      page.comments[0]!.resolvedRevisionId = 'r-later'
    })
    expect(await problemsOf(files)).toContainEqual({
      path: pagePath('p-doc'),
      problem: 'comment c1 names resolvedRevisionId r-later, which is not one of its revisions',
    })
  })

  it('names comment counts that are not the comments it holds', async () => {
    const files = withPage('p-doc', (page) => {
      page.commentCount = 3
      page.activeCommentCount = 2
    })
    const problems = await problemsOf(files)
    expect(problems).toContainEqual({ path: pagePath('p-doc'), problem: 'commentCount is 3; it holds 2 comments' })
    expect(problems).toContainEqual({ path: pagePath('p-doc'), problem: 'activeCommentCount is 2; 1 of its comments are active' })
  })

  it('names a status its latest status change does not agree with', async () => {
    const files = withPage('p-issue', (page) => {
      page.status = 'active'
    })
    expect(await problemsOf(files)).toContainEqual({
      path: pagePath('p-issue'),
      problem: 'its status is active, and its latest status change moved it to inactive',
    })
  })

  it('accepts either of two status changes landing in the same millisecond', async () => {
    const files = withPage('p-issue', (page) => {
      // Sorted by their random ids, the reopen comes after the close; the
      // page says closed, which one of the two latest does.
      page.comments[2]!.createdAt = page.comments[1]!.createdAt
      page.comments[1]!.commentId = 'z-reopened'
      page.comments[2]!.commentId = 'a-closed'
    })
    expect(await problemsOf(files)).toEqual([])
  })

  it('names an issue without a number', async () => {
    const files = withPage('p-issue', (page) => {
      delete page.issueNumber
    })
    const problems = await problemsOf(files)
    expect(problems).toContainEqual({ path: pagePath('p-issue'), problem: 'an issue with no issueNumber' })
  })

  it('names a title row the pages do not call for, and one they call for that is missing', async () => {
    const extra = build(undefined, undefined, {
      names: [...baseNames(), { name: 't:old', pageId: 'p-gone', createdAt: 't' }],
    })
    expect(await problemsOf(extra)).toContainEqual({ path: 'names.json', problem: 't:old: names page p-gone, and no page in the archive answers to it' })

    const missing = build(undefined, undefined, { names: baseNames().filter((row) => row.name !== 't:home') })
    expect(await problemsOf(missing)).toContainEqual({ path: 'names.json', problem: 't:home: page p-doc answers to it, and names.json has no row' })
  })

  it('names a title that answers to a different page than the one that has it — a rename the export read across', async () => {
    const files = withPage('p-doc', (page) => {
      page.title = 'Start'
    })
    const problems = await problemsOf(files)
    expect(problems).toContainEqual({ path: 'names.json', problem: 't:home: names page p-doc, and no page in the archive answers to it' })
    expect(problems).toContainEqual({ path: 'names.json', problem: 't:start: page p-doc answers to it, and names.json has no row' })
  })

  it('names a sequence it does not know, and an issue counter below an issue number', async () => {
    const unknown = build(undefined, undefined, { sequences: [...baseSequences(), { name: 'tickets', value: 1 }] })
    expect(await problemsOf(unknown)).toContainEqual({
      path: 'sequence.json',
      problem: 'tickets is not a sequence this format carries (issue, seeds)',
    })

    const short = withPage('p-issue', (page) => {
      page.issueNumber = 4
    }, { names: [{ name: 'n:4', pageId: 'p-issue', createdAt: 't' }, baseNames()[1]!] })
    expect(await problemsOf(short)).toContainEqual(
      expect.objectContaining({ path: 'sequence.json', problem: expect.stringMatching(/^the issue sequence is at 3, below issue #4 in the archive/) }),
    )

    const none = build(undefined, undefined, { sequences: [] })
    expect(await problemsOf(none)).toContainEqual(
      expect.objectContaining({ path: 'sequence.json', problem: expect.stringMatching(/^the issue sequence is at nothing, below issue #1/) }),
    )
  })

  it('names counts that do not describe the archive', async () => {
    const files = build(undefined, (_files, manifest) => {
      manifest.counts.revisions += 1
      manifest.counts.events = 0
    })
    const problems = await problemsOf(files)
    expect(problems).toContainEqual({ path: 'manifest.json', problem: 'counts.revisions is 6; the archive holds 5' })
    expect(problems).toContainEqual({ path: 'manifest.json', problem: 'counts.events is 0; the archive holds 3' })
  })

  it('lists every problem rather than stopping at the first', async () => {
    const files = withPage('p-doc', (page) => {
      page.currentRevisionId = 'r9'
      page.commentCount = 9
    })
    expect((await problemsOf(files)).length).toBeGreaterThanOrEqual(2)
  })
})

describe('the rules on their own', () => {
  it('passes the pages the verifier passes', () => {
    for (const page of basePages()) expect(pageProblems(page)).toEqual([])
  })

  it('finds two pages answering to one name', () => {
    expect(
      nameProblems(
        [
          { pageId: 'p1', type: 'document', title: 'Same', deleted: false },
          { pageId: 'p2', type: 'document', title: 'same', deleted: false },
        ],
        [{ name: 't:same', pageId: 'p1', createdAt: 't' }],
      ),
    ).toContainEqual({ name: 't:same', problem: 'both page p1 and page p2 answer to it' })
  })

  it('keeps an issue number on a page that is a document again, and on one that is deleted', () => {
    expect(
      nameProblems(
        [
          { pageId: 'p1', type: 'document', title: 'Was an issue', issueNumber: 2, deleted: false },
          { pageId: 'p2', type: 'issue', title: 'Gone', issueNumber: 3, deleted: true },
        ],
        [
          { name: 'n:2', pageId: 'p1', createdAt: 't' },
          { name: 'n:3', pageId: 'p2', createdAt: 't' },
          { name: 't:was an issue', pageId: 'p1', createdAt: 't' },
        ],
      ),
    ).toEqual([])
  })

  it('accepts a counter with gaps above the highest number, and no counter where there are no issues', () => {
    expect(sequenceProblems([{ name: 'issue', value: 9 }], 3)).toEqual([])
    expect(sequenceProblems([], 0)).toEqual([])
    expect(sequenceProblems([{ name: 'seeds' }], 0)).toEqual(['seeds has no completedAt'])
  })
})

describe('markdown', () => {
  it('writes the frontmatter, and the body', () => {
    const page = issue()
    expect(pageMarkdown(page, 'broken')).toBe(
      [
        '---',
        'title: "Fix it"',
        'type: "issue"',
        'status: "inactive"',
        'issueNumber: 1',
        'createdAt: "2026-10-01T00:00:00.000Z"',
        'updatedAt: "2026-10-04T00:00:00.000Z"',
        'pageId: "p-issue"',
        '---',
        '',
        'broken',
        '',
      ].join('\n'),
    )
  })

  it('lists the documents still there, and the issues open and closed', () => {
    const index = markdownIndex([
      { pageId: 'p-doc', type: 'document', status: 'active', title: 'Home [1]', deleted: false },
      { pageId: 'p-gone', type: 'document', status: 'active', title: 'Old', deleted: true },
      { pageId: 'p-2', type: 'issue', status: 'active', title: 'Open one', issueNumber: 2, deleted: false },
      { pageId: 'p-1', type: 'issue', status: 'inactive', title: 'Done', issueNumber: 1, deleted: false },
    ])
    expect(index).toContain('- [Home \\[1\\]](pages/p-doc.md)')
    expect(index).not.toContain('Old')
    expect(index).toMatch(/## Open issues\n\n- \[#2 Open one\]\(pages\/p-2\.md\)/)
    expect(index).toMatch(/## Closed issues\n\n- \[#1 Done\]\(pages\/p-1\.md\)/)
  })
})

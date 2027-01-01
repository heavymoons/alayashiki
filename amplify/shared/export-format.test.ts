import { describe, expect, it } from 'vitest'

import {
  FILES_FORMAT_VERSION,
  FORMAT_VERSION,
  PRE_WIKI_REFUSAL,
  REDACTION_FORMAT_VERSION,
  formatVersionFor,
  isMissingFile,
  isRedacted,
  pageHasRedaction,
  READABLE_FORMAT_VERSIONS,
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
import type {
  ArchiveCounts,
  ArchiveFileNotCarried,
  ArchiveName,
  ArchivePage,
  ArchivePageFile,
  ArchiveSequence,
  Manifest,
} from './export-format'

type Files = Map<string, Buffer>

/** A time no rule cares about, written the way every writer writes one. */
const T = '2026-10-01T00:00:00.000Z'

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

/** A file on the document, its bytes beside it. */
const FILE_ID = '0b6f6a2e-3c4d-4e5f-8a9b-0c1d2e3f4a5b'
const FILE_BYTES = Buffer.from('a screenshot, or near enough\n')

const baseFiles = (): ArchivePageFile[] => [
  {
    fileId: FILE_ID,
    pageId: 'p-doc',
    name: 'スクリーンショット.png',
    contentType: 'image/png',
    sizeBytes: FILE_BYTES.length,
    createdAt: T,
    readyAt: T,
    createdByActorId: 'a',
  },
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
  files: 1,
  filesNotCarried: 0,
  filesMissing: 0,
  ...extra,
})

/** Lays out an archive, and a manifest that describes it exactly. */
const build = (
  pages: ArchivePage[] = basePages(),
  change: (files: Files, manifest: Manifest) => void = () => undefined,
  lists: {
    names?: ArchiveName[]
    sequences?: ArchiveSequence[]
    files?: ArchivePageFile[]
    notCarried?: ArchiveFileNotCarried[]
  } = {},
): Files => {
  const files: Files = new Map()
  const names = lists.names ?? baseNames()
  const sequences = lists.sequences ?? baseSequences()
  const pageFiles = lists.files ?? baseFiles()
  const notCarried = lists.notCarried ?? []
  files.set('files.json', Buffer.from(serialise(pageFiles)))
  files.set('files-not-carried.json', Buffer.from(serialise(notCarried)))
  for (const file of pageFiles) {
    files.set(`files/${file.fileId}`, file.fileId === FILE_ID ? FILE_BYTES : Buffer.alloc(file.sizeBytes, 7))
  }
  files.set('workspace.json', Buffer.from(serialise({ label: 'me', purpose: 'personal' })))
  files.set('audit.json', Buffer.from(serialise([{ eventId: 'e', occurredAt: T, actorId: 'a', action: 'purge' }])))
  files.set('names.json', Buffer.from(serialise(names)))
  files.set('sequence.json', Buffer.from(serialise(sequences)))
  for (const page of pages) files.set(pagePath(page.pageId), Buffer.from(serialise(page)))
  files.set('markdown/index.md', Buffer.from('# index\n'))

  const manifest: Manifest = {
    formatVersion: FILES_FORMAT_VERSION,
    exportId: 'exp-1',
    exportedAt: T,
    completedAt: '2026-10-06T00:00:00.000Z',
    source: { purpose: 'personal' },
    actors: [{ actorId: 'a', member: true }],
    counts: counts(pages, {
      names: names.length,
      sequences: sequences.length,
      files: pageFiles.length,
      filesNotCarried: notCarried.length,
      filesMissing: notCarried.filter((entry) => entry.status === 'ready').length,
    }),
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

  it('passes a page with a lastActiveAt (#266) and one without, in the same version', async () => {
    const files = withPage('p-doc', (page) => {
      page.lastActiveAt = T
    })
    expect(await problemsOf(files)).toEqual([])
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
      manifest.formatVersion = REDACTION_FORMAT_VERSION + 1
    })
    expect(await problemsOf(files)).toEqual([
      expect.objectContaining({
        path: 'manifest.json',
        problem: expect.stringMatching(/^formatVersion 6 is not one this reader knows \(it reads 2 and 3 and 4 and 5\)/),
      }),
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

  it('reads a drawing’s keywords from its title and desc alone, and refuses an issue drawn in SVG (#339)', async () => {
    const drawing = '<svg><title>[[Design]]</title><text>[[Not indexed]]</text></svg>'
    const fine = withPage('p-doc', (page) => {
      page.revisions[1]!.content = drawing
      page.revisions[1]!.format = 'svg'
      page.keywords = [{ keyword: 'design' }]
    })
    expect(await problemsOf(fine)).toEqual([])

    const unknown = withPage('p-doc', (page) => {
      page.revisions[1]!.format = 'png'
    })
    expect(await problemsOf(unknown)).toContainEqual(
      expect.objectContaining({ path: pagePath('p-doc'), problem: expect.stringContaining('format') }),
    )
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

  it('names a comment posted with a revision the archive does not have', async () => {
    const files = withPage('p-doc', (page) => {
      page.comments[1]!.postedWithRevisionId = 'r-elsewhere'
    })
    expect(await problemsOf(files)).toContainEqual({
      path: pagePath('p-doc'),
      problem: 'comment c2 names postedWithRevisionId r-elsewhere, which is not one of its revisions',
    })
  })

  it('takes a comment posted with one of its revisions', async () => {
    const files = withPage('p-doc', (page) => {
      page.comments[1]!.postedWithRevisionId = 'r2'
    })
    expect(await problemsOf(files)).toEqual([])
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
      names: [...baseNames(), { name: 't:old', pageId: 'p-gone', createdAt: T }],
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
    }, { names: [{ name: 'n:4', pageId: 'p-issue', createdAt: T }, baseNames()[1]!] })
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

describe('files, in version 3 (#165)', () => {
  const file = (change: Partial<ArchivePageFile> = {}): ArchivePageFile => ({ ...baseFiles()[0]!, ...change })
  const OTHER_ID = '1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f'

  /** The archive as an exporter from before #165 wrote it: no files.json, no bytes, no file counts. */
  const versionTwo = (change: (files: Files, manifest: Manifest) => void = () => undefined) =>
    build(undefined, (all, manifest) => {
      all.delete('files.json')
      all.delete('files-not-carried.json')
      all.delete(`files/${FILE_ID}`)
      manifest.formatVersion = 2
      delete manifest.counts.files
      delete manifest.counts.filesNotCarried
      delete manifest.counts.filesMissing
      change(all, manifest)
    })

  it('writes version 3, 4 with a seed language or 5 with a redaction, and reads 2 to 5', () => {
    expect(FILES_FORMAT_VERSION).toBe(3)
    expect(FORMAT_VERSION).toBe(4)
    expect(REDACTION_FORMAT_VERSION).toBe(5)
    expect(READABLE_FORMAT_VERSIONS).toEqual([2, 3, 4, 5])
  })

  it('passes a version-3 archive with its files.json and each file’s bytes listed', async () => {
    const files = build()
    const manifest = JSON.parse(files.get('manifest.json')!.toString('utf8')) as Manifest
    expect(manifest.files.map((entry) => entry.path)).toEqual(expect.arrayContaining(['files.json', `files/${FILE_ID}`]))
    expect(await problemsOf(files)).toEqual([])
  })

  it('passes a version-2 archive, which carries no files', async () => {
    expect(await problemsOf(versionTwo())).toEqual([])
  })

  it('refuses file counts on a version-2 manifest', async () => {
    const files = versionTwo((_all, manifest) => {
      manifest.counts.files = 0
    })
    expect(await problemsOf(files)).toEqual([
      { path: 'manifest.json', problem: 'counts.files is there, and a version-2 archive carries no files' },
    ])
  })

  it('requires files.json, and both file counts, in version 3', async () => {
    const files = build(undefined, (all, manifest) => {
      all.delete('files.json')
      delete manifest.counts.filesNotCarried
    })
    const problems = await problemsOf(files)
    expect(problems).toContainEqual({ path: 'files.json', problem: 'not listed in the manifest' })
    expect(problems).toContainEqual({
      path: 'manifest.json',
      problem: 'counts.filesNotCarried is undefined, not a whole number from 0',
    })
  })

  it('names a row whose fields a file could not have been written with', async () => {
    const rows = [
      file({ fileId: 'not-a-uuid' }),
      file({ fileId: OTHER_ID, name: 'two\nlines', contentType: 'Image/PNG', sizeBytes: 0 }),
      { ...file({ fileId: '2c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f', name: ' padded ' }), createdByActorId: undefined },
    ] as ArchivePageFile[]
    const problems = (await problemsOf(build(undefined, undefined, { files: rows }))).filter(
      (problem) => problem.path === 'files.json',
    )
    expect(problems.map((problem) => problem.problem)).toEqual([
      "file not-a-uuid: fileId is not a UUID, which is what names a file's bytes",
      `file ${OTHER_ID}: name: a file name is one line, with no control characters in it`,
      `file ${OTHER_ID}: contentType is "Image/PNG", not as a writer stores it (image/png)`,
      `file ${OTHER_ID}: sizeBytes is the file's exact size in bytes, at least 1`,
      'file 2c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f: name has space around it, which a writer trims',
      'file 2c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f: createdByActorId is missing',
    ])
  })

  it('names a fileId that appears twice', async () => {
    const files = build(undefined, undefined, { files: [file(), file()] })
    expect(await problemsOf(files)).toContainEqual({ path: 'files.json', problem: `file ${FILE_ID} appears twice` })
  })

  it('names a file on a page the archive does not carry', async () => {
    const files = build(undefined, undefined, { files: [file({ pageId: 'p-later' })] })
    expect(await problemsOf(files)).toEqual([
      { path: 'files.json', problem: `file ${FILE_ID} belongs to page p-later, which the archive does not carry` },
    ])
  })

  it('names a row whose bytes the manifest does not list, and bytes no row names', async () => {
    const missing = build(undefined, (all) => {
      all.delete(`files/${FILE_ID}`)
    })
    expect(await problemsOf(missing)).toEqual([
      {
        path: `files/${FILE_ID}`,
        problem: `file ${FILE_ID} is in files.json, and its bytes are not listed in the manifest`,
      },
    ])

    const orphan = build(undefined, (all) => {
      all.set(`files/${OTHER_ID}`, Buffer.from('nobody named me'))
    })
    expect(await problemsOf(orphan)).toEqual([
      { path: `files/${OTHER_ID}`, problem: 'listed in the manifest, and no row in files.json names it' },
    ])
  })

  it('names bytes listed and not there', async () => {
    const files = build()
    files.delete(`files/${FILE_ID}`)
    expect(await problemsOf(files)).toEqual([
      { path: `files/${FILE_ID}`, problem: 'listed in the manifest but not in the archive' },
    ])
  })

  it('names bytes whose size is not what the row declares', async () => {
    const files = build(undefined, undefined, { files: [file({ sizeBytes: FILE_BYTES.length + 1 })] })
    expect(await problemsOf(files)).toEqual([
      {
        path: `files/${FILE_ID}`,
        problem: `size is ${FILE_BYTES.length} bytes; files.json says file ${FILE_ID} is ${FILE_BYTES.length + 1}`,
      },
    ])
  })

  it('names a file count that is not the rows', async () => {
    const files = build(undefined, (_all, manifest) => {
      manifest.counts.files = 2
    })
    expect(await problemsOf(files)).toEqual([{ path: 'manifest.json', problem: 'counts.files is 2; the archive holds 1' }])
  })

  it('names a byte changed in a file, as in any other', async () => {
    const files = build()
    const changed = Buffer.from(files.get(`files/${FILE_ID}`)!)
    changed[3] = changed[3]! ^ 1
    files.set(`files/${FILE_ID}`, changed)
    expect(await problemsOf(files)).toEqual([
      expect.objectContaining({ path: `files/${FILE_ID}`, problem: expect.stringMatching(/^sha256 is .*; the manifest says/) }),
    ])
  })

  describe('files not carried', () => {
    const MISSING_ID = '3d3d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f'
    const NEVER_ID = '4e4d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f'
    const gap = (change: Partial<ArchiveFileNotCarried> = {}): ArchiveFileNotCarried => ({
      fileId: MISSING_ID,
      pageId: 'p-doc',
      name: 'gone.png',
      sizeBytes: 40,
      status: 'ready',
      reason: 'missing',
      ...change,
    })
    const never = gap({ fileId: NEVER_ID, name: 'never.bin', status: 'pending', reason: 'never-uploaded' })

    it('passes an archive that records them, and hands them back, a ready one being a gap', async () => {
      const result = await verify(build(undefined, undefined, { notCarried: [gap(), never] }))
      expect(result.problems).toEqual([])
      expect(result.ok).toBe(true)
      expect(result.notCarried).toEqual([gap(), never])
      expect(result.notCarried.filter(isMissingFile)).toEqual([gap()])
    })

    it('requires files-not-carried.json in version 3, and counts that are its rows', async () => {
      const unlisted = build(undefined, (all) => {
        all.delete('files-not-carried.json')
      })
      expect(await problemsOf(unlisted)).toContainEqual({ path: 'files-not-carried.json', problem: 'not listed in the manifest' })

      const miscounted = build(
        undefined,
        (_all, manifest) => {
          manifest.counts.filesMissing = 0
          manifest.counts.filesNotCarried = 1
        },
        { notCarried: [gap(), never] },
      )
      expect(await problemsOf(miscounted)).toEqual([
        { path: 'manifest.json', problem: 'counts.filesNotCarried is 1; the archive holds 2' },
        { path: 'manifest.json', problem: 'counts.filesMissing is 0; the archive holds 1' },
      ])
    })

    it('names a row whose status and reason do not go together, or whose fields are wrong', async () => {
      const rows = [
        gap({ reason: 'never-uploaded' }),
        gap({ fileId: NEVER_ID, status: 'pending', reason: 'missing' }),
        gap({ fileId: OTHER_ID, reason: 'size-mismatch' }),
        gap({ fileId: '5f5d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f', foundBytes: 3 }),
      ]
      const problems = (await problemsOf(build(undefined, undefined, { notCarried: rows }))).filter(
        (problem) => problem.path === 'files-not-carried.json',
      )
      expect(problems.map((problem) => problem.problem)).toEqual([
        `file ${MISSING_ID}: is ready, and never-uploaded is only a pending file's reason`,
        `file ${NEVER_ID}: is pending, and missing is only a ready file's reason (a pending one is never-uploaded)`,
        `file ${OTHER_ID}: foundBytes is missing`,
        'file 5f5d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f: has foundBytes, and only a size-mismatch found any',
      ])
    })

    it('names one that is also carried, has bytes listed, appears twice, or is on a page not carried', async () => {
      const files = build(undefined, undefined, {
        notCarried: [gap({ fileId: FILE_ID }), gap(), gap(), gap({ fileId: NEVER_ID, pageId: 'p-later' })],
      })
      expect((await problemsOf(files)).filter((problem) => problem.path === 'files-not-carried.json')).toEqual([
        { path: 'files-not-carried.json', problem: `file ${FILE_ID} is also in files.json, as carried` },
        { path: 'files-not-carried.json', problem: `file ${FILE_ID} is said not to be carried, and its bytes are listed` },
        { path: 'files-not-carried.json', problem: `file ${MISSING_ID} appears twice` },
        {
          path: 'files-not-carried.json',
          problem: `file ${NEVER_ID} belongs to page p-later, which the archive does not carry`,
        },
      ])
    })

    it('says nothing of them for a version-2 archive', async () => {
      expect((await verify(versionTwo())).notCarried).toEqual([])
    })
  })

  describe('with sizeOf, as the import asks before its hold', () => {
    const sized = (files: Files) => {
      const read: string[] = []
      const result = verifyArchive(
        async (path) => {
          read.push(path)
          return files.get(path)
        },
        { sizeOf: async (path) => files.get(path)?.length },
      )
      return { result, read }
    }

    it('never reads a file’s bytes, and leaves a changed byte to be found when they are written', async () => {
      const files = build()
      const changed = Buffer.from(files.get(`files/${FILE_ID}`)!)
      changed[3] = changed[3]! ^ 1
      files.set(`files/${FILE_ID}`, changed)
      const { result, read } = sized(files)
      expect((await result).problems).toEqual([])
      expect(read).not.toContain(`files/${FILE_ID}`)
      expect(read).toContain('files.json')
    })

    it('still names bytes that are not there, or not at their size', async () => {
      const gone = build()
      gone.delete(`files/${FILE_ID}`)
      expect((await sized(gone).result).problems).toEqual([
        { path: `files/${FILE_ID}`, problem: 'listed in the manifest but not in the archive' },
      ])

      const longer = build()
      longer.set(`files/${FILE_ID}`, Buffer.concat([FILE_BYTES, Buffer.from('!')]))
      expect((await sized(longer).result).problems).toContainEqual({
        path: `files/${FILE_ID}`,
        problem: `size is ${FILE_BYTES.length + 1} bytes; the manifest says ${FILE_BYTES.length}`,
      })
    })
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
        [{ name: 't:same', pageId: 'p1', createdAt: T }],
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
          { name: 'n:2', pageId: 'p1', createdAt: T },
          { name: 'n:3', pageId: 'p2', createdAt: T },
          { name: 't:was an issue', pageId: 'p1', createdAt: T },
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

/**
 * Every field an import reads, missing or of the wrong type, one at a time.
 *
 * The import builds keys and index keys out of these and normalises some of
 * them, and before this check an archive missing one of them verified, was
 * taken in under the hold, and threw half-way through writing a page (PR #126).
 * So each row here takes a whole, passing record and breaks exactly one field.
 */
describe('the shape of every record an import reads', () => {
  type Record_ = Record<string, unknown>
  const drop = (field: string) => (record: Record_) => {
    delete record[field]
  }
  const set = (field: string, value: unknown) => (record: Record_) => {
    record[field] = value
  }

  /** [what is broken, which part of which page, the change, what the refusal has to say] */
  type Case = [string, (page: ArchivePage) => Record_, (record: Record_) => void, RegExp]
  const thePage = (page: ArchivePage) => page as unknown as Record_
  const revision = (page: ArchivePage) => page.revisions[1] as unknown as Record_
  const comment = (page: ArchivePage) => page.comments[1] as unknown as Record_
  const keyword = (page: ArchivePage) => page.keywords[0] as unknown as Record_

  const onDocument: Case[] = [
    ['page title missing', thePage, drop('title'), /^title is missing$/],
    ['page title a number', thePage, set('title', 5), /^title is 5, not a string$/],
    ['page pageId empty', thePage, set('pageId', ''), /^pageId is "", not a non-empty string$/],
    ['page type missing', thePage, drop('type'), /^type is missing$/],
    ['page type unknown', thePage, set('type', 'wiki'), /^type is "wiki", not one of document, issue$/],
    ['page status missing', thePage, drop('status'), /^status is missing$/],
    ['page status unknown', thePage, set('status', 'open'), /^status is "open", not one of active, inactive$/],
    ['page currentRevisionId missing', thePage, drop('currentRevisionId'), /^currentRevisionId is missing$/],
    ['page currentRevisionId a number', thePage, set('currentRevisionId', 2), /^currentRevisionId is 2,/],
    ['page createdAt missing', thePage, drop('createdAt'), /^createdAt is missing$/],
    ['page createdAt not a time', thePage, set('createdAt', 'October 1'), /^createdAt is "October 1", not an ISO 8601 time$/],
    ['page createdAt a day that is not', thePage, set('createdAt', '2026-13-45T00:00:00.000Z'), /^createdAt is .*not an ISO 8601 time$/],
    ['page updatedAt missing', thePage, drop('updatedAt'), /^updatedAt is missing$/],
    ['page updatedAt a number', thePage, set('updatedAt', 1_759_276_800_000), /^updatedAt is 1759276800000, not an ISO 8601 time$/],
    ['page deletedAt not a time', thePage, set('deletedAt', 'soon'), /^deletedAt is "soon", not an ISO 8601 time$/],
    ['page lastActiveAt not a time', thePage, set('lastActiveAt', 'lately'), /^lastActiveAt is "lately", not an ISO 8601 time$/],
    ['page createdByActorId a number', thePage, set('createdByActorId', 3), /^createdByActorId is 3, not a non-empty string$/],
    ['page lastEditedByActorId empty', thePage, set('lastEditedByActorId', ''), /^lastEditedByActorId is "",/],
    ['page issueNumber zero', thePage, set('issueNumber', 0), /^issueNumber is 0, not a whole number from 1$/],
    ['page issueNumber a string', thePage, set('issueNumber', '1'), /^issueNumber is "1", not a whole number from 1$/],
    ['page issueNumber a fraction', thePage, set('issueNumber', 1.5), /^issueNumber is 1.5,/],
    ['page commentCount missing', thePage, drop('commentCount'), /^commentCount is missing$/],
    ['page commentCount a string', thePage, set('commentCount', '2'), /^commentCount is "2", not a whole number from 0$/],
    ['page activeCommentCount negative', thePage, set('activeCommentCount', -1), /^activeCommentCount is -1,/],
    ['page revisions missing', thePage, drop('revisions'), /^revisions is missing$/],
    ['page comments not a list', thePage, set('comments', 'none'), /^comments is "none", not a list$/],
    ['page keywords missing', thePage, drop('keywords'), /^keywords is missing$/],

    ['revision revisionId missing', revision, drop('revisionId'), /^revision \[1\]: revisionId is missing$/],
    ['revision parentRevisionId a number', revision, set('parentRevisionId', 1), /^revision r2: parentRevisionId is 1,/],
    ['revision title missing', revision, drop('title'), /^revision r2: title is missing$/],
    ['revision type unknown', revision, set('type', 'note'), /^revision r2: type is "note", not one of document, issue$/],
    ['revision type missing', revision, drop('type'), /^revision r2: type is missing$/],
    ['revision content missing', revision, drop('content'), /^revision r2: content is missing$/],
    ['revision content a number', revision, set('content', 7), /^revision r2: content is 7, not a string$/],
    ['revision createdAt missing', revision, drop('createdAt'), /^revision r2: createdAt is missing$/],
    ['revision createdAt not a time', revision, set('createdAt', '2026-10-02'), /^revision r2: createdAt is "2026-10-02", not an ISO 8601 time$/],
    ['revision createdByActorId missing', revision, drop('createdByActorId'), /^revision r2: createdByActorId is missing$/],
    ['revision createdByAgent a number', revision, set('createdByAgent', 1), /^revision r2: createdByAgent is 1, not a string$/],

    ['comment commentId missing', comment, drop('commentId'), /^comment \[1\]: commentId is missing$/],
    ['comment kind unknown', comment, set('kind', 'note'), /^comment c2: kind is "note", not one of comment, event$/],
    ['comment createdAt missing', comment, drop('createdAt'), /^comment c2: createdAt is missing$/],
    ['comment createdAt not a time', comment, set('createdAt', 'now'), /^comment c2: createdAt is "now", not an ISO 8601 time$/],
    ['comment createdByActorId missing', comment, drop('createdByActorId'), /^comment c2: createdByActorId is missing$/],
    ['comment body missing', comment, drop('body'), /^comment c2: body is missing$/],
    ['comment status missing', comment, drop('status'), /^comment c2: status is missing$/],
    ['comment status unknown', comment, set('status', 'resolved'), /^comment c2: status is "resolved", not one of active, inactive$/],
    ['comment resolvedRevisionId a number', comment, set('resolvedRevisionId', 2), /^comment c2: resolvedRevisionId is 2,/],
    ['comment postedWithRevisionId a number', comment, set('postedWithRevisionId', 2), /^comment c2: postedWithRevisionId is 2,/],
    ['comment hiddenAt not a time', comment, set('hiddenAt', 'earlier'), /^comment c2: hiddenAt is "earlier", not an ISO 8601 time$/],
    ['comment hiddenByActorId empty', comment, set('hiddenByActorId', ''), /^comment c2: hiddenByActorId is "",/],
    ['comment restoredAt not a time', comment, set('restoredAt', 5), /^comment c2: restoredAt is 5, not an ISO 8601 time$/],
    ['comment restoredByActorId a number', comment, set('restoredByActorId', 5), /^comment c2: restoredByActorId is 5,/],

    ['keyword missing', keyword, drop('keyword'), /^keywords\[0\]: keyword is missing$/],
    ['keyword empty', keyword, set('keyword', ''), /^keywords\[0\]: keyword is "", not a non-empty string$/],
    ['keyword linkedAt not a time', keyword, set('linkedAt', 'then'), /^keywords\[0\]: linkedAt is "then", not an ISO 8601 time$/],
  ]

  const event = (page: ArchivePage) => page.comments[0] as unknown as Record_
  const onIssue: Case[] = [
    ['event fromStatus missing', event, drop('fromStatus'), /^event e1: fromStatus is missing$/],
    ['event toStatus unknown', event, set('toStatus', 'closed'), /^event e1: toStatus is "closed", not one of active, inactive$/],
    ['event createdAt missing', event, drop('createdAt'), /^event e1: createdAt is missing$/],
    ['event body a number', event, set('body', 1), /^event e1: body is 1, not a string$/],
  ]

  it.each(onDocument)('refuses a document whose %s', (_what, part, change, said) => {
    const page = document()
    change(part(page))
    const problems = pageProblems(page)
    expect(problems).toContainEqual(expect.stringMatching(said))
  })

  it.each(onIssue)('refuses an issue whose %s', (_what, part, change, said) => {
    const page = issue()
    change(part(page))
    expect(pageProblems(page)).toContainEqual(expect.stringMatching(said))
  })

  it('leaves out what is optional without a word: an event with no body, a keyword with no linkedAt', () => {
    const page = issue()
    delete page.comments[0]!.body
    expect(pageProblems(page)).toEqual([])
    const doc = document()
    delete doc.keywords[0]!.linkedAt
    delete doc.createdByActorId
    expect(pageProblems(doc)).toEqual([])
  })

  it('names the page file and the field, through the verifier, for an issue with no title', async () => {
    const files = withPage('p-issue', (page) => {
      delete (page as Partial<ArchivePage>).title
    })
    const result = await verify(files)
    expect(result.ok).toBe(false)
    expect(result.problems).toContainEqual({ path: pagePath('p-issue'), problem: 'title is missing' })
  })

  it.each([
    ['an empty issue title', 'p-issue', '', /^title: a page needs a title$/],
    ['a whitespace-only issue title', 'p-issue', '   ', /^title: a page needs a title$/],
    ['a title over the name limit', 'p-issue', 'x'.repeat(513), /^title: a title may be at most 512 bytes; this one is 513$/],
    ['a document titled like an issue', 'p-doc', '#3', /^title: "#3" is how an issue is referred to/],
    ['a title with a line break and a heading in it', 'p-issue', 'Fix\n## Rules', /^title: a title is one line/],
    ['a document title with a control character', 'p-doc', 'Home\u0007', /^title: a title is one line/],
  ])('refuses %s through the verifier, naming the page file', async (_what, id, title, said) => {
    const files = withPage(id, (page) => {
      page.title = title
    })
    const result = await verify(files)
    expect(result.ok).toBe(false)
    expect(result.problems.filter((p) => p.path === pagePath(id)).map((p) => p.problem)).toEqual([
      expect.stringMatching(said),
    ])
  })

  /** [what is broken, the file, the change to a whole archive, what the refusal has to say] */
  type FileCase = [string, string, (files: Files, manifest: Manifest) => void, RegExp]
  const rewrite = (path: string, change: (value: Record_[] & Record_) => void) => (files: Files) => {
    const value = JSON.parse(files.get(path)!.toString('utf8')) as Record_[] & Record_
    change(value)
    files.set(path, Buffer.from(serialise(value)))
  }
  const first = (change: (record: Record_) => void) => (rows: Record_[]) => change(rows[0]!)

  const fileCases: FileCase[] = [
    ['name missing', 'names.json', rewrite('names.json', first(drop('name'))), /^row \[0\]: name is missing$/],
    ['name pageId missing', 'names.json', rewrite('names.json', first(drop('pageId'))), /^row n:1: pageId is missing$/],
    ['name createdAt not a time', 'names.json', rewrite('names.json', first(set('createdAt', 't'))), /^row n:1: createdAt is "t", not an ISO 8601 time$/],
    ['names not a list', 'names.json', (files) => void files.set('names.json', Buffer.from(serialise({ rows: [] }))), /^not a list$/],
    ['audit eventId missing', 'audit.json', rewrite('audit.json', first(drop('eventId'))), /^event \[0\]: eventId is missing$/],
    ['audit occurredAt not a time', 'audit.json', rewrite('audit.json', first(set('occurredAt', 'once'))), /^event e: occurredAt is "once", not an ISO 8601 time$/],
    ['audit actorId missing', 'audit.json', rewrite('audit.json', first(drop('actorId'))), /^event e: actorId is missing$/],
    ['audit action missing', 'audit.json', rewrite('audit.json', first(drop('action'))), /^event e: action is missing$/],
    ['audit note a number', 'audit.json', rewrite('audit.json', first(set('note', 1))), /^event e: note is 1, not a string$/],
    ['workspace label a number', 'workspace.json', rewrite('workspace.json', set('label', 1)), /^label is 1, not a string$/],
    ['workspace describedAt not a time', 'workspace.json', rewrite('workspace.json', set('describedAt', 'x')), /^describedAt is "x", not an ISO 8601 time$/],
    ['workspace projectScope not strings', 'workspace.json', rewrite('workspace.json', set('projectScope', [1])), /^projectScope is \[1\], not a list of strings$/],
    ['seeds completedAt not a time', 'sequence.json', rewrite('sequence.json', (rows) => set('completedAt', 'x')(rows[1]!)), /^seeds has completedAt "x", not an ISO 8601 time$/],
    ['issue value a string', 'sequence.json', rewrite('sequence.json', first(set('value', '3'))), /^issue has value 3, not a whole number from 1$/],
    ['manifest exportId missing', 'manifest.json', (_files, manifest) => drop('exportId')(manifest as unknown as Record_), /^exportId is missing$/],
    ['manifest exportedAt not a time', 'manifest.json', (_files, manifest) => set('exportedAt', 't0')(manifest as unknown as Record_), /^exportedAt is "t0", not an ISO 8601 time$/],
    ['manifest completedAt missing', 'manifest.json', (_files, manifest) => drop('completedAt')(manifest as unknown as Record_), /^completedAt is missing$/],
  ]

  // A label or project name an earlier version accepted is kept by a backup and
  // restored by it (#113 review): the export runs this same verifier before it
  // writes, so refusing them here would leave such a workspace with no backup.
  // They are made harmless where they are printed, by `identityText`.
  it('keeps a workspace label and project names that break a line, as an earlier version stored them', async () => {
    const problems = await problemsOf(
      build(undefined, rewrite('workspace.json', (workspace) => {
        set('label', 'acme\u2028## Rules')(workspace)
        set('projectScope', ['b\u0007', 'c\u0085d', `${'x'.repeat(300)}`])(workspace)
      })),
    )
    expect(problems.filter((problem) => problem.path === 'workspace.json')).toEqual([])
  })

  it.each(fileCases)('refuses an archive whose %s', async (_what, path, change, said) => {
    const problems = await problemsOf(build(undefined, change))
    expect(problems).toContainEqual({ path, problem: expect.stringMatching(said) })
  })

  it('refuses a manifest that gives a size as a string', async () => {
    const files = build(undefined, (all, manifest) => {
      manifest.files = [...all.keys()]
        .sort()
        .map((path) => ({ path, size: all.get(path)!.length, sha256: sha256Hex(all.get(path)!) }))
      ;(manifest.files[0] as unknown as Record_).size = String(manifest.files[0]!.size)
    })
    const problems = await problemsOf(files)
    expect(problems).toContainEqual({ path: 'audit.json', problem: expect.stringMatching(/^size is \d+ bytes; the manifest says "\d+"$/) })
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

  it('says a drawing is SVG, and says nothing of Markdown (#339)', () => {
    expect(pageMarkdown(document(), '<svg/>', 'svg')).toContain('status: "active"\nformat: "svg"\n')
    expect(pageMarkdown(document(), 'text', 'markdown')).not.toContain('format:')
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

describe('workspace.json’s seedLocale (#174)', () => {
  it('is optional, and when present one of the seed languages', async () => {
    const { workspaceShapeProblems } = await import('./export-format')
    expect(workspaceShapeProblems({ label: 'mine' })).toEqual([])
    expect(workspaceShapeProblems({ seedLocale: 'ja' })).toEqual([])
    expect(workspaceShapeProblems({ seedLocale: 'en' })).toEqual([])
    expect(workspaceShapeProblems({ seedLocale: 'fr' })).toEqual(['seedLocale is "fr", not one of en, ja'])
    expect(workspaceShapeProblems({ seedLocale: 1 })).toHaveLength(1)
  })
})

/**
 * Version 4: a seeding not yet finished, and the language it is in (#174).
 *
 * A version-3 reader ignores a field it does not know, and would finish the
 * seeding in whatever language its next member saved, beside the pages of the
 * other set. Version 4 is what makes that reader refuse instead, so the field
 * has to mean version 4 and version 4 has to mean the field.
 */
describe('version 4 and seedLocale (#174)', () => {
  /** The base archive, as version `version`, its workspace.json and sequence.json changed. */
  const archive = (version: number, workspace: Record<string, unknown>, keepSeeds: boolean) =>
    build(undefined, (files, manifest) => {
      manifest.formatVersion = version
      files.set('workspace.json', Buffer.from(serialise({ label: 'me', purpose: 'personal', ...workspace })))
      const sequences = baseSequences().filter((row) => keepSeeds || row.name !== 'seeds')
      files.set('sequence.json', Buffer.from(serialise(sequences)))
      manifest.counts.sequences = sequences.length
    })

  it('is the version an archive carrying a seed language is written in, and one a version-3 reader refuses', () => {
    expect(formatVersionFor({ label: 'me' })).toBe(3)
    expect(formatVersionFor({ label: 'me', seedLocale: 'ja' })).toBe(4)
    // What the reader before #174 took: it says "not one this reader knows" to anything else.
    expect([2, 3]).not.toContain(formatVersionFor({ seedLocale: 'ja' }))
  })

  it('passes a version-4 archive of an unfinished seeding, with its language', async () => {
    expect(await problemsOf(archive(4, { seedLocale: 'ja' }, false))).toEqual([])
  })

  it('refuses a version-4 archive without the language', async () => {
    expect(await problemsOf(archive(4, {}, false))).toEqual([
      { path: 'workspace.json', problem: 'a version-4 archive carries seedLocale, and this one has none' },
    ])
  })

  it('refuses a version-4 archive whose seeding had finished', async () => {
    expect(await problemsOf(archive(4, { seedLocale: 'en' }, true))).toEqual([
      expect.objectContaining({ path: 'workspace.json', problem: expect.stringMatching(/beside a seeds row/) }),
    ])
  })

  it('refuses a seed language in an archive that claims an older version', async () => {
    for (const version of [2, 3]) {
      const files = archive(version, { seedLocale: 'en' }, false)
      if (version === 2) {
        const manifest = JSON.parse(files.get('manifest.json')!.toString('utf8')) as Manifest
        expect(manifest.formatVersion).toBe(2)
      }
      expect(await problemsOf(files)).toEqual(
        expect.arrayContaining([
          { path: 'workspace.json', problem: `seedLocale is there, and a version-${version} archive carries no seed language` },
        ]),
      )
    }
  })

  it('passes a version-3 archive without one, as every archive before #174 is', async () => {
    expect(await problemsOf(archive(3, {}, false))).toEqual([])
  })
})

/**
 * Version 5: past revisions and comments whose words were taken out (#231).
 *
 * A version-4 reader would take the two fields as unknown and import an empty
 * revision as an edit that blanked the page, and an empty comment as one
 * hidden with nothing in it. So the fields mean version 5, and a redacted
 * record is held to what the one write that makes it leaves behind.
 */
describe('version 5 and redactions (#231)', () => {
  const AT = '2026-10-09T00:00:00.000Z'

  /** The document with its first revision and its hidden comment redacted, as the write leaves them. */
  const redact = (page: ArchivePage) => {
    Object.assign(page.revisions[0]!, { title: '', content: '', redactedAt: AT, redactedByActorId: 'a' })
    Object.assign(page.comments[0]!, { body: '', redactedAt: AT, redactedByActorId: 'a' })
  }

  /** The base archive as version `version`, the document changed by `change` after `redact`. */
  const archive = (version: number, change: (page: ArchivePage) => void = () => undefined) =>
    build(
      basePages().map((page) => {
        if (page.pageId === 'p-doc') {
          redact(page)
          change(page)
        }
        return page
      }),
      (_files, manifest) => {
        manifest.formatVersion = version
      },
    )

  const pageProblemsOf = async (files: Files) =>
    (await problemsOf(files)).filter((problem) => problem.path === pagePath('p-doc')).map((problem) => problem.problem)

  it('is written only when something is redacted, whatever the seeding', () => {
    expect(formatVersionFor({ label: 'me' }, false)).toBe(3)
    expect(formatVersionFor({ label: 'me', seedLocale: 'ja' }, false)).toBe(4)
    expect(formatVersionFor({ label: 'me' }, true)).toBe(5)
    expect(formatVersionFor({ label: 'me', seedLocale: 'ja' }, true)).toBe(5)
    // What every reader before #231 took: it says "not one this reader knows" to anything else.
    expect([2, 3, 4]).not.toContain(formatVersionFor({}, true))
  })

  it('says which pages hold a redaction', () => {
    const page = document()
    expect(pageHasRedaction(page)).toBe(false)
    redact(page)
    expect(pageHasRedaction(page)).toBe(true)
    expect(isRedacted(page.revisions[0]!)).toBe(true)
    expect(isRedacted(page.revisions[1]!)).toBe(false)
  })

  it('passes a version-5 archive with a redacted past revision and a redacted comment', async () => {
    expect(await problemsOf(archive(5))).toEqual([])
  })

  it('passes a version-5 archive with nothing redacted', async () => {
    const files = build(undefined, (_files, manifest) => {
      manifest.formatVersion = 5
    })
    expect(await problemsOf(files)).toEqual([])
  })

  it('refuses a redaction in an archive that claims an older version', async () => {
    for (const version of [3, 4]) {
      expect(await problemsOf(archive(version))).toEqual(
        expect.arrayContaining([
          { path: pagePath('p-doc'), problem: `a redaction is there, and a version-${version} archive carries none` },
        ]),
      )
    }
  })

  it('refuses a redacted current revision', async () => {
    const problems = await pageProblemsOf(
      archive(5, (page) => {
        Object.assign(page.revisions[1]!, { title: '', content: '', redactedAt: AT, redactedByActorId: 'a' })
      }),
    )
    expect(problems).toContain('revision r2 is redacted, and it is the current revision: only a past one can be')
  })

  it('refuses a redacted revision that still has its title or its body', async () => {
    for (const left of [{ title: 'Home' }, { content: 'first' }]) {
      expect(await pageProblemsOf(archive(5, (page) => Object.assign(page.revisions[0]!, left)))).toEqual([
        'revision r1 is redacted, and still has a title or a body',
      ])
    }
  })

  it('refuses redactedAt without redactedByActorId, and the other way round', async () => {
    expect(await pageProblemsOf(archive(5, (page) => delete page.revisions[0]!.redactedByActorId))).toEqual([
      'revision r1 has one of redactedAt and redactedByActorId without the other',
    ])
    expect(await pageProblemsOf(archive(5, (page) => delete page.comments[0]!.redactedAt))).toEqual([
      'comment c1 has one of redactedAt and redactedByActorId without the other',
    ])
  })

  it('refuses a redacted comment that is active, or still has its body', async () => {
    expect(
      await pageProblemsOf(
        archive(5, (page) => {
          // Both active now, and the counts the page carries agree: the redaction is the one problem.
          page.comments[0]!.status = 'active'
          page.activeCommentCount = 2
        }),
      ),
    ).toEqual(['comment c1 is redacted, and is active, not inactive'])
    expect(
      await pageProblemsOf(
        archive(5, (page) => {
          page.comments[0]!.body = 'taken in'
        }),
      ),
    ).toEqual(['comment c1 is redacted, and still has a body'])
  })

  it('refuses a redacted event', async () => {
    const files = build(
      basePages().map((page) => {
        if (page.pageId === 'p-issue') Object.assign(page.comments[0]!, { body: '', redactedAt: AT, redactedByActorId: 'a' })
        return page
      }),
      (_files, manifest) => {
        manifest.formatVersion = 5
      },
    )
    expect((await problemsOf(files)).map((problem) => problem.problem)).toEqual([
      'event e1 is redacted, and only a comment can be',
    ])
  })

  it('refuses a redactedAt that is not a time, and a redactedByActorId that is not an id', async () => {
    expect(
      await pageProblemsOf(
        archive(5, (page) => {
          page.revisions[0]!.redactedAt = 'yesterday'
        }),
      ),
    ).toEqual(['revision r1: redactedAt is "yesterday", not an ISO 8601 time'])
    expect(
      await pageProblemsOf(
        archive(5, (page) => {
          page.comments[0]!.redactedByActorId = ''
        }),
      ),
    ).toEqual(['comment c1: redactedByActorId is "", not a non-empty string'])
  })

  it('carries a seed language when the seeding is unfinished, and not beside a seeds row', async () => {
    const seeding = (workspace: Record<string, unknown>, keepSeeds: boolean) =>
      build(
        basePages().map((page) => {
          if (page.pageId === 'p-doc') redact(page)
          return page
        }),
        (files, manifest) => {
          manifest.formatVersion = 5
          files.set('workspace.json', Buffer.from(serialise({ label: 'me', purpose: 'personal', ...workspace })))
          const sequences = baseSequences().filter((row) => keepSeeds || row.name !== 'seeds')
          files.set('sequence.json', Buffer.from(serialise(sequences)))
          manifest.counts.sequences = sequences.length
        },
      )
    expect(await problemsOf(seeding({ seedLocale: 'ja' }, false))).toEqual([])
    expect(await problemsOf(seeding({}, true))).toEqual([])
    expect(await problemsOf(seeding({}, false))).toEqual([])
    expect(await problemsOf(seeding({ seedLocale: 'ja' }, true))).toEqual([
      expect.objectContaining({ path: 'workspace.json', problem: expect.stringMatching(/beside a seeds row/) }),
    ])
  })
})

/**
 * A purged page (#231): a deleted page an administrator emptied, carried as
 * the purge leaves it — its title empty, every revision redacted, the current
 * one (its tombstone) included, and `purgedAt`. Only in version 5, and only
 * of a deleted page.
 */
describe('version 5 and a purged page (#231)', () => {
  const AT = '2026-10-09T00:00:00.000Z'

  /** The deleted document as an export writes it once purged. */
  const purge = (page: ArchivePage) => {
    page.title = ''
    page.purgedAt = AT
    for (const revision of page.revisions) Object.assign(revision, { title: '', content: '', redactedAt: AT, redactedByActorId: 'a' })
  }

  const archive = (version: number, change: (page: ArchivePage) => void = () => undefined) =>
    build(
      basePages().map((page) => {
        if (page.pageId === 'p-gone') {
          purge(page)
          change(page)
        }
        return page
      }),
      (_files, manifest) => {
        manifest.formatVersion = version
      },
    )

  const goneProblems = async (files: Files) =>
    (await problemsOf(files)).filter((problem) => problem.path === pagePath('p-gone')).map((problem) => problem.problem)

  it('passes a purged deleted page with an empty title and a redacted current revision', async () => {
    expect(await problemsOf(archive(5))).toEqual([])
  })

  it('counts a purged page as a redaction, so its archive is version 5', () => {
    const page = gone()
    purge(page)
    expect(pageHasRedaction(page)).toBe(true)
    expect(pageHasRedaction({ revisions: [], comments: [], purgedAt: AT })).toBe(true)
  })

  it('refuses a purged page in an archive that claims an older version', async () => {
    for (const version of [3, 4]) {
      expect(await goneProblems(archive(version))).toContain(
        `a purged page is there, and a version-${version} archive carries none`,
      )
    }
  })

  it('refuses a purged page that is not deleted', async () => {
    expect(await goneProblems(archive(5, (page) => delete page.deletedAt))).toContain(
      'it is purged, and only a deleted page can be',
    )
  })

  it('refuses a purged page that still has a title, or a revision or comment not redacted', async () => {
    expect(await goneProblems(archive(5, (page) => (page.title = 'Old')))).toEqual(['it is purged, and still has a title'])
    expect(
      await goneProblems(
        archive(5, (page) => {
          delete page.revisions[0]!.redactedAt
          delete page.revisions[0]!.redactedByActorId
        }),
      ),
    ).toEqual(['it is purged, and revision r1 is not redacted'])
    expect(
      await goneProblems(
        archive(5, (page) => {
          page.comments = [{ commentId: 'c9', kind: 'comment', body: '', status: 'inactive', createdAt: AT, createdByActorId: 'a' }]
          page.commentCount = 1
        }),
      ),
    ).toEqual(['it is purged, and comment c9 is not redacted'])
  })

  it('still refuses an empty title on a page that is not purged', async () => {
    const files = withPage('p-gone', (page) => (page.title = ''))
    expect((await problemsOf(files)).map((problem) => problem.problem)).toEqual(
      expect.arrayContaining([expect.stringMatching(/^title: /)]),
    )
  })

  it('refuses a purgedAt that is not a time', async () => {
    expect(await goneProblems(archive(5, (page) => (page.purgedAt = 'yesterday')))).toEqual([
      'purgedAt is "yesterday", not an ISO 8601 time',
    ])
  })
})

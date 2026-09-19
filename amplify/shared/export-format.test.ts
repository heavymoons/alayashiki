import { describe, expect, it } from 'vitest'

import {
  FORMAT_VERSION,
  bytesPath,
  markdownIndex,
  objectMarkdown,
  objectPath,
  serialise,
  sha256Hex,
  treePath,
  treeProblems,
  verifyArchive,
} from './export-format'
import type { ArchiveCounts, ArchiveObject, Manifest, MarkdownNode, TreeNode } from './export-format'
import { MAX_ANCESTOR_HOPS } from './constants'

/**
 * The verifier, one rule at a time.
 *
 * Each case starts from an archive that passes and breaks exactly one thing,
 * then asks that the answer names that thing and where. An archive that merely
 * fails would pass a verifier that failed everything; what is being pinned is
 * that each rule is there, and that it says which file.
 */

type Files = Map<string, Buffer>

const fileBytes = Buffer.from('the bytes of a file')
const bodyBytes = Buffer.from('x'.repeat(70_000))
const fileSha = sha256Hex(fileBytes)
const bodySha = sha256Hex(bodyBytes)

const baseObjects = (): ArchiveObject[] => [
  {
    objectId: 'dir-1',
    kind: 'directory',
    title: 'docs',
    tags: [],
    currentRevisionId: 'd-r1',
    createdAt: '2026-09-01T00:00:00.000Z',
    updatedAt: '2026-09-01T00:00:00.000Z',
    file: { parentObjectId: 'root', normalizedName: 'docs', childCount: 1 },
    revisions: [{ revisionId: 'd-r1', createdAt: '2026-09-01T00:00:00.000Z', createdByActorId: 'a', content: '' }],
  },
  {
    objectId: 'file-1',
    kind: 'file',
    title: 'a.txt',
    tags: ['topic:x'],
    currentRevisionId: 'f-r2',
    createdAt: '2026-09-01T00:00:00.000Z',
    updatedAt: '2026-09-02T00:00:00.000Z',
    file: { parentObjectId: 'dir-1', normalizedName: 'a.txt' },
    revisions: [
      { revisionId: 'f-r1', createdAt: '2026-09-01T00:00:00.000Z', createdByActorId: 'a', content: '' },
      {
        revisionId: 'f-r2',
        parentRevisionId: 'f-r1',
        createdAt: '2026-09-02T00:00:00.000Z',
        createdByActorId: 'a',
        content: '',
        artifact: {
          artifactId: 'art-1',
          sha256: fileSha,
          checksumSha256: Buffer.from(fileSha, 'hex').toString('base64'),
          s3Key: 'committed/art-1',
          versionId: 'v1',
        },
      },
    ],
  },
  {
    objectId: 'note-1',
    kind: 'note',
    title: 'long',
    tags: [],
    currentRevisionId: 'n-r1',
    createdAt: '2026-09-01T00:00:00.000Z',
    updatedAt: '2026-09-01T00:00:00.000Z',
    revisions: [
      { revisionId: 'n-r1', createdAt: '2026-09-01T00:00:00.000Z', createdByActorId: 'a', contentSha256: bodySha },
    ],
  },
  {
    objectId: 'eph-1',
    kind: 'file',
    title: 'gone.png',
    tags: [],
    currentRevisionId: 'e-r1',
    createdAt: '2026-09-01T00:00:00.000Z',
    updatedAt: '2026-09-01T00:00:00.000Z',
    file: { parentObjectId: 'root' },
    revisions: [
      {
        revisionId: 'e-r1',
        createdAt: '2026-09-01T00:00:00.000Z',
        createdByActorId: 'a',
        artifact: { artifactId: 'art-e', sha256: 'f'.repeat(64), s3Key: 'ephemeral/art-e' },
        bytes: 'expired',
      },
    ],
  },
  {
    objectId: 'purged-1',
    kind: 'file',
    title: '[purged]',
    tags: [],
    currentRevisionId: 'p-r2',
    createdAt: '2026-09-01T00:00:00.000Z',
    updatedAt: '2026-09-03T00:00:00.000Z',
    deletedAt: '2026-09-03T00:00:00.000Z',
    purgeState: 'requested',
    file: { parentObjectId: 'root' },
    revisions: [
      { revisionId: 'p-r1', createdAt: '2026-09-01T00:00:00.000Z', createdByActorId: 'a', redactedAt: '2026-09-03T01:00:00.000Z' },
      {
        revisionId: 'p-r2',
        parentRevisionId: 'p-r1',
        createdAt: '2026-09-03T00:00:00.000Z',
        createdByActorId: 'a',
        redactedAt: '2026-09-03T01:00:00.000Z',
      },
    ],
  },
]

const counts = (objects: ArchiveObject[], extra: Partial<ArchiveCounts> = {}): ArchiveCounts => ({
  objects: objects.length,
  revisions: objects.reduce((n, o) => n + o.revisions.length, 0),
  tombstones: objects.filter((o) => o.deletedAt).length,
  purged: objects.filter((o) => o.purgeState).length,
  redactedRevisions: objects.reduce((n, o) => n + o.revisions.filter((r) => r.redactedAt).length, 0),
  bytes: 2,
  expiredBytes: 1,
  pendingUploads: 0,
  auditEvents: 1,
  ...extra,
})

/** Lays out an archive, and a manifest that describes it exactly. */
const build = (
  objects: ArchiveObject[] = baseObjects(),
  change: (files: Files, manifest: Manifest) => void = () => undefined,
): Files => {
  const files: Files = new Map()
  files.set('workspace.json', Buffer.from(serialise({ label: 'me', purpose: 'personal' })))
  files.set('audit.json', Buffer.from(serialise([{ eventId: 'e', occurredAt: 't', actorId: 'a', action: 'purge' }])))
  for (const object of objects) files.set(objectPath(object.objectId), Buffer.from(serialise(object)))
  files.set(bytesPath(fileSha), fileBytes)
  files.set(bytesPath(bodySha), bodyBytes)
  files.set('markdown/index.md', Buffer.from('# index\n'))

  const manifest: Manifest = {
    formatVersion: FORMAT_VERSION,
    exportId: 'exp-1',
    exportedAt: 't0',
    completedAt: 't1',
    source: { purpose: 'personal' },
    backfillFlags: {},
    actors: [{ actorId: 'a', member: true }],
    counts: counts(objects),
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

  it('refuses a format version it does not know', async () => {
    const files = build(undefined, (_files, manifest) => {
      manifest.formatVersion = FORMAT_VERSION + 1
    })
    expect(await problemsOf(files)).toEqual([
      expect.objectContaining({ path: 'manifest.json', problem: expect.stringMatching(/formatVersion 2 is not one this reader knows/) }),
    ])
  })

  it('names a file whose contents changed by one byte', async () => {
    const files = build()
    const changed = Buffer.from(files.get(bytesPath(fileSha))!)
    changed[0] = changed[0]! ^ 1
    files.set(bytesPath(fileSha), changed)
    const problems = await problemsOf(files)
    expect(problems).toContainEqual(
      expect.objectContaining({ path: bytesPath(fileSha), problem: expect.stringMatching(/^sha256 is .*; the manifest says/) }),
    )
  })

  it('names a file whose size is not what the manifest says', async () => {
    const files = build()
    files.set('markdown/index.md', Buffer.from('# index\nmore\n'))
    const problems = await problemsOf(files)
    expect(problems).toContainEqual(expect.objectContaining({ path: 'markdown/index.md', problem: expect.stringMatching(/^size is 13 bytes; the manifest says 8/) }))
  })

  it('names a listed file that is not there', async () => {
    const files = build()
    files.delete('markdown/index.md')
    expect(await problemsOf(files)).toContainEqual({
      path: 'markdown/index.md',
      problem: 'listed in the manifest but not in the archive',
    })
  })

  it('refuses a manifest that lists an unsafe path or itself', async () => {
    const files = build(undefined, (all, manifest) => {
      manifest.files = [...all.keys()]
        .filter((path) => path !== 'manifest.json')
        .map((path) => ({ path, size: all.get(path)!.length, sha256: sha256Hex(all.get(path)!) }))
      manifest.files.push({ path: '../secret', size: 1, sha256: 'a' })
      manifest.files.push({ path: 'manifest.json', size: 1, sha256: 'a' })
    })
    const problems = await problemsOf(files)
    expect(problems).toContainEqual(expect.objectContaining({ path: 'manifest.json', problem: expect.stringMatching(/not a usable file entry.*\.\.\/secret/) }))
    expect(problems).toContainEqual({ path: 'manifest.json', problem: 'the manifest lists itself' })
  })

  it('requires workspace.json and audit.json', async () => {
    const files = build(undefined, (all) => {
      all.delete('workspace.json')
      all.delete('audit.json')
    })
    const problems = await problemsOf(files)
    expect(problems).toContainEqual({ path: 'workspace.json', problem: 'not listed in the manifest' })
    expect(problems).toContainEqual({ path: 'audit.json', problem: 'not listed in the manifest' })
  })

  it('names an object file that holds a different object', async () => {
    const objects = baseObjects()
    const files = build(objects, (all) => {
      all.set(objectPath('dir-1'), Buffer.from(serialise({ ...objects[0], objectId: 'dir-2' })))
    })
    expect(await problemsOf(files)).toContainEqual(
      expect.objectContaining({ path: objectPath('dir-1'), problem: expect.stringMatching(/names object dir-2/) }),
    )
  })

  it('names a chain that breaks', async () => {
    const objects = baseObjects()
    objects[1]!.revisions = [objects[1]!.revisions[1]!]
    const problems = await problemsOf(build(objects))
    expect(problems).toContainEqual({
      path: objectPath('file-1'),
      problem: 'the chain breaks: revision f-r1 is named as a parent but is not in the archive',
    })
  })

  it('names a currentRevisionId that is not among the revisions', async () => {
    const objects = baseObjects()
    objects[0]!.currentRevisionId = 'nowhere'
    expect(await problemsOf(build(objects))).toContainEqual({
      path: objectPath('dir-1'),
      problem: 'currentRevisionId nowhere is not among its revisions',
    })
  })

  it('names a chain that loops', async () => {
    const objects = baseObjects()
    objects[1]!.revisions[0]!.parentRevisionId = 'f-r2'
    expect(await problemsOf(build(objects))).toContainEqual({
      path: objectPath('file-1'),
      problem: 'the chain loops at revision f-r2',
    })
  })

  it('names a revision that is not on the chain', async () => {
    const objects = baseObjects()
    objects[0]!.revisions.push({ revisionId: 'stray', createdAt: 't', createdByActorId: 'a' })
    const problems = await problemsOf(build(objects, (_f, manifest) => {
      manifest.counts.revisions += 0
    }))
    expect(problems).toContainEqual({
      path: objectPath('dir-1'),
      problem: 'revision stray is not on the chain from currentRevisionId',
    })
  })

  it('names bytes a revision needs that the archive does not have', async () => {
    const files = build(undefined, (all, manifest) => {
      all.delete(bytesPath(fileSha))
      manifest.counts.bytes = 1
    })
    expect(await problemsOf(files)).toContainEqual({
      path: objectPath('file-1'),
      problem: `revision f-r2's artifact art-1 needs ${bytesPath(fileSha)}, which is not in the archive`,
    })
  })

  it('names a spilled body that the archive does not have', async () => {
    const files = build(undefined, (all, manifest) => {
      all.delete(bytesPath(bodySha))
      manifest.counts.bytes = 1
    })
    expect(await problemsOf(files)).toContainEqual({
      path: objectPath('note-1'),
      problem: `revision n-r1's body needs ${bytesPath(bodySha)}, which is not in the archive`,
    })
  })

  it('does not ask for bytes recorded as expired, and counts them', async () => {
    const result = await verify(build())
    expect(result.problems).toEqual([])
    const objects = baseObjects()
    delete objects[3]!.revisions[0]!.bytes
    const problems = await problemsOf(build(objects, (_f, manifest) => {
      manifest.counts.expiredBytes = 0
    }))
    expect(problems).toContainEqual({
      path: objectPath('eph-1'),
      problem: `revision e-r1's artifact art-e needs ${bytesPath('f'.repeat(64))}, which is not in the archive`,
    })
  })

  it('names a parent that is neither root nor in the archive', async () => {
    const objects = baseObjects()
    objects[1]!.file!.parentObjectId = 'elsewhere'
    expect(await problemsOf(build(objects))).toContainEqual({
      path: objectPath('file-1'),
      problem: 'parentObjectId elsewhere is neither root nor an object in the archive',
    })
  })

  /**
   * A tree the deployment never had, made of object-sized snapshots taken at
   * different moments. None of these is a state an import could restore, and
   * none of them is visible from any one object on its own.
   */
  it('names a loop the archive holds even though no read ever saw one', async () => {
    const objects = baseObjects()
    // dir-1 is under file-1's parent; file-1 says it is under dir-1.
    objects[0]!.file!.parentObjectId = 'dir-2'
    objects.push({
      objectId: 'dir-2',
      kind: 'directory',
      title: 'other',
      tags: [],
      currentRevisionId: 'd2-r1',
      createdAt: 't',
      updatedAt: 't',
      file: { parentObjectId: 'dir-1' },
      revisions: [{ revisionId: 'd2-r1', createdAt: 't', createdByActorId: 'a', content: '' }],
    })
    const problems = await problemsOf(build(objects))
    expect(problems).toContainEqual({
      path: objectPath('dir-1'),
      problem: 'the tree loops: dir-1 → dir-2 → dir-1',
    })
    expect(problems).toContainEqual({
      path: objectPath('dir-2'),
      problem: 'the tree loops: dir-2 → dir-1 → dir-2',
    })
  })

  it('names a live file left hanging from a directory that is gone', async () => {
    const objects = baseObjects()
    objects[0]!.deletedAt = '2026-09-04T00:00:00.000Z'
    const problems = await problemsOf(build(objects, (_f, manifest) => {
      manifest.counts.tombstones += 1
    }))
    expect(problems).toContainEqual({
      path: objectPath('file-1'),
      problem: 'its ancestor dir-1 is gone, so nothing could reach this again',
    })
  })

  it('names a node whose parent is not a directory at all', async () => {
    const objects = baseObjects()
    objects[1]!.file!.parentObjectId = 'eph-1'
    expect(await problemsOf(build(objects))).toContainEqual({
      path: objectPath('file-1'),
      problem: 'its parent eph-1 is a file, not a directory',
    })
  })

  it('names a live file in the tree with no parent recorded at all', async () => {
    const objects = baseObjects()
    delete objects[1]!.file!.parentObjectId
    expect(await problemsOf(build(objects))).toContainEqual({
      path: objectPath('file-1'),
      problem: 'a file in the tree with no parent',
    })
  })

  it('names a redacted revision that still carries a body', async () => {
    const objects = baseObjects()
    objects[4]!.revisions[0]!.content = 'the secret'
    expect(await problemsOf(build(objects))).toContainEqual({
      path: objectPath('purged-1'),
      problem: 'revision p-r1 is redacted but still carries a body or bytes',
    })
  })

  it('names a purged object whose revision still carries bytes', async () => {
    const objects = baseObjects()
    const revision = objects[4]!.revisions[1]!
    delete revision.redactedAt
    revision.artifact = { artifactId: 'art-p', sha256: fileSha, s3Key: 'committed/art-p' }
    const problems = await problemsOf(build(objects, (_f, manifest) => {
      manifest.counts.redactedRevisions -= 1
    }))
    expect(problems).toContainEqual({
      path: objectPath('purged-1'),
      problem: 'revision p-r2 belongs to a purged object but still carries a body or bytes',
    })
  })

  it('names bytes in the archive that no revision names', async () => {
    const stray = Buffer.from('what a purge should have destroyed')
    const files = build(undefined, (all, manifest) => {
      all.set(bytesPath(sha256Hex(stray)), stray)
      manifest.counts.bytes = 3
    })
    expect(await problemsOf(files)).toEqual([
      { path: bytesPath(sha256Hex(stray)), problem: 'no revision in the archive names these bytes' },
    ])
  })

  it('names a bytes file that is not named by its own hash', async () => {
    const files = build(undefined, (all) => {
      all.set(bytesPath('0'.repeat(64)), Buffer.from('not zero'))
    })
    expect(await problemsOf(files)).toContainEqual({
      path: bytesPath('0'.repeat(64)),
      problem: 'a file under bytes/ is not named by the hash of its contents',
    })
  })

  it('names counts that do not describe the archive', async () => {
    const files = build(undefined, (_f, manifest) => {
      manifest.counts.objects = 99
      manifest.counts.auditEvents = 0
    })
    const problems = await problemsOf(files)
    expect(problems).toContainEqual({ path: 'manifest.json', problem: 'counts.objects is 99; the archive holds 5' })
    expect(problems).toContainEqual({ path: 'manifest.json', problem: 'counts.auditEvents is 0; the archive holds 1' })
  })

  it('lists every problem rather than stopping at the first', async () => {
    const objects = baseObjects()
    objects[1]!.file!.parentObjectId = 'elsewhere'
    objects[0]!.currentRevisionId = 'nowhere'
    const files = build(objects)
    files.delete('markdown/index.md')
    const problems = await problemsOf(files)
    expect(problems.map((entry) => entry.path)).toEqual(
      expect.arrayContaining(['markdown/index.md', objectPath('dir-1'), objectPath('file-1')]),
    )
  })
})

describe('markdown', () => {
  it('writes the frontmatter the plan names, and the body', () => {
    const text = objectMarkdown(
      {
        objectId: 'task-1',
        kind: 'task',
        title: 'Say "hi": now',
        tags: ['topic:x', 'user:a'],
        currentRevisionId: 'r',
        createdAt: '2026-09-01T00:00:00.000Z',
        updatedAt: '2026-09-02T00:00:00.000Z',
        task: { status: 'next', dueAt: '2026-09-30' },
        revisions: [],
      },
      'the body',
    )
    expect(text).toBe(
      [
        '---',
        'title: "Say \\"hi\\": now"',
        'tags:',
        '  - "topic:x"',
        '  - "user:a"',
        'status: "next"',
        'dueAt: "2026-09-30"',
        'createdAt: "2026-09-01T00:00:00.000Z"',
        'updatedAt: "2026-09-02T00:00:00.000Z"',
        'objectId: "task-1"',
        '---',
        '',
        'the body',
        '',
      ].join('\n'),
    )
  })

  it('leaves out what does not apply', () => {
    const text = objectMarkdown(
      { objectId: 'n', kind: 'note', title: 't', tags: [], currentRevisionId: 'r', createdAt: 'c', updatedAt: 'u', revisions: [] },
      '',
    )
    expect(text).toContain('tags: []')
    expect(text).not.toContain('status:')
    expect(text).not.toContain('dueAt:')
  })

  it('lists files by their place in the tree and points at their bytes', () => {
    const nodes: MarkdownNode[] = [
      { objectId: 'd', kind: 'directory', title: 'docs', parentObjectId: 'root', deleted: false },
      { objectId: 'f', kind: 'file', title: 'a.txt', parentObjectId: 'd', deleted: false, sha256: 'ab' },
      { objectId: 'e', kind: 'file', title: 'old.png', parentObjectId: 'root', deleted: false, expired: true },
      { objectId: 'x', kind: 'file', title: 'gone', parentObjectId: 'root', deleted: true, sha256: 'cd' },
      { objectId: 'n', kind: 'note', title: 'hello', deleted: false },
    ]
    expect(treePath('f', new Map(nodes.map((node) => [node.objectId, node])))).toBe('/docs/a.txt')
    const index = markdownIndex(nodes)
    expect(index).toContain('- [/docs/a.txt](../bytes/ab)')
    expect(index).toContain('- /old.png (bytes expired)')
    expect(index).toContain('- [hello](notes/n.md)')
    expect(index).not.toContain('gone')
  })
})

describe('the tree on its own', () => {
  const node = (objectId: string, parentObjectId?: string, over: Partial<TreeNode> = {}): TreeNode => ({
    objectId,
    kind: 'directory',
    parentObjectId,
    deleted: false,
    ...over,
  })

  const map = (nodes: TreeNode[]) => new Map(nodes.map((entry) => [entry.objectId, entry]))

  it('is content with a tree', () => {
    expect(
      treeProblems(
        map([
          node('a', 'root'),
          node('b', 'a'),
          node('c', 'b', { kind: 'file' }),
          // A tombstone may hang from anything, including another tombstone.
          node('gone', 'also-gone', { deleted: true }),
          // Notes and tasks are not in the tree and are not asked about it.
          node('note', undefined, { kind: 'note' }),
        ]),
      ),
    ).toEqual([])
  })

  /**
   * The depth every ancestor walk in this system stops at. An archive deeper
   * than that holds a tree the deployment's own reads would refuse to follow,
   * so it is named here rather than after an import has written it.
   */
  it('refuses a tree deeper than any walk here follows', () => {
    const chain = [node('d0', 'root')]
    for (let level = 1; level <= MAX_ANCESTOR_HOPS + 2; level += 1) {
      chain.push(node(`d${level}`, `d${level - 1}`))
    }
    const problems = treeProblems(map(chain))
    expect(problems.map((problem) => problem.objectId)).toEqual([
      `d${MAX_ANCESTOR_HOPS + 1}`,
      `d${MAX_ANCESTOR_HOPS + 2}`,
    ])
    expect(problems[0]!.problem).toBe(
      `more than ${MAX_ANCESTOR_HOPS} levels below the root, which no ancestor walk here follows`,
    )
    // One level shallower is a tree this is content with.
    expect(treeProblems(map(chain.slice(0, MAX_ANCESTOR_HOPS + 1)))).toEqual([])
  })

  it('names an ancestor that is not in the archive at all', () => {
    expect(treeProblems(map([node('a', 'elsewhere')]))).toEqual([
      { objectId: 'a', problem: 'its ancestor elsewhere is not in the archive' },
    ])
  })
})

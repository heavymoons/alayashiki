/**
 * What an export archive is, how to tell a whole one from a broken one, and the
 * Markdown a person reads beside it.
 *
 * Pure, and deliberately so. The same checks run in three places that share
 * nothing else — `pnpm export:verify` on a laptop with no AWS credentials, the
 * import Lambda before it writes a single row, and the tests — and a rule about
 * what a sound archive is that lived in any one of them would be a rule the
 * other two could quietly disagree with. So nothing here reaches the network:
 * the caller hands over a function that reads a file by its path in the
 * archive, and gets back everything that is wrong with it.
 *
 * **The JSON is the archive; the Markdown is a view of it.** An import reads
 * `manifest.json`, `workspace.json`, `audit.json`, `objects/` and `bytes/`, and
 * never `markdown/`. The Markdown is still listed in the manifest and checked
 * like every other file, because a person reading a tampered copy deserves to
 * be told so as much as a machine does.
 *
 * The archive is a **logical** form rather than the rows as DynamoDB holds
 * them. No index key is written (`statusDueSk`, `actorPk`, `wsUpdatedSk`, …):
 * those are rebuilt by whoever reads the archive, from the same key builders
 * the writers use. That is what lets a storage migration be absorbed by the
 * exporter instead of by every archive ever made.
 */
import { createHash } from 'node:crypto'

import { MAX_ANCESTOR_HOPS } from './constants'

/** Bumped when a reader of version N could misread version N+1. An importer refuses one it does not know. */
export const FORMAT_VERSION = 1

/** The id of the directory every deployment has from the start, which is never itself exported. */
export const ARCHIVE_ROOT_ID = 'root'

export type ArchiveFile = {
  /** Relative to the archive's own root, with `/` separators. */
  path: string
  size: number
  /** Lower-case hex, because it is also the name a `bytes/` file goes by. */
  sha256: string
}

/**
 * Who a recorded actor id was, in the deployment the archive came from.
 *
 * The ids are written into the archive exactly as they were. Rewriting them
 * onto whoever imports is the importer's job; what the archive owes it is
 * enough to say, afterwards, who each of the originals had been.
 */
export type ArchiveActor = {
  actorId: string
  /** False when no `Member` row named this id at export time. */
  member: boolean
  role?: string
  status?: string
  displayName?: string
  email?: string
}

export type ArchiveCounts = {
  objects: number
  revisions: number
  tombstones: number
  purged: number
  redactedRevisions: number
  /** Distinct files under `bytes/`. */
  bytes: number
  /** Revisions whose ephemeral bytes had passed their deadline, recorded as `bytes: "expired"`. */
  expiredBytes: number
  /** Files still waiting for their first upload. Not written: they name no bytes and appear in no listing. */
  pendingUploads: number
  auditEvents: number
}

export type Manifest = {
  formatVersion: number
  exportId: string
  exportedAt: string
  completedAt: string
  source: { workspaceRef?: string; purpose?: string; label?: string }
  /** Each `BackfillState` completion row that was up, and when it went up. */
  backfillFlags: Record<string, string>
  actors: ArchiveActor[]
  counts: ArchiveCounts
  /** Every file in the archive except `manifest.json` itself. */
  files: ArchiveFile[]
}

export type ArchiveWorkspace = {
  label?: string
  purpose?: string
  projectScope?: string[]
  describedBy?: string
  describedAt?: string
}

/**
 * The bytes a revision named, as it named them.
 *
 * `sha256` is the hex of `checksumSha256` and the name of the file under
 * `bytes/`. `versionId` and `s3Key` are where they were in the source bucket;
 * an importer puts them somewhere new and records that instead.
 */
export type ArchiveArtifact = {
  artifactId: string
  /** Absent only when the revision recorded no checksum and the bytes were not there to ask. */
  sha256?: string
  checksumSha256?: string
  size?: number
  declaredMimeType?: string
  s3Key: string
  versionId?: string
  expiresAt?: string
}

export type ArchiveRevision = {
  revisionId: string
  parentRevisionId?: string
  createdAt: string
  createdByActorId: string
  createdByAgent?: string
  /** Kept out of `byActor` when it was written: the first revision of a file whose bytes had not come yet. */
  unattributed?: boolean
  /** The body when it rode inline. */
  content?: string
  /** The body when it had spilled to the bucket: the name of its file under `bytes/`. */
  contentSha256?: string
  contentBytes?: number
  metadata?: unknown
  artifact?: ArchiveArtifact
  /** Set when the revision names bytes the archive deliberately does not carry. */
  bytes?: 'expired'
  redactedAt?: string
  redactedByActorId?: string
  purgeJobId?: string
}

export type ArchiveTask = {
  status: string
  dueAt?: string
  priority?: number
  completedAt?: string
}

export type ArchiveFileFacet = {
  parentObjectId?: string
  normalizedName?: string
  childCount?: number
  currentArtifactId?: string
  declaredMimeType?: string
  size?: number
}

export type ArchiveObject = {
  objectId: string
  kind: string
  title: string
  tags: string[]
  currentRevisionId: string
  createdAt: string
  updatedAt: string
  createdByActorId?: string
  lastEditedByActorId?: string
  /** A tombstone. */
  deletedAt?: string
  purgeState?: string
  task?: ArchiveTask
  file?: ArchiveFileFacet
  /** The chain from the first revision to `currentRevisionId`, oldest first. */
  revisions: ArchiveRevision[]
}

export type ArchiveAuditEvent = {
  eventId: string
  occurredAt: string
  actorId: string
  action: string
  objectId?: string
  jobId?: string
  note?: string
}

export const MANIFEST_PATH = 'manifest.json'
export const WORKSPACE_PATH = 'workspace.json'
export const AUDIT_PATH = 'audit.json'
export const MARKDOWN_INDEX_PATH = 'markdown/index.md'
export const objectPath = (objectId: string): string => `objects/${objectId}.json`
export const bytesPath = (sha256: string): string => `bytes/${sha256}`

/** A base64 SHA-256, as S3 and the revisions carry it, as the hex a `bytes/` file is named by. */
export const sha256HexOfBase64 = (checksum: string): string =>
  Buffer.from(checksum, 'base64').toString('hex')

export const sha256Hex = (data: Uint8Array | string): string =>
  createHash('sha256').update(data).digest('hex')

/** The same serialisation everywhere, so an unchanged object is an unchanged file. */
export const serialise = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`

// ---------------------------------------------------------------------------
// The tree
// ---------------------------------------------------------------------------

/** All the tree asks of a node: what it is, where it hangs, and whether it is still there. */
export type TreeNode = {
  objectId: string
  kind: string
  parentObjectId?: string
  /** Deleted or purged: either way it is out of every listing. */
  deleted: boolean
}

export type TreeProblem = { objectId: string; problem: string }

/**
 * Every way the tree in an archive can fail to be a tree.
 *
 * An export reads one object at a time and does not stop the writers, so the
 * archive is a set of object-sized snapshots taken at different moments. Across
 * them the tree can say things the deployment never said: write B, move B to
 * the root, move A under B, write A, and the archive holds a cycle although
 * every read was of a correct database. The same interleaving can leave a live
 * file hanging from a directory that was deleted after the file was read.
 *
 * Neither is a state an importer could restore — a cycle has no order to write
 * the parents in, and a live child of a tombstone is a file no listing would
 * ever reach — so both have to be found, and found by reading the archive
 * rather than by trusting the export that produced it.
 *
 * Only what is still there is walked. A tombstone's parent may perfectly well
 * be another tombstone, and a purged file keeps the parent it had; the rule is
 * about what somebody would open.
 *
 * `MAX_ANCESTOR_HOPS` is the depth every ancestor walk in this system stops at,
 * so an archive deeper than that is one the deployment's own reads would refuse
 * to follow.
 */
export const treeProblems = (nodes: ReadonlyMap<string, TreeNode>): TreeProblem[] => {
  const problems: TreeProblem[] = []

  for (const node of nodes.values()) {
    if (node.deleted) continue
    if (node.kind !== 'file' && node.kind !== 'directory') continue
    if (node.parentObjectId === undefined) {
      problems.push({ objectId: node.objectId, problem: `a ${node.kind} in the tree with no parent` })
      continue
    }

    const seen = new Set<string>([node.objectId])
    let cursor: string | undefined = node.parentObjectId
    for (let hop = 0; ; hop += 1) {
      if (cursor === undefined || cursor === ARCHIVE_ROOT_ID) break
      if (seen.has(cursor)) {
        problems.push({ objectId: node.objectId, problem: `the tree loops: ${[...seen, cursor].join(' → ')}` })
        break
      }
      if (hop >= MAX_ANCESTOR_HOPS) {
        problems.push({
          objectId: node.objectId,
          problem: `more than ${MAX_ANCESTOR_HOPS} levels below the root, which no ancestor walk here follows`,
        })
        break
      }
      const parent: TreeNode | undefined = nodes.get(cursor)
      if (!parent) {
        // Named as missing here as well as by the archive-wide check, because
        // this walk is also run by the export, where there is no such check.
        problems.push({ objectId: node.objectId, problem: `its ancestor ${cursor} is not in the archive` })
        break
      }
      if (parent.kind !== 'directory') {
        problems.push({ objectId: node.objectId, problem: `its parent ${cursor} is a ${parent.kind}, not a directory` })
        break
      }
      if (parent.deleted) {
        problems.push({
          objectId: node.objectId,
          problem: `its ancestor ${cursor} is gone, so nothing could reach this again`,
        })
        break
      }
      seen.add(cursor)
      cursor = parent.parentObjectId
    }
  }

  return problems.sort((a, b) => (a.objectId < b.objectId ? -1 : a.objectId > b.objectId ? 1 : 0))
}

// ---------------------------------------------------------------------------
// Verification
// ---------------------------------------------------------------------------

/** Reads one file of the archive by its path, or answers `undefined` when there is no such file. */
export type ArchiveReader = (path: string) => Promise<Uint8Array | undefined>

/** One thing wrong, and where. `path` is the file the problem was found in or about. */
export type VerifyProblem = { path: string; problem: string }

export type VerifyResult = {
  ok: boolean
  problems: VerifyProblem[]
  manifest?: Manifest
}

const HEX_SHA256 = /^[0-9a-f]{64}$/

/**
 * A path an archive may contain.
 *
 * Relative, forward-slashed, no empty or dot segments. A manifest naming
 * `../../etc/passwd` is a manifest that would have `export:verify` read
 * whatever it liked off the disk of whoever ran it.
 */
const safePath = (path: string): boolean =>
  typeof path === 'string' &&
  path.length > 0 &&
  !path.startsWith('/') &&
  !path.includes('\\') &&
  path.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..')

const parseJson = (data: Uint8Array): { ok: true; value: unknown } | { ok: false; error: string } => {
  try {
    return { ok: true, value: JSON.parse(Buffer.from(data).toString('utf8')) }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Everything wrong with an archive, listed rather than stopped at.
 *
 * What a sound archive is, rule by rule:
 *
 * 1. `manifest.json` is there, parses, and is a format this code knows.
 * 2. Every file the manifest lists is there, with the size and SHA-256 it says.
 *    That one rule is what catches a byte changed anywhere; everything below
 *    is about an archive whose files are intact and whose *meaning* is not.
 * 3. `workspace.json` and `audit.json` are listed, and there is a file under
 *    `objects/` for every object counted.
 * 4. Each object's revisions form one chain: from `currentRevisionId`, through
 *    `parentRevisionId`, to a revision with no parent — every link present, no
 *    loop, and nothing in the list that is not on it.
 * 5. Every revision that names bytes has them under `bytes/`, unless it
 *    records them as `expired`. A spilled body likewise.
 * 6. Every `parentObjectId` is `root` or an object in the archive, and the
 *    live objects make a tree: every ancestor of something still there is a
 *    directory that is still there, no loop, no deeper than the walks here go.
 * 7. A redacted revision carries no body and no bytes, and neither does any
 *    revision of a purged object. Nor does any file under `bytes/` exist that
 *    no revision names — which is where purged content would hide.
 * 8. The counts in the manifest are the counts of what is there.
 *
 * Problems are collected rather than thrown, because the person reading the
 * answer is deciding whether to export again, and "the first thing wrong" does
 * not tell them how much is.
 */
export const verifyArchive = async (read: ArchiveReader): Promise<VerifyResult> => {
  const problems: VerifyProblem[] = []
  const report = (path: string, problem: string) => problems.push({ path, problem })

  const manifestData = await read(MANIFEST_PATH)
  if (!manifestData) {
    report(MANIFEST_PATH, 'missing: an archive without its manifest is an export that did not finish')
    return { ok: false, problems }
  }
  const parsedManifest = parseJson(manifestData)
  if (!parsedManifest.ok || !isRecord(parsedManifest.value)) {
    report(MANIFEST_PATH, `not a JSON object${parsedManifest.ok ? '' : `: ${parsedManifest.error}`}`)
    return { ok: false, problems }
  }
  const manifest = parsedManifest.value as unknown as Manifest
  if (manifest.formatVersion !== FORMAT_VERSION) {
    report(
      MANIFEST_PATH,
      `formatVersion ${String(manifest.formatVersion)} is not one this reader knows (expected ${FORMAT_VERSION})`,
    )
    return { ok: false, problems, manifest }
  }
  if (!Array.isArray(manifest.files)) {
    report(MANIFEST_PATH, 'files is not a list')
    return { ok: false, problems, manifest }
  }

  // 2. Every listed file, whole.
  const listed = new Map<string, ArchiveFile>()
  /** The contents of files that matched, so nothing below reads a file the check above refused. */
  const intact = new Map<string, Uint8Array>()
  for (const entry of manifest.files) {
    if (!isRecord(entry) || !safePath(String(entry.path))) {
      report(MANIFEST_PATH, `not a usable file entry: ${JSON.stringify(entry)}`)
      continue
    }
    const path = String(entry.path)
    if (path === MANIFEST_PATH) {
      report(MANIFEST_PATH, 'the manifest lists itself')
      continue
    }
    if (listed.has(path)) {
      report(path, 'listed more than once in the manifest')
      continue
    }
    listed.set(path, entry as ArchiveFile)
    const data = await read(path)
    if (!data) {
      report(path, 'listed in the manifest but not in the archive')
      continue
    }
    let sound = true
    if (data.length !== Number(entry.size)) {
      report(path, `size is ${data.length} bytes; the manifest says ${String(entry.size)}`)
      sound = false
    }
    const actual = sha256Hex(data)
    if (actual !== entry.sha256) {
      report(path, `sha256 is ${actual}; the manifest says ${String(entry.sha256)}`)
      sound = false
    }
    if (path.startsWith('bytes/') && path !== bytesPath(actual) && sound) {
      report(path, 'a file under bytes/ is not named by the hash of its contents')
    }
    if (sound) intact.set(path, data)
  }

  // 3. The files every archive has.
  for (const required of [WORKSPACE_PATH, AUDIT_PATH]) {
    if (!listed.has(required)) report(required, 'not listed in the manifest')
  }

  const readJson = (path: string): unknown => {
    const data = intact.get(path)
    if (!data) return undefined
    const parsed = parseJson(data)
    if (!parsed.ok) {
      report(path, `not valid JSON: ${parsed.error}`)
      return undefined
    }
    return parsed.value
  }

  const workspace = readJson(WORKSPACE_PATH)
  if (listed.has(WORKSPACE_PATH) && intact.has(WORKSPACE_PATH) && !isRecord(workspace)) {
    report(WORKSPACE_PATH, 'not a JSON object')
  }
  const audit = readJson(AUDIT_PATH)
  if (intact.has(AUDIT_PATH) && !Array.isArray(audit)) report(AUDIT_PATH, 'not a list')

  const objectPaths = [...listed.keys()].filter((path) => /^objects\/[^/]+\.json$/.test(path)).sort()
  const objects = new Map<string, ArchiveObject>()
  for (const path of objectPaths) {
    const value = readJson(path)
    if (value === undefined) continue
    if (!isRecord(value) || typeof value.objectId !== 'string' || !Array.isArray(value.revisions)) {
      report(path, 'not an object record')
      continue
    }
    if (path !== objectPath(value.objectId)) {
      report(path, `names object ${value.objectId}, which belongs at ${objectPath(value.objectId)}`)
      continue
    }
    objects.set(value.objectId, value as unknown as ArchiveObject)
  }

  const namedBytes = new Set<string>()
  let revisionCount = 0
  let redactedCount = 0
  let expiredCount = 0
  let tombstones = 0
  let purged = 0

  const needBytes = (where: string, sha256: string, what: string) => {
    if (!HEX_SHA256.test(sha256)) {
      report(where, `${what} names ${sha256}, which is not a SHA-256`)
      return
    }
    namedBytes.add(bytesPath(sha256))
    if (!listed.has(bytesPath(sha256))) report(where, `${what} needs ${bytesPath(sha256)}, which is not in the archive`)
  }

  for (const [objectId, object] of objects) {
    const where = objectPath(objectId)
    if (object.deletedAt) tombstones += 1
    if (object.purgeState) purged += 1

    // 4. One closed chain.
    const byId = new Map<string, ArchiveRevision>()
    for (const revision of object.revisions) {
      if (!isRecord(revision) || typeof revision.revisionId !== 'string') {
        report(where, 'a revision without a revisionId')
        continue
      }
      if (byId.has(revision.revisionId)) report(where, `revision ${revision.revisionId} appears twice`)
      byId.set(revision.revisionId, revision)
    }
    revisionCount += byId.size

    const onChain = new Set<string>()
    let cursor: string | undefined = object.currentRevisionId
    if (!cursor || !byId.has(cursor)) {
      report(where, `currentRevisionId ${String(cursor)} is not among its revisions`)
    } else {
      while (cursor) {
        if (onChain.has(cursor)) {
          report(where, `the chain loops at revision ${cursor}`)
          break
        }
        const revision = byId.get(cursor)
        if (!revision) {
          report(where, `the chain breaks: revision ${cursor} is named as a parent but is not in the archive`)
          break
        }
        onChain.add(cursor)
        cursor = revision.parentRevisionId
      }
      for (const revisionId of byId.keys()) {
        if (!onChain.has(revisionId)) report(where, `revision ${revisionId} is not on the chain from currentRevisionId`)
      }
    }

    // 6. A parent that exists.
    const parent = object.file?.parentObjectId
    if (parent !== undefined && parent !== ARCHIVE_ROOT_ID && !objects.has(parent)) {
      report(where, `parentObjectId ${parent} is neither root nor an object in the archive`)
    }

    for (const revision of byId.values()) {
      const at = `revision ${revision.revisionId}`
      const carries =
        revision.content !== undefined ||
        revision.contentSha256 !== undefined ||
        revision.artifact !== undefined

      if (revision.redactedAt) {
        redactedCount += 1
        // 7. Redacted means nothing to read.
        if (carries || revision.contentBytes !== undefined || revision.bytes !== undefined) {
          report(where, `${at} is redacted but still carries a body or bytes`)
        }
        continue
      }
      if (object.purgeState && carries) {
        report(where, `${at} belongs to a purged object but still carries a body or bytes`)
        continue
      }

      // 5. Bytes that are there.
      if (revision.contentSha256 !== undefined) needBytes(where, revision.contentSha256, `${at}'s body`)
      if (revision.bytes === 'expired') {
        expiredCount += 1
        if (!revision.artifact) report(where, `${at} records expired bytes but names none`)
        continue
      }
      if (revision.bytes !== undefined) report(where, `${at} has an unknown bytes marker ${String(revision.bytes)}`)
      if (revision.artifact) {
        needBytes(where, String(revision.artifact.sha256), `${at}'s artifact ${revision.artifact.artifactId}`)
      }
    }
  }

  // 6, again: the tree the live objects make, whole.
  for (const { objectId, problem } of treeProblems(
    new Map(
      [...objects.values()].map((entry) => [
        entry.objectId,
        {
          objectId: entry.objectId,
          kind: entry.kind,
          parentObjectId: entry.file?.parentObjectId,
          deleted: Boolean(entry.deletedAt || entry.purgeState),
        },
      ]),
    ),
  )) {
    report(objectPath(objectId), problem)
  }

  // 7, again: nothing under bytes/ that nobody names.
  for (const path of listed.keys()) {
    if (path.startsWith('bytes/') && !namedBytes.has(path)) {
      report(path, 'no revision in the archive names these bytes')
    }
  }

  // 8. Counts that describe what is there.
  const counts = isRecord(manifest.counts) ? (manifest.counts as Record<string, unknown>) : undefined
  if (!counts) {
    report(MANIFEST_PATH, 'counts is missing')
  } else {
    const actual: Partial<ArchiveCounts> = {
      objects: objectPaths.length,
      revisions: revisionCount,
      tombstones,
      purged,
      redactedRevisions: redactedCount,
      bytes: [...listed.keys()].filter((path) => path.startsWith('bytes/')).length,
      expiredBytes: expiredCount,
      auditEvents: Array.isArray(audit) ? audit.length : undefined,
    }
    for (const [name, value] of Object.entries(actual)) {
      if (value === undefined) continue
      if (counts[name] !== value) {
        report(MANIFEST_PATH, `counts.${name} is ${String(counts[name])}; the archive holds ${value}`)
      }
    }
  }

  return { ok: problems.length === 0, problems, manifest }
}

// ---------------------------------------------------------------------------
// Markdown
// ---------------------------------------------------------------------------

/** Where a note's or task's Markdown goes. By id, so a retitled object does not leave its old file behind. */
export const markdownPath = (object: Pick<ArchiveObject, 'kind' | 'objectId'>): string =>
  `markdown/${object.kind === 'task' ? 'tasks' : 'notes'}/${object.objectId}.md`

/** Whether an object gets a Markdown file of its own: a note or task that is still there. */
export const hasMarkdown = (object: Pick<ArchiveObject, 'kind' | 'deletedAt' | 'purgeState'>): boolean =>
  (object.kind === 'note' || object.kind === 'task') && !object.deletedAt && !object.purgeState

/**
 * A YAML scalar. A JSON string is a valid double-quoted YAML scalar, which
 * spares this from knowing which of YAML's many unquoted forms a title could
 * accidentally be read as.
 */
const yaml = (value: string): string => JSON.stringify(value)

/**
 * A note or task as a person would want to read it: frontmatter, then the body.
 *
 * The frontmatter is what the plan names — title, tags, status, dueAt,
 * createdAt, updatedAt, objectId — and fields that do not apply are left out
 * rather than written empty.
 */
export const objectMarkdown = (object: ArchiveObject, content: string): string => {
  const lines = ['---', `title: ${yaml(object.title)}`]
  if (object.tags.length === 0) lines.push('tags: []')
  else lines.push('tags:', ...object.tags.map((tag) => `  - ${yaml(tag)}`))
  if (object.task) {
    lines.push(`status: ${yaml(object.task.status)}`)
    if (object.task.dueAt) lines.push(`dueAt: ${yaml(object.task.dueAt)}`)
  }
  lines.push(
    `createdAt: ${yaml(object.createdAt)}`,
    `updatedAt: ${yaml(object.updatedAt)}`,
    `objectId: ${yaml(object.objectId)}`,
    '---',
    '',
  )
  return `${lines.join('\n')}\n${content}${content.endsWith('\n') || content === '' ? '' : '\n'}`
}

/** What the index needs to know about one object, and no more. */
export type MarkdownNode = {
  objectId: string
  kind: string
  title: string
  parentObjectId?: string
  deleted: boolean
  /** For a file: the bytes its current revision names. */
  sha256?: string
  expired?: boolean
}

/**
 * The path of a node through the tree, from root.
 *
 * A parent that is not known, or a loop, ends the walk where it is rather than
 * throwing: this is a reading aid, and the verifier is what says a tree is
 * broken.
 */
export const treePath = (objectId: string, nodes: ReadonlyMap<string, MarkdownNode>): string => {
  const names: string[] = []
  const seen = new Set<string>()
  let cursor: string | undefined = objectId
  while (cursor && cursor !== ARCHIVE_ROOT_ID && !seen.has(cursor)) {
    seen.add(cursor)
    const node = nodes.get(cursor)
    if (!node) {
      names.push(`(${cursor})`)
      break
    }
    names.push(node.title)
    cursor = node.parentObjectId
  }
  return `/${names.reverse().join('/')}`
}

const escapeLinkText = (text: string): string => text.replace(/([\\[\]])/g, '\\$1')

/**
 * `markdown/index.md`: every note and task that is still there, and every file
 * by its place in the tree, pointing at its bytes.
 *
 * Sorted, so the same workspace exported twice gives the same file.
 */
export const markdownIndex = (nodes: readonly MarkdownNode[]): string => {
  const byId = new Map(nodes.map((node) => [node.objectId, node]))
  const live = nodes.filter((node) => !node.deleted)
  const sortBy = <T>(items: T[], key: (item: T) => string) =>
    [...items].sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0))

  const lines = ['# Workspace export', '']
  for (const [heading, kind, folder] of [
    ['Notes', 'note', 'notes'],
    ['Tasks', 'task', 'tasks'],
  ] as const) {
    lines.push(`## ${heading}`, '')
    const rows = sortBy(
      live.filter((node) => node.kind === kind),
      (node) => `${node.title} ${node.objectId}`,
    )
    if (rows.length === 0) lines.push('(none)')
    for (const node of rows) {
      lines.push(`- [${escapeLinkText(node.title)}](${folder}/${node.objectId}.md)`)
    }
    lines.push('')
  }

  lines.push('## Files', '')
  const files = sortBy(
    live
      .filter((node) => node.kind === 'file')
      .map((node) => ({ node, path: treePath(node.objectId, byId) })),
    (row) => `${row.path} ${row.node.objectId}`,
  )
  if (files.length === 0) lines.push('(none)')
  for (const { node, path } of files) {
    if (node.sha256) lines.push(`- [${escapeLinkText(path)}](../${bytesPath(node.sha256)})`)
    else lines.push(`- ${escapeLinkText(path)} (${node.expired ? 'bytes expired' : 'no bytes'})`)
  }
  lines.push('')
  return lines.join('\n')
}

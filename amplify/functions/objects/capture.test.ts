import { beforeAll, describe, expect, it } from 'vitest'

import { CAPTURE_MAX_ITEMS } from '../../shared/constants'

// The builder reads table names lazily, so the environment only has to exist.
for (const name of [
  'OBJECT_TABLE',
  'REVISION_TABLE',
  'OBJECT_TAG_TABLE',
  'TASK_FACET_TABLE',
  'FILE_FACET_TABLE',
  'MEMBER_TABLE',
  'WORKSPACE_TABLE',
  'TAG_STAT_TABLE',
  'ARTIFACT_TABLE',
]) {
  process.env[name] = process.env[name] ?? `test-${name}`
}

let captureTransactItems: typeof import('./handler')['captureTransactItems']

beforeAll(async () => {
  ;({ captureTransactItems } = await import('./handler'))
})

/**
 * `TransactWriteItems` refuses more than a hundred actions, and a full capture
 * with a project sits exactly on that number. The point of building the real
 * transaction here — rather than multiplying two constants — is that a new
 * machine tag in `mergeMachineTags` would silently add twenty actions, and this
 * is what notices.
 */
describe('a full capture fits in one transaction', () => {
  const lines = Array.from({ length: CAPTURE_MAX_ITEMS }, (_, i) => `line ${i}`)
  const objectIds = lines.map((_, i) => `obj-${i}`)
  const now = '2026-08-30T00:00:00.000Z'

  it('stays within the limit at its worst, which is with a project', () => {
    const items = captureTransactItems({
      lines,
      objectIds,
      projectTag: 'project:alayashiki',
      memberId: 'member-1',
      now,
    })
    expect(items.length).toBeLessThanOrEqual(100)
  })

  it('costs fewer actions without a project', () => {
    const withProject = captureTransactItems({
      lines, objectIds, projectTag: 'project:x', memberId: 'm', now,
    })
    const without = captureTransactItems({ lines, objectIds, memberId: 'm', now })
    expect(without.length).toBeLessThan(withProject.length)
    expect(without.length).toBeLessThanOrEqual(100)
  })
})

describe('what a captured task carries', () => {
  const built = () =>
    captureTransactItems({
      lines: ['first', 'second'],
      objectIds: ['obj-a', 'obj-b'],
      projectTag: 'project:alayashiki',
      memberId: 'member-1',
      agent: 'claude',
      now: '2026-08-30T00:00:00.000Z',
    })

  const facets = () =>
    built()
      .map((item) => (item as { Put?: { Item?: Record<string, unknown> } }).Put?.Item)
      .filter((item) => item?.__typename === 'TaskFacet')

  it('lands in inbox with no due date', () => {
    for (const facet of facets()) {
      expect(facet!.status).toBe('inbox')
      expect(facet!.dueAt).toBeUndefined()
    }
  })

  it('orders the batch by position, though every item shares one createdAt', () => {
    const [first, second] = facets()
    expect(String(first!.statusDueSk)).toContain('#00#')
    expect(String(second!.statusDueSk)).toContain('#01#')
    expect([String(second!.statusDueSk), String(first!.statusDueSk)].sort()).toEqual([
      String(first!.statusDueSk),
      String(second!.statusDueSk),
    ])
  })

  it('routes by project and by nothing else, but keeps the audit tag', () => {
    const objects = built()
      .map((item) => (item as { Put?: { Item?: Record<string, unknown> } }).Put?.Item)
      .filter((item) => item?.__typename === 'Object')
    for (const object of objects) {
      const tags = object!.tags as string[]
      expect(tags).toContain('project:alayashiki')
      expect(tags).toContain('userId:member-1')
      // Capture decides nothing about who does it.
      expect(tags.some((tag) => tag.startsWith('context:'))).toBe(false)
      expect(tags.some((tag) => tag.startsWith('user:'))).toBe(false)
      expect(object!.kind).toBe('task')
      expect(object!.snippet).toBe('')
    }
  })

  it('writes an empty body, so nothing spills to S3', () => {
    const revisions = built()
      .map((item) => (item as { Put?: { Item?: Record<string, unknown> } }).Put?.Item)
      .filter((item) => item?.__typename === 'ObjectRevision')
    expect(revisions).toHaveLength(2)
    for (const revision of revisions) {
      expect(revision!.content).toBe('')
      expect(revision!.contentS3Key).toBeUndefined()
    }
  })
})

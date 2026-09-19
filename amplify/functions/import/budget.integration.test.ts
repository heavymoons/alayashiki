import { PutCommand } from '@aws-sdk/lib-dynamodb'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { WORKSPACE_ID } from '../../shared/constants'
import { localAvailable } from '../../testing/local'
import {
  archiveOf,
  describeWorkspaceRow,
  directory,
  exportToCompletion,
  fileNode,
  importToCompletion,
  placeArchive,
  scanAll,
  snapshot,
  startDeployment,
  upload,
} from './fixture'
import type { Deployment } from './fixture'

/**
 * One object, and one audit log, bigger than one invocation.
 *
 * The failure this is about does not show up at any size a suite would
 * otherwise build. An import that could only read the clock between objects
 * would, on a file whose history is longer than one invocation, begin that file
 * again on every invocation and reach the end of it never — each run doing the
 * same prefix of the work and being killed at the same place. The same is true
 * of the audit log, which used to be walked from the top every time.
 *
 * So: a file replaced enough times that its bytes, its artifacts and its
 * revisions are many, an audit log longer than one run, and a deadline that has
 * already passed — which makes every invocation do the least it can do and
 * still have to make progress. The claim is that it finishes at all, and that
 * what it finishes with is what one unhurried run produces.
 */
const available = await localAvailable()
const ID = 'budget'

let source: Deployment
let archive: Map<string, Buffer>
const opened: Deployment[] = []

const UPLOADS = 6
const AUDIT_EVENTS = 40

const freshDestination = async (name: string): Promise<Deployment> => {
  const d = await startDeployment(name, 'member-destination')
  opened.push(d)
  await placeArchive(archive, d, ID)
  return d
}

beforeAll(async () => {
  if (!available) return
  source = await startDeployment('bsrc', 'member-source', { backfillSettled: true })

  const docs = await directory(source, 'docs')
  let file = await fileNode(source, 'much-revised.txt', docs.objectId)
  for (let round = 0; round < UPLOADS; round += 1) {
    file = await upload(source, file, `version ${round}`)
  }

  // A long audit log, written as the purge worker writes one. Forty purges
  // carried out for real would take minutes and prove nothing this does not:
  // what is under test is whether the import can walk a log it cannot finish in
  // one invocation.
  for (let i = 0; i < AUDIT_EVENTS; i += 1) {
    const occurredAt = new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString()
    await source.db.send(
      new PutCommand({
        TableName: source.table('AuditEvent'),
        Item: {
          workspaceId: WORKSPACE_ID,
          eventSk: `${occurredAt}#event-${String(i).padStart(3, '0')}`,
          eventId: `event-${String(i).padStart(3, '0')}`,
          occurredAt,
          actorId: source.owner,
          action: 'purge',
          objectId: `long-gone-${i}`,
          jobId: `job-${i}`,
          __typename: 'AuditEvent',
        },
      }),
    )
  }

  await source.runBackfill()
  await describeWorkspaceRow(source, { label: 'mine', purpose: 'personal', projectScope: ['alayashiki'] })
  const exported = await exportToCompletion(source)
  archive = archiveOf(source, exported.exportId)
}, 300_000)

afterAll(async () => {
  if (!available) return
  for (const d of opened) await d.close()
  await source.close()
}, 120_000)

describe.skipIf(!available)('an import of more than one invocation can hold', () => {
  it('finishes a file and an audit log neither of which fits in one run', async () => {
    const unhurried = await freshDestination('bwhole')
    const once = await importToCompletion(unhurried, ID)
    expect(once.last).toMatchObject({ complete: true, released: true })
    expect(once.invocations).toBe(1)
    const baseline = await snapshot(unhurried)

    // Enough of each that stopping between objects could never be enough.
    expect(await scanAll(unhurried, 'Artifact')).toHaveLength(UPLOADS)
    expect(await scanAll(unhurried, 'AuditEvent')).toHaveLength(AUDIT_EVENTS)

    // And now with no time at all: every invocation does the least it can and
    // still has to leave the next one further along than it found things.
    const hurried = await freshDestination('bpiece')
    const many = await importToCompletion(hurried, ID, () => Date.now() - 1)
    expect(many.last).toMatchObject({ complete: true, released: true })
    // One invocation per unit rather than per object, which is the whole change.
    expect(many.invocations).toBeGreaterThan(UPLOADS + AUDIT_EVENTS)
    expect(await snapshot(hurried)).toEqual(baseline)
  }, 300_000)
})

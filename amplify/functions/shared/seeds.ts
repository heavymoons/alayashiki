/**
 * Putting the seed pages in place, once, and finishing the job if it stopped
 * halfway (#123 §4, #117 §5.1).
 *
 * A new workspace starts with five documents that say what it is and how it is
 * used. They are pages like any other — editable, renamable, deletable — and
 * the server's part ends once they exist. So the rule is narrow:
 *
 * - **Finished is a row, not a page.** The `Sequence` row `seeds` says seeding
 *   is done. Until it is there, every call looks up all five titles in one
 *   `BatchGet` of `PageName` and creates only the ones that are missing.
 * - **Nothing is ever overwritten.** A page is made only by `createPage`, whose
 *   transaction takes the title's `PageName` row on condition that nobody has
 *   it; a title somebody wrote first is `nameTaken`, and that is counted as
 *   present, not as a failure.
 * - **Once finished, nothing comes back.** When all five are present, however
 *   they got there, the row is written on condition that it is not already
 *   there, and after that this reads one row and stops. A seed page somebody
 *   deleted or renamed after that stays deleted or renamed — that was their
 *   decision about their workspace. One deleted before seeding finished is
 *   made again, because seeding was still in progress.
 *
 * - **Not while an import runs.** The row is written only after the import
 *   gate says no import holds the workspace, as an issue number is drawn.
 *
 * And none of it may fail the call it rides on. A failure is logged, the row
 * is left unwritten, and the next call carries on from what is there.
 */
import { BatchGetCommand, GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb'
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'

import { SEED_SEQUENCE, WORKSPACE_ID } from '../../shared/constants'
import { documentName, normalizeName } from '../../shared/keys'
import { SEED_PAGES } from '../../shared/seeds'
import type { SeedPage } from '../../shared/seeds'
import { batchGetAll } from './batches'
import { PageRefusal, createPage, importGate } from './pages'

const table = (variable: string): string => {
  const name = process.env[variable]
  if (!name) throw new Error(`${variable} is not set`)
  return name
}

/**
 * How a call to seed ended.
 *
 * `complete` — the row is there, written by this call or an earlier one.
 * `created` — the titles this call made. `present` — the ones it found already
 * there, including any somebody wrote first. `failed` — the ones it could not
 * make, each with why, which leave the row unwritten until a later call makes
 * them.
 */
export type SeedOutcome = {
  complete: boolean
  created: string[]
  present: string[]
  /** `title` is absent when what failed was not one page — the lookup, or the row that says finished. */
  failed: { title?: string; reason: string }[]
}

const errorText = (error: unknown): string =>
  error instanceof Error ? `${error.name}: ${error.message}` : String(error)

/** Whether seeding has finished. Read strongly, so a row just written by another session is seen. */
const seeded = async (client: DynamoDBDocumentClient): Promise<boolean> => {
  const { Item } = await client.send(
    new GetCommand({
      TableName: table('SEQUENCE_TABLE'),
      Key: { workspaceId: WORKSPACE_ID, name: SEED_SEQUENCE },
      ConsistentRead: true,
    }),
  )
  return Item !== undefined
}

/** Which of the titles already answer to a page, in one strongly consistent `BatchGet`. */
const presentTitles = async (
  client: DynamoDBDocumentClient,
  pages: readonly SeedPage[],
): Promise<Set<string>> => {
  const names = pages.map((page) => documentName(normalizeName(page.title)))
  const found = await batchGetAll(
    names.map((name) => ({ workspaceId: WORKSPACE_ID, name })),
    async (keys) => {
      const response = await client.send(
        new BatchGetCommand({
          RequestItems: { [table('PAGE_NAME_TABLE')]: { Keys: keys, ConsistentRead: true } },
        }),
      )
      return {
        found: response.Responses?.[table('PAGE_NAME_TABLE')] ?? [],
        unprocessed: (response.UnprocessedKeys?.[table('PAGE_NAME_TABLE')]?.Keys ?? []) as Record<
          string,
          unknown
        >[],
      }
    },
    'seed page names',
  )
  return new Set(found.map((row) => String(row.name)))
}

/**
 * Puts the seed pages in place if seeding has not finished, and never throws.
 *
 * `who` is whoever's call this rides on, and the pages it creates are written
 * in their name: they are the member whose session found the workspace
 * unseeded. `pages` is the five by default and is a parameter so a test can
 * give it a different set.
 */
export const ensureSeedPages = async (
  client: DynamoDBDocumentClient,
  args: { actorId: string; agent?: string | null; pages?: readonly SeedPage[]; now?: string },
): Promise<SeedOutcome> => {
  const pages = args.pages ?? SEED_PAGES
  const outcome: SeedOutcome = { complete: false, created: [], present: [], failed: [] }
  const gate = importGate(client)
  try {
    if (await seeded(client)) return { ...outcome, complete: true }

    const present = await presentTitles(client, pages)
    for (const page of pages) {
      if (present.has(documentName(normalizeName(page.title)))) {
        outcome.present.push(page.title)
        continue
      }
      try {
        await createPage(client, {
          type: 'document',
          title: page.title,
          content: page.content,
          actorId: args.actorId,
          ...(args.agent ? { agent: args.agent } : {}),
          ...(args.now ? { now: args.now } : {}),
        })
        outcome.created.push(page.title)
      } catch (error) {
        // Somebody's page has the title — written by a person before seeding
        // reached it, or by a second session seeding at the same moment. It
        // is present, and it is theirs: nothing here writes over it.
        if (error instanceof PageRefusal && error.code === 'nameTaken') {
          outcome.present.push(page.title)
          continue
        }
        outcome.failed.push({ title: page.title, reason: errorText(error) })
      }
    }

    if (outcome.failed.length === 0) {
      /*
       * The import gate before the row, as before an issue number (#124 §3.1).
       *
       * An import restores `Sequence` from the archive, `seeds` included, and
       * the five titles may already be among the pages it has written. A row
       * put here while it runs would either collide with the one it is about to
       * restore or, if the archive has none, be a row the archive does not
       * carry — and that row is what decides whether the seed pages ever come
       * back. Refused, it is a failure like any other: logged, the row left
       * unwritten, and the next call carries on.
       */
      await gate()
      try {
        await client.send(
          new PutCommand({
            TableName: table('SEQUENCE_TABLE'),
            Item: {
              workspaceId: WORKSPACE_ID,
              name: SEED_SEQUENCE,
              completedAt: args.now ?? new Date().toISOString(),
              __typename: 'Sequence',
            },
            ConditionExpression: 'attribute_not_exists(#name)',
            ExpressionAttributeNames: { '#name': 'name' },
          }),
        )
      } catch (error) {
        // Another session finished first. Finished is finished.
        if (!(error instanceof Error && error.name === 'ConditionalCheckFailedException')) throw error
      }
      outcome.complete = true
    }
  } catch (error) {
    outcome.failed.push({ reason: errorText(error) })
  }

  if (outcome.failed.length > 0) {
    console.error(
      JSON.stringify({
        event: 'seeds.incomplete',
        created: outcome.created,
        present: outcome.present,
        failed: outcome.failed,
      }),
    )
  } else if (outcome.created.length > 0) {
    console.log(JSON.stringify({ event: 'seeds.created', created: outcome.created, complete: outcome.complete }))
  }
  return outcome
}

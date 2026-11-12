/**
 * Putting the seed pages in place, once, and finishing the job if it stopped
 * halfway (#123 §4, #117 §5.1).
 *
 * A new workspace starts with six documents that say what it is and how it is
 * used. They are pages like any other — editable, renamable, deletable — and
 * the server's part ends once they exist. So the rule is narrow:
 *
 * - **Finished is a row, not a page.** The `Sequence` row `seeds` says seeding
 *   is done. Until it is there, every call looks up all six titles in one
 *   `BatchGet` of `PageName` and creates only the ones that are missing.
 * - **Nothing is ever overwritten.** A page is made only by `createPage`, whose
 *   transaction takes the title's `PageName` row on condition that nobody has
 *   it; a title somebody wrote first is `nameTaken`, and that is counted as
 *   present, not as a failure.
 * - **Once finished, nothing comes back.** When all six are present, however
 *   they got there, the row is written on condition that it is not already
 *   there, and after that this reads one row and stops. A seed page somebody
 *   deleted or renamed after that stays deleted or renamed — that was their
 *   decision about their workspace. One deleted before seeding finished is
 *   made again, because seeding was still in progress.
 *
 * - **Not while an import runs.** The row is written only after the import
 *   gate says no import holds the workspace, as an issue number is drawn.
 * - **One language, decided once** (#174). Before any page is made, the
 *   language is written onto the `Workspace` row as `seedLocale`, if it is not
 *   there already: the language the seeding member saved, or English when they
 *   saved none. Every later call — a retry, or another member's connection in
 *   another language — reads it back, so a seeding that stopped halfway
 *   carries on in the set it began with and never mixes two. A workspace that
 *   had finished seeding before this existed is never asked: it reads the
 *   `seeds` row and stops, as before.
 *
 * And none of it may fail the call it rides on. A failure is logged, the row
 * is left unwritten, and the next call carries on from what is there.
 */
import { BatchGetCommand, GetCommand, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb'
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'

import { SEED_SEQUENCE, WORKSPACE_ID } from '../../shared/constants'
import { documentName, normalizeName } from '../../shared/keys'
import { SUPPORTED_LOCALES } from '../../shared/decisions'
import type { Locale } from '../../shared/decisions'
import { DEFAULT_SEED_LOCALE, SEED_SETS } from '../../shared/seeds'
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
  /** The language of the set this call worked from; absent when it found seeding finished, or chose none. */
  locale?: Locale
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

const isLocale = (value: unknown): value is Locale =>
  typeof value === 'string' && (SUPPORTED_LOCALES as readonly string[]).includes(value)

/** The language the member saved for themselves, if any. */
const savedLocale = async (client: DynamoDBDocumentClient, memberId: string): Promise<Locale | undefined> => {
  const { Item } = await client.send(
    new GetCommand({
      TableName: table('MEMBER_TABLE'),
      Key: { workspaceId: WORKSPACE_ID, memberId },
      ProjectionExpression: '#locale',
      ExpressionAttributeNames: { '#locale': 'locale' },
    }),
  )
  return isLocale(Item?.locale) ? Item.locale : undefined
}

/**
 * The language this workspace's seeds are in, fixed on the first call that
 * gets here and read back on every one after it.
 *
 * `if_not_exists` is what makes it once: two sessions arriving together both
 * get back whichever landed first. The row must already exist — bootstrap
 * writes it — so a missing one is not made here; seeding then goes on in the
 * language this call would have chosen, unrecorded, and says so in the log.
 */
const fixSeedLocale = async (client: DynamoDBDocumentClient, actorId: string): Promise<Locale> => {
  const chosen = (await savedLocale(client, actorId)) ?? DEFAULT_SEED_LOCALE
  try {
    const { Attributes } = await client.send(
      new UpdateCommand({
        TableName: table('WORKSPACE_TABLE'),
        Key: { workspaceId: WORKSPACE_ID },
        UpdateExpression: 'SET seedLocale = if_not_exists(seedLocale, :chosen)',
        ConditionExpression: 'attribute_exists(workspaceId)',
        ExpressionAttributeValues: { ':chosen': chosen },
        ReturnValues: 'ALL_NEW',
      }),
    )
    const fixed = Attributes?.seedLocale
    if (isLocale(fixed)) return fixed
    // Somebody wrote a value no set exists for. Seed in the chosen language
    // rather than none, and leave their value for a person to look at.
    console.error(JSON.stringify({ event: 'seeds.locale_unknown', stored: fixed, used: chosen }))
    return chosen
  } catch (error) {
    if (!(error instanceof Error && error.name === 'ConditionalCheckFailedException')) throw error
    console.error(JSON.stringify({ event: 'seeds.locale_unrecorded', reason: 'no Workspace row', used: chosen }))
    return chosen
  }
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
 * unseeded. The set is the one for the workspace's seed language
 * (`fixSeedLocale`); `pages` is a parameter so a test can give it a different
 * set, and then no language is chosen or recorded.
 */
export const ensureSeedPages = async (
  client: DynamoDBDocumentClient,
  args: { actorId: string; agent?: string | null; pages?: readonly SeedPage[]; now?: string },
): Promise<SeedOutcome> => {
  const outcome: SeedOutcome = { complete: false, created: [], present: [], failed: [] }
  const gate = importGate(client)
  try {
    if (await seeded(client)) return { ...outcome, complete: true }

    let pages = args.pages
    if (!pages) {
      outcome.locale = await fixSeedLocale(client, args.actorId)
      pages = SEED_SETS[outcome.locale]
    }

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
       * the six titles may already be among the pages it has written. A row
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
        locale: outcome.locale,
        created: outcome.created,
        present: outcome.present,
        failed: outcome.failed,
      }),
    )
  } else if (outcome.created.length > 0) {
    console.log(JSON.stringify({
        event: 'seeds.created',
        locale: outcome.locale,
        created: outcome.created,
        complete: outcome.complete,
      }),)
  }
  return outcome
}

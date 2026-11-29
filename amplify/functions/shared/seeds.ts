/**
 * Putting the seed pages in place, once, and finishing the job if it stopped
 * halfway (#123 §4, #117 §5.1).
 *
 * A new workspace starts with documents that say what it is and how it is
 * used. They are pages like any other — editable, renamable, deletable — and
 * the server's part ends once they exist. So the rule is narrow:
 *
 * - **Finished is a row, not a page.** The `Sequence` row `seeds` says seeding
 *   is done. Until it is there, every call looks up the seed titles in one
 *   `BatchGet` of `PageName` and creates only the ones that are missing.
 * - **Nothing is ever overwritten.** A page is made only by `createPage`, whose
 *   transaction takes the title's `PageName` row on condition that nobody has
 *   it; a title somebody wrote first is `nameTaken`, and that is counted as
 *   present, not as a failure.
 * - **Once finished, nothing comes back.** When all seeds are present, however
 *   they got there, the row is written on condition that it is not already
 *   there, and after that this reads one row and stops. A seed page somebody
 *   deleted or renamed after that stays deleted or renamed — that was their
 *   decision about their workspace. One deleted before seeding finished is
 *   made again, because seeding was still in progress.
 *
 * - **Not while an import runs.** The row is written only after the import
 *   gate says no import holds the workspace, as an issue number is drawn.
 * - **One language, decided once** (#174). Before any page is made, the
 *   language is written onto the `Workspace` row as `seedLocale`, and every
 *   later call — a retry, or another member's connection in another language —
 *   seeds from that set. What decides it, in order:
 *   1. what the pages already there say (`evidenceOf`): a title only one set
 *      has, or a `Home` that links one. A seeding that stopped halfway before
 *      the language was kept — every one before #174, in Japanese — or that
 *      lost it with an archive that did not carry it, is finished in the set it
 *      began in, so `Home`'s links lead somewhere;
 *   2. otherwise the language the seeding member saved, read strongly, so a
 *      choice saved a moment before the first connection is the one seen;
 *   3. otherwise English.
 *   A stored value is checked against the same evidence. When the evidence
 *   names both sets, the stored value is one no set has, or there is no
 *   `Workspace` row to keep it on, nothing is guessed: no page is made, the
 *   reason is logged and returned, and seeding waits for a person.
 *   A workspace that had finished seeding is never asked: it reads the `seeds`
 *   row and stops, as before.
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

/** Why no language could be settled on; seeding stops there and says this. */
class LocaleRefusal extends Error {}

/** The language the member saved for themselves, if any, read strongly (#174 review). */
const savedLocale = async (client: DynamoDBDocumentClient, memberId: string): Promise<Locale | undefined> => {
  const { Item } = await client.send(
    new GetCommand({
      TableName: table('MEMBER_TABLE'),
      Key: { workspaceId: WORKSPACE_ID, memberId },
      ProjectionExpression: '#locale',
      ExpressionAttributeNames: { '#locale': 'locale' },
      ConsistentRead: true,
    }),
  )
  return isLocale(Item?.locale) ? Item.locale : undefined
}

/** The page each of the given titles answers to, in strongly consistent `BatchGet`s: name → pageId. */
const pagesNamed = async (client: DynamoDBDocumentClient, titles: readonly string[]): Promise<Map<string, string>> => {
  const names = [...new Set(titles.map((title) => documentName(normalizeName(title))))]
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
  return new Map(found.map((row) => [String(row.name), String(row.pageId)]))
}

/**
 * Only the original convention pages identify the language of an interrupted
 * seeding. Generic member-written titles like "Projects" and "メモ" must not
 * be treated as language evidence: either can exist in any workspace.
 */
const LANGUAGE_EVIDENCE_SETS: Record<Locale, readonly SeedPage[]> = {
  en: SEED_SETS.en.slice(0, 6),
  ja: SEED_SETS.ja.slice(0, 6),
}

/** For each language, its titles no other set has, normalised: the ones a page can be evidence by. */
const OWN_TITLES: ReadonlyArray<readonly [Locale, ReadonlySet<string>]> = SUPPORTED_LOCALES.map((locale) => {
  const elsewhere = new Set(
    SUPPORTED_LOCALES.filter((other) => other !== locale).flatMap((other) =>
      LANGUAGE_EVIDENCE_SETS[other].map((page) => normalizeName(page.title)),
    ),
  )
  return [
    locale,
    new Set(LANGUAGE_EVIDENCE_SETS[locale].map((page) => normalizeName(page.title)).filter((title) => !elsewhere.has(title))),
  ] as const
})

/**
 * Which languages the pages already here are evidence of.
 *
 * A page under a title only one set has is that set's — made by a seeding
 * that stopped, or by somebody who wrote it first, and either way the set
 * that leaves no second page beside it. And `Home`, whose title every set
 * shares, counts by what it links: a `Home` that links `規約` was seeded, or
 * written, to lead to the Japanese pages, and finishing in English would leave
 * those links pointing at nothing. A `Home` that links neither set says
 * nothing, and neither does `Template:issue`.
 */
const evidenceOf = async (client: DynamoDBDocumentClient): Promise<Set<Locale>> => {
  const all = SUPPORTED_LOCALES.flatMap((locale) => LANGUAGE_EVIDENCE_SETS[locale].map((page) => page.title))
  const present = await pagesNamed(client, all)
  const found = new Set<Locale>()
  for (const [locale, own] of OWN_TITLES) {
    for (const title of own) if (present.has(documentName(title))) found.add(locale)
  }
  const home = present.get(documentName(normalizeName('Home')))
  if (home) {
    const { Item } = await client.send(
      new GetCommand({
        TableName: table('PAGE_TABLE'),
        Key: { workspaceId: WORKSPACE_ID, pageId: home },
        ProjectionExpression: 'keywords',
        ConsistentRead: true,
      }),
    )
    const linked = new Set(Array.isArray(Item?.keywords) ? (Item.keywords as unknown[]).map(String) : [])
    for (const [locale, own] of OWN_TITLES) {
      for (const title of own) if (linked.has(title)) found.add(locale)
    }
  }
  return found
}

const named = (locales: Iterable<Locale>): string => [...locales].sort().join(' and ')

/**
 * The language this workspace's seeds are in, kept on the `Workspace` row
 * before the first page is made and read back on every call after it.
 *
 * `if_not_exists` is what makes it once: two sessions arriving together both
 * get back whichever landed first, and that value is checked like a stored
 * one. Throws `LocaleRefusal` rather than guess — see the header.
 */
const settleSeedLocale = async (client: DynamoDBDocumentClient, actorId: string): Promise<Locale> => {
  const { Item: workspace } = await client.send(
    new GetCommand({ TableName: table('WORKSPACE_TABLE'), Key: { workspaceId: WORKSPACE_ID }, ConsistentRead: true }),
  )
  if (!workspace) throw new LocaleRefusal('there is no Workspace row to keep the seed language on')

  const evidence = await evidenceOf(client)
  const check = (stored: unknown): Locale => {
    if (!isLocale(stored)) {
      throw new LocaleRefusal(`seedLocale is ${JSON.stringify(stored)}, which no seed set is written in`)
    }
    const others = [...evidence].filter((locale) => locale !== stored)
    if (others.length > 0) {
      throw new LocaleRefusal(`seedLocale is ${stored}, but the pages already here are ${named(others)} seed pages`)
    }
    return stored
  }
  if (workspace.seedLocale !== undefined) return check(workspace.seedLocale)
  if (evidence.size > 1) {
    throw new LocaleRefusal(`the pages already here are ${named(evidence)} seed pages, so no one set can finish them`)
  }

  const chosen = [...evidence][0] ?? (await savedLocale(client, actorId)) ?? DEFAULT_SEED_LOCALE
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
    return check(Attributes?.seedLocale)
  } catch (error) {
    if (error instanceof Error && error.name === 'ConditionalCheckFailedException') {
      throw new LocaleRefusal('there is no Workspace row to keep the seed language on')
    }
    throw error
  }
}

/** Which of the titles already answer to a page, in one strongly consistent `BatchGet`. */
const presentTitles = async (client: DynamoDBDocumentClient, pages: readonly SeedPage[]): Promise<Set<string>> =>
  new Set((await pagesNamed(client, pages.map((page) => page.title))).keys())

/**
 * Puts the seed pages in place if seeding has not finished, and never throws.
 *
 * `who` is whoever's call this rides on, and the pages it creates are written
 * in their name: they are the member whose session found the workspace
 * unseeded. The set is the one for the workspace's seed language
 * (`settleSeedLocale`); `pages` is a parameter so a test can give it a different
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
      try {
        outcome.locale = await settleSeedLocale(client, args.actorId)
      } catch (error) {
        if (!(error instanceof LocaleRefusal)) throw error
        // Nothing made, nothing kept: a person decides, by finishing the pages
        // by hand or by putting the right seedLocale on the Workspace row.
        console.error(JSON.stringify({ event: 'seeds.locale_refused', reason: error.message }))
        outcome.failed.push({ reason: `no seed language: ${error.message}` })
        return outcome
      }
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
    console.log(
      JSON.stringify({
        event: 'seeds.created',
        locale: outcome.locale,
        created: outcome.created,
        complete: outcome.complete,
      }),
    )
  }
  return outcome
}

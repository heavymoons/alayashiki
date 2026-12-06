/**
 * `starter_pages` (#270): the sample pages a new workspace starts with, as this
 * version bundles them, read from `SEED_SETS` inside the function.
 *
 * Seeding writes these once into a workspace that has none of them and never
 * again, so a workspace seeded on an earlier version keeps what it was given
 * and what its members made of it. People see the current sample at
 * `/starter`; this is the same for an agent asked to compare or adopt part of
 * it. It calls no field of the data API — the text is part of the function —
 * so the operations the function may call and its grants are unchanged, and it
 * writes nothing.
 *
 * Asked without a title it lists titles and one line on each, never bodies:
 * the sample is about 40 KB across both languages, and an agent that only
 * wanted to know what is there should not be handed all of it. A body comes
 * one page at a time, by title.
 *
 * Every answer carries the note that these are an example and not this
 * workspace's rules, because an answer is read without the description beside
 * it, and a sample mistaken for policy is how a workspace's own Home gets
 * written over.
 */
import { SUPPORTED_LOCALES, type Locale } from '../../shared/decisions'
import { normalizeName } from '../../shared/keys'
import { DEFAULT_SEED_LOCALE, SEED_SETS } from '../../shared/seeds'
import { utf8ByteLength } from '../../shared/content'

/**
 * What each page of a set is, by its place in the set: every set has the same
 * roles in the same order (`shared/seeds/index.ts`), so one line each
 * serves both languages.
 */
export const STARTER_ROLES: readonly string[] = [
  'The table of contents, handed to every connection: what this is, ways to use it, and links to the rest.',
  'One way to write here: keywords, names, statuses, issues and comments.',
  'What the server enforces whatever the pages say: revision history, concurrent writes, what is indexed.',
  'An example format for an issue.',
  'An example format for a subject document.',
  'One way to grow Home and index pages, keep work notes, and review the structure.',
  'An optional starting point for organizing project pages.',
  'An optional starting point for records that belong to no project.',
  'A sample project with a goal, status, and next step, naming a research-notes page under it.',
  'A sample note: an everyday record that belongs to no project.',
]

export const STARTER_NOTE =
  'These are the sample pages a new workspace starts with, as this version of alayashiki bundles them: an ' +
  'adaptable example, not this workspace\'s rules. This workspace\'s own Home and pages take precedence. Use ' +
  'them only when members want to compare or adopt something: propose, and edit only what they agree to, ' +
  'with write_page against the revision you read. Nothing here changes any page.'

const isLocale = (value: unknown): value is Locale =>
  typeof value === 'string' && (SUPPORTED_LOCALES as readonly string[]).includes(value)

const listing = (lang: Locale) => ({
  lang,
  pages: SEED_SETS[lang].map((page, index) => ({
    title: page.title,
    about: STARTER_ROLES[index] ?? '',
    bytes: utf8ByteLength(page.content),
  })),
})

/** The answer to one call; a refusal is thrown with its code first, as every tool's is. */
export const starterPages = (args: Record<string, unknown>) => {
  const { lang, title } = args
  if (lang !== undefined && !isLocale(lang)) {
    throw new Error(`invalid: lang must be one of ${SUPPORTED_LOCALES.join(', ')}`)
  }
  if (title !== undefined && (typeof title !== 'string' || title.trim() === '')) {
    throw new Error('invalid: title must be a non-empty string')
  }

  if (title === undefined) {
    return { note: STARTER_NOTE, sets: (lang ? [lang] : SUPPORTED_LOCALES).map(listing) }
  }

  // English first when no language is named, as the screens and seeding default to it;
  // a title only the other set has is found there.
  const order: readonly Locale[] = lang
    ? [lang]
    : [DEFAULT_SEED_LOCALE, ...SUPPORTED_LOCALES.filter((locale) => locale !== DEFAULT_SEED_LOCALE)]
  const wanted = normalizeName(title)
  for (const locale of order) {
    const page = SEED_SETS[locale].find((candidate) => normalizeName(candidate.title) === wanted)
    if (page) {
      return {
        note: STARTER_NOTE,
        lang: locale,
        title: page.title,
        bytes: utf8ByteLength(page.content),
        content: page.content,
      }
    }
  }
  throw new Error(
    `notFound: no starter page is titled ${JSON.stringify(title)}${lang ? ` in ${lang}` : ''}; ` +
      'call starter_pages without a title for the list',
  )
}

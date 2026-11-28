/**
 * What the starter-pages screen shows (#270): the pages a new workspace starts
 * with, as this version of alayashiki bundles them, in the language asked for.
 *
 * Seeding writes these pages once, into a workspace that has none of them, and
 * never again (`functions/shared/seeds.ts`), so a deployment started on an
 * earlier version keeps the pages it was given — and the ones its members have
 * since rewritten. That is deliberate: a Home or a guide is the workspace's
 * own. The screen is how somebody there sees what newer workspaces start with,
 * to copy what fits into their own pages by hand. It reads the bundled text
 * and nothing else, and writes nothing.
 *
 * Which set is shown is the `lang` in the address when it names one, so a link
 * can point at either; otherwise the viewer's own language. The language the
 * workspace was seeded in is kept on the `Workspace` row, which no query hands
 * the screens, and asking for it would be a server change for a default.
 * No React, so the rule can be tested without one.
 */
import { SUPPORTED_LOCALES, type Locale } from '@/../amplify/shared/decisions'
import { SEED_SETS, type SeedPage } from '@/../amplify/shared/seeds'

/** The set named in the address, or the viewer's language when it names none it knows. */
export const starterLocale = (asked: string | null, viewer: Locale): Locale =>
  asked !== null && (SUPPORTED_LOCALES as readonly string[]).includes(asked) ? (asked as Locale) : viewer

/** The pages of one set, in the order a workspace is given them, `Home` first. */
export const starterPages = (locale: Locale): readonly SeedPage[] => SEED_SETS[locale]

/** The screen's address for one set. */
export const starterHref = (locale: Locale): string => `/starter?lang=${locale}`

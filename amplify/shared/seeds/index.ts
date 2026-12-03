/**
 * The pages a new workspace starts with (#117 §5.1), in each language the
 * seeds are written in (#174).
 *
 * Few, and each says why its rules are what they are: an agent that changes a
 * convention has to be able to see what it is giving up. All are
 * documents. `Home` is the one delivered on every connection, under a byte
 * budget, so it is kept short and points at the rest.
 *
 * A workspace gets one set, whole: the language is decided once, when seeding
 * starts, and kept on the `Workspace` row (`functions/shared/seeds.ts`), so a
 * seeding that stopped halfway carries on in the language it began in. Every
 * set has the same pages in the same order, and its links point only at
 * its own titles. `Home` and `Template:issue` have the same title in every
 * set, because the server and the screens read them by title; the document
 * template is `Template:主題` or `Template:subject`, and the new-page screen
 * reads either.
 *
 * Kept as TypeScript strings rather than Markdown files because the function
 * bundler takes what is imported, and a file read at runtime would be a file
 * the bundle does not contain.
 */
import type { Locale } from '../decisions'
import { HOME as HOME_EN } from './en/home'
import { RULES as RULES_EN } from './en/rules'
import { SERVER as SERVER_EN } from './en/server'
import { TEMPLATE_ISSUE as TEMPLATE_ISSUE_EN } from './en/template-issue'
import { TEMPLATE_SUBJECT as TEMPLATE_SUBJECT_EN } from './en/template-subject'
import { TOC_GUIDE as TOC_GUIDE_EN } from './en/toc-guide'
import { PROJECTS as PROJECTS_EN, SAMPLE_PROJECT as SAMPLE_PROJECT_EN, SAMPLE_PROJECT_TITLE as SAMPLE_PROJECT_TITLE_EN } from './en/projects'
import { NOTES as NOTES_EN, SAMPLE_NOTE as SAMPLE_NOTE_EN, SAMPLE_NOTE_TITLE as SAMPLE_NOTE_TITLE_EN } from './en/notes'
import { HOME } from './home'
import { RULES } from './rules'
import { SERVER } from './server'
import { TEMPLATE_ISSUE } from './template-issue'
import { TEMPLATE_SUBJECT } from './template-subject'
import { TOC_GUIDE } from './toc-guide'
import { PROJECTS, SAMPLE_PROJECT, SAMPLE_PROJECT_TITLE } from './projects'
import { NOTES, SAMPLE_NOTE, SAMPLE_NOTE_TITLE } from './notes'

export type SeedPage = { title: string; content: string }

/** Each set in the order its pages are created, `Home` first. */
export const SEED_SETS: Readonly<Record<Locale, readonly SeedPage[]>> = {
  en: [
    { title: 'Home', content: HOME_EN },
    { title: 'Rules', content: RULES_EN },
    { title: 'What the server decides', content: SERVER_EN },
    { title: 'Template:issue', content: TEMPLATE_ISSUE_EN },
    { title: 'Template:subject', content: TEMPLATE_SUBJECT_EN },
    { title: 'Growing the contents', content: TOC_GUIDE_EN },
    { title: 'Projects', content: PROJECTS_EN },
    { title: 'Notes', content: NOTES_EN },
    { title: SAMPLE_PROJECT_TITLE_EN, content: SAMPLE_PROJECT_EN },
    { title: SAMPLE_NOTE_TITLE_EN, content: SAMPLE_NOTE_EN },
  ],
  ja: [
    { title: 'Home', content: HOME },
    { title: '規約', content: RULES },
    { title: 'サーバが決めていること', content: SERVER },
    { title: 'Template:issue', content: TEMPLATE_ISSUE },
    { title: 'Template:主題', content: TEMPLATE_SUBJECT },
    { title: '目次の育て方', content: TOC_GUIDE },
    { title: 'プロジェクト', content: PROJECTS },
    { title: 'メモ', content: NOTES },
    { title: SAMPLE_PROJECT_TITLE, content: SAMPLE_PROJECT },
    { title: SAMPLE_NOTE_TITLE, content: SAMPLE_NOTE },
  ],
}

/**
 * The language a workspace's seeds are in when nobody chose one: the seeding
 * member has no language saved. English, as the screens default to.
 */
export const DEFAULT_SEED_LOCALE: Locale = 'en'

/** The set a workspace gets when nobody chose a language. */
export const SEED_PAGES: readonly SeedPage[] = SEED_SETS[DEFAULT_SEED_LOCALE]

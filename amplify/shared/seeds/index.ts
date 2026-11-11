/**
 * The pages a new workspace starts with (#117 §5.1).
 *
 * Few, and each says why its rules are what they are: an agent that changes a
 * convention has to be able to see what it is giving up. All six are
 * documents. `Home` is the one delivered on every connection, under a byte
 * budget, so it is kept short and points at the rest.
 *
 * Kept as TypeScript strings rather than Markdown files because the function
 * bundler takes what is imported, and a file read at runtime would be a file
 * the bundle does not contain.
 */
import { HOME } from './home'
import { RULES } from './rules'
import { SERVER } from './server'
import { TEMPLATE_ISSUE } from './template-issue'
import { TEMPLATE_SUBJECT } from './template-subject'
import { TOC_GUIDE } from './toc-guide'

export type SeedPage = { title: string; content: string }

/** In the order they are created, `Home` first. */
export const SEED_PAGES: readonly SeedPage[] = [
  { title: 'Home', content: HOME },
  { title: '規約', content: RULES },
  { title: 'サーバが決めていること', content: SERVER },
  { title: 'Template:issue', content: TEMPLATE_ISSUE },
  { title: 'Template:主題', content: TEMPLATE_SUBJECT },
  { title: '目次の育て方', content: TOC_GUIDE },
]

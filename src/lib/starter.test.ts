import { describe, expect, it } from 'vitest'

import { SEED_SETS } from '../../amplify/shared/seeds'
import { starterHref, starterLocale, starterPages } from './starter'

/**
 * The starter-pages screen (#270) shows the bundled seed sets and nothing
 * else: the set the address names, or the viewer's language.
 */
describe('starterLocale', () => {
  it('takes the language the address names', () => {
    expect(starterLocale('ja', 'en')).toBe('ja')
    expect(starterLocale('en', 'ja')).toBe('en')
  })

  it('falls back to the viewer’s language when the address names none, or one there is no set for', () => {
    expect(starterLocale(null, 'ja')).toBe('ja')
    expect(starterLocale('', 'en')).toBe('en')
    expect(starterLocale('fr', 'ja')).toBe('ja')
    expect(starterLocale('JA', 'en')).toBe('en')
  })
})

describe('starterPages', () => {
  it('is the seed set itself, in the order a workspace is given it, Home first', () => {
    for (const locale of ['en', 'ja'] as const) {
      expect(starterPages(locale)).toBe(SEED_SETS[locale])
      expect(starterPages(locale)[0]!.title).toBe('Home')
    }
  })

  it('carries the work-notes guidance in both languages', () => {
    expect(starterPages('en').map((page) => page.content).join('\n')).toContain('## Work notes')
    expect(starterPages('ja').map((page) => page.content).join('\n')).toContain('## 作業メモ')
  })
})

describe('starterHref', () => {
  it('names the set, so the address reads back as the same one', () => {
    for (const locale of ['en', 'ja'] as const) {
      const href = starterHref(locale)
      expect(href.startsWith('/starter?')).toBe(true)
      expect(starterLocale(new URLSearchParams(href.split('?')[1]).get('lang'), locale === 'en' ? 'ja' : 'en')).toBe(locale)
    }
  })
})

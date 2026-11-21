import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { beforeAll, describe, expect, it } from 'vitest'

/**
 * How the sweep names a keyword in its log lines (#231): by a short hash,
 * never by the name — a keyword is a page's title or a link in its body, and
 * a log is kept where no purge reaches.
 */
let keywordHash: typeof import('./handler').keywordHash

beforeAll(async () => {
  process.env.AWS_REGION ??= 'ap-northeast-1'
  ;({ keywordHash } = await import('./handler'))
})

describe("the sweep's name for a keyword", () => {
  it('is the first twelve hex digits of its SHA-256, the same every time', () => {
    const name = 'a secret title'
    expect(keywordHash(name)).toBe(createHash('sha256').update(name).digest('hex').slice(0, 12))
    expect(keywordHash(name)).toMatch(/^[0-9a-f]{12}$/)
    expect(keywordHash(name)).toBe(keywordHash(name))
    expect(keywordHash(name)).not.toBe(keywordHash('another'))
  })

  it('is what every log line of the recount carries, and no line carries the keyword itself', () => {
    const source = readFileSync(fileURLToPath(new URL('./handler.ts', import.meta.url)), 'utf8')
    for (const event of ['keyword_place_unkept', 'keyword_moved', 'keyword_observed', 'keyword_recounted']) {
      const at = source.indexOf(`'reconcile.${event}'`)
      expect(at, event).toBeGreaterThan(0)
      const line = source.slice(at, source.indexOf('}', at))
      expect(line, event).toContain('keywordHash')
      expect(line, event).not.toMatch(/[,{]\s*keyword[,\s}]/)
    }
    expect(source).toContain("rowFailed('keywords', { keywordHash: keywordHash(keyword) }, error)")
  })
})

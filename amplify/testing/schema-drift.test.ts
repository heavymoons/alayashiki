import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

import { DEFINITIONS } from './tables'

/**
 * A guard against the one real hazard of restating the tables.
 *
 * `tables.ts` is a copy of what the data schema declares, and a copy can fall
 * behind: move an index in the schema and forget this file, and the integration
 * tests keep passing against a shape production does not have. This reads the
 * schema's own text and insists the two agree on which indexes exist.
 *
 * It compares names, not key attributes — the schema's builder does not put
 * those in a form worth parsing — so it catches an index added or removed,
 * which is the drift that actually happens.
 */
const schemaSource = readFileSync(new URL('../data/resource.ts', import.meta.url), 'utf8')

/** Every `.name('byX')` inside a `secondaryIndexes` block, per model. */
const declaredIndexes = (): Map<string, Set<string>> => {
  const byModel = new Map<string, Set<string>>()
  // Models are `Name: a\n .model({` at two levels of indentation.
  const modelPattern = /^ {4}(\w+): a$/gm
  const starts: { model: string; at: number }[] = []
  let match: RegExpExecArray | null
  while ((match = modelPattern.exec(schemaSource)) !== null) {
    starts.push({ model: match[1]!, at: match.index })
  }

  for (let i = 0; i < starts.length; i += 1) {
    const start = starts[i]!
    const end = starts[i + 1]?.at ?? schemaSource.length
    const body = schemaSource.slice(start.at, end)
    if (!body.includes('.model(')) continue
    const names = new Set<string>()
    for (const found of body.matchAll(/\.name\('([^']+)'\)/g)) names.add(found[1]!)
    byModel.set(start.model, names)
  }
  return byModel
}

describe('the test tables match the schema', () => {
  const schema = declaredIndexes()
  const tested = new Map(DEFINITIONS.map((d) => [d.model, new Set((d.indexes ?? []).map((i) => i.name))]))

  it('covers every model the schema declares', () => {
    const missing = [...schema.keys()].filter((model) => !tested.has(model))
    expect(missing).toEqual([])
  })

  it('declares the same indexes as the schema, model by model', () => {
    for (const [model, names] of schema) {
      // A mismatch here means production has an index these tests do not, or
      // the reverse — either way the tests are checking a different database.
      expect({ model, indexes: [...(tested.get(model) ?? [])].sort() }).toEqual({
        model,
        indexes: [...names].sort(),
      })
    }
  })
})

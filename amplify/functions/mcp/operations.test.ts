import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { describe, expect, it, vi } from 'vitest'

vi.mock('./appsync', () => ({ callAppSync: vi.fn() }))

const { MCP_API_KEY_ATTRIBUTES, MCP_OPERATIONS } = await import('./operations')
const { MCP_DOCUMENTS, homeQuery, identityQuery, openIssuesQuery, seedPagesQuery, skillsQuery, surveyHintQuery } =
  await import('./tools')

/**
 * What the MCP function is allowed on the data API is a list, and the list is
 * only right while it names what the function sends (#140). A field sent and
 * not listed is refused by IAM — a tool that fails for every agent, found by
 * whoever used it first — so it fails here instead.
 */
const sourceOf = (module: string): string => readFileSync(fileURLToPath(new URL(module, import.meta.url)), 'utf8')

/** Every document the function sends: the tools' and the ones `initialize` sends on connecting. */
const documents = [
  ...new Set([
    ...Object.values(MCP_DOCUMENTS),
    homeQuery,
    identityQuery,
    openIssuesQuery,
    seedPagesQuery,
    skillsQuery,
    surveyHintQuery,
  ]),
]

/** An operation's type and its one top-level field. */
const operationOf = (document: string): { type: 'Query' | 'Mutation'; field: string } => {
  const match = /^(query|mutation)\s+\w+\s*(\([^)]*\))?\s*\{\s*(\w+)/.exec(document)
  if (!match) throw new Error(`not a query or a mutation: ${document.slice(0, 60)}`)
  return { type: match[1] === 'query' ? 'Query' : 'Mutation', field: match[3]! }
}

describe('the data API fields the MCP function may call', () => {
  it('are exactly the fields its documents call, each under its own type', () => {
    const sent: Record<'Query' | 'Mutation', Set<string>> = { Query: new Set(), Mutation: new Set() }
    for (const document of documents) {
      const { type, field } = operationOf(document)
      sent[type].add(field)
    }
    expect([...sent.Query].sort()).toEqual([...MCP_OPERATIONS.Query].sort())
    expect([...sent.Mutation].sort()).toEqual([...MCP_OPERATIONS.Mutation].sort())
  })

  it('takes every document the function holds into account, so none is sent unchecked', () => {
    // Each document is a literal in tools.ts; the handler only imports them.
    const literals = sourceOf('./tools.ts').match(/= `(query|mutation) [A-Z]/g) ?? []
    expect(literals.length).toBe(documents.length)
    expect(sourceOf('./handler.ts')).not.toMatch(/`(query|mutation) [A-Z]/)
  })

  it('selects one top-level field per document, so the field above is the only one it reaches', () => {
    for (const document of documents) {
      // Arguments out first: they name variables, not fields.
      const body = document.replace(/\([^)]*\)/g, '')
      let depth = 0
      const topLevel: string[] = []
      for (const token of body.slice(body.indexOf('{')).match(/[{}]|\w+/g) ?? []) {
        if (token === '{') depth += 1
        else if (token === '}') depth -= 1
        else if (depth === 1) topLevel.push(token)
      }
      expect(topLevel, document.slice(0, 40)).toHaveLength(1)
    }
  })
})

/**
 * What the handler does to its tables is narrowed in `backend.ts` the same way:
 * `GetItem` on `ApiKey` and `Member`, and an `UpdateItem` on `ApiKey` that may
 * name only `MCP_API_KEY_ATTRIBUTES`. An update naming anything else would be
 * refused by IAM, so it fails here first.
 */
describe('the table operations the MCP function may make', () => {
  const handler = sourceOf('./handler.ts')

  it('reads with GetItem and writes with UpdateItem, and nothing else', () => {
    const commands = new Set([...handler.matchAll(/new (\w+Command)\(/g)].map((match) => match[1]))
    expect([...commands].sort()).toEqual(['GetCommand', 'UpdateCommand'])
  })

  it('names in its updates only the attributes the grant allows', () => {
    const expressions = [...handler.matchAll(/(?:UpdateExpression|ConditionExpression): '([^']*)'/g)].map(
      (match) => match[1]!,
    )
    expect(expressions.length).toBeGreaterThan(0)
    const keywords = new Set(['SET', 'ADD', 'REMOVE', 'DELETE', 'AND', 'OR', 'NOT', 'attribute_not_exists', 'attribute_exists'])
    const named = new Set(
      expressions
        .flatMap((expression) => expression.replace(/:\w+/g, '').match(/[A-Za-z_]\w*/g) ?? [])
        .filter((word) => !keywords.has(word)),
    )
    // The key is named by `Key`, not by an expression, and is in the grant so that any update is allowed at all.
    expect([...named].sort()).toEqual(MCP_API_KEY_ATTRIBUTES.filter((name) => name !== 'tokenHash').sort())
    // Every update is on the ApiKey table.
    for (const match of handler.matchAll(/new UpdateCommand\(\{\s*TableName: table\('(\w+)'\)/g)) {
      expect(match[1]).toBe('API_KEY_TABLE')
    }
  })
})

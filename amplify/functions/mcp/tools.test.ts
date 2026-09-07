import { describe, expect, it, vi } from 'vitest'

import {
  CONTEXT_DEFAULT_INCLUDES_TASKS,
  CONTEXT_KINDS,
  MIXED_ANSWER_FILE_LIMIT,
} from '../../shared/constants'

/**
 * Mocked so that a routing question can be asked without a live endpoint.
 *
 * Which drive a call lands on is decided in the tool's handler, and the only
 * evidence of the decision is the query it hands to AppSync — so the assertion
 * has to be made there rather than on an answer.
 */
const { callAppSync } = vi.hoisted(() => ({ callAppSync: vi.fn() }))
vi.mock('./appsync', () => ({ callAppSync }))

const { TASK_ROW_QUERIES, toolByName } = await import('./tools')

/**
 * What a tool's description promises, against what the code does.
 *
 * A description is the only thing an agent has to go on — it never sees the
 * resolver — so one that is a release behind the behaviour is worse than a
 * vague one: it is read as a fact about what will come back. The place that is
 * about to happen is the default `find_context` answers with, which is being
 * held back for hooks installed before tasks were answerable and will change
 * when that ends.
 */
const findContext = toolByName.get('find_context')

const describedKinds = () => {
  const schema = findContext?.inputSchema as {
    properties?: { kinds?: { description?: string } }
  }
  return schema.properties?.kinds?.description ?? ''
}

describe('find_context describes the answer it actually gives', () => {
  it('is a tool with a kinds argument at all', () => {
    expect(findContext).toBeDefined()
    expect(describedKinds()).not.toBe('')
  })

  it('says which of the two defaults is in force', () => {
    // Tied to the constant rather than to the words, so flipping one without
    // the other fails here instead of misleading whoever reads the tool list.
    if (CONTEXT_DEFAULT_INCLUDES_TASKS) {
      expect(describedKinds()).toContain('Defaults to both')
    } else {
      expect(describedKinds()).toContain('notes alone')
      expect(describedKinds()).not.toContain('Defaults to both')
    }
  })

  it('tells an agent the form that works whichever default is in force', () => {
    // Naming both kinds is the one call that means the same thing before and
    // after the transition, so it is what the description leads with.
    expect(findContext?.description).toContain('kinds: ["note","task"]')
  })

  it('says that files come back only when they are asked for', () => {
    // The description is the only place an agent learns that naming nothing
    // leaves the files out; the resolver's default is invisible to it.
    expect(findContext?.description).toContain('answered only when kinds names them')
    expect(findContext?.description).toContain('kinds: ["file"]')
  })

  it('says how many files a mixed page carries, from the constant that decides it', () => {
    // Written from the number rather than beside it: an agent told five and
    // handed three would take the answer for the whole of what is there.
    expect(findContext?.description).toContain(`at most ${MIXED_ANSWER_FILE_LIMIT} of them`)
    expect(findContext?.description).toContain('drops the rest')
  })

  it('offers every kind the resolver can answer about', () => {
    const schema = findContext?.inputSchema as {
      properties?: { kinds?: { items?: { enum?: string[] } } }
    }
    // Generated from the constant, so a kind added there is offered here
    // without anybody remembering to widen a list written out by hand.
    expect(schema.properties?.kinds?.items?.enum).toEqual([...CONTEXT_KINDS])
  })

  it('asks for the fields only a file carries', async () => {
    callAppSync.mockClear()
    callAppSync.mockResolvedValue({ items: [] })
    await findContext!.handler({ anchors: ['repo:x'], kinds: ['file'] }, ctx, 0)

    // Asserted on the query, because a field missing from the selection comes
    // back absent rather than as an error: the agent would be told nothing
    // about the bytes and have no way to tell that from a file with none.
    const query = String(callAppSync.mock.calls[0]?.[0])
    for (const field of ['mimeType', 'sizeBytes', 'retention', 'bytesExpireAt']) {
      expect(query).toContain(field)
    }
  })

  it('holds anchors to what the merge can keep a head for', () => {
    const schema = findContext?.inputSchema as { properties?: { anchors?: { maxItems?: number } } }
    expect(schema.properties?.anchors?.maxItems).toBe(5)
  })
})

/**
 * The two drives behind one listing tool, and the argument only one of them has.
 *
 * `unheld` is answered by hydrating a tag-driven page and reading who each task
 * is addressed to. The status drive hydrates elsewhere and never looks, so a
 * call that passed it there would come back looking filtered and not be — with
 * somebody else's work in it, offered to a caller that asked for nothing held.
 */
const listTasks = toolByName.get('list_tasks')
const ctx = { actorId: 'member-1', agent: 'test' }

describe('list_tasks refuses what a drive cannot answer', () => {
  it('says so rather than silently listing tasks other people hold', async () => {
    await expect(listTasks!.handler({ status: 'next', unheld: true }, ctx, 0)).rejects.toThrow(
      /unheld needs tags/,
    )
  })

  it('still refuses a call that names neither a drive nor a status', async () => {
    await expect(listTasks!.handler({}, ctx, 0)).rejects.toThrow(/give tags, or mine/)
  })

  it('offers unheld in its schema, so the continuation orient names can be made', () => {
    const schema = listTasks?.inputSchema as { properties?: Record<string, unknown> }
    expect(schema.properties?.unheld).toBeDefined()
  })

  /**
   * `finished` belongs to the tag drive even when the caller named no tag.
   *
   * It is a tag the server builds — `finishedBy:` carries a member id the
   * caller is never told — so a call that gave only `finished` used to fall
   * through to the status drive and be refused for naming no status. The
   * refusal was about the wrong thing, and the tag was unreachable by the
   * agents it exists for.
   */
  it('takes finished as a drive of its own, not as a call that named nothing', async () => {
    callAppSync.mockClear()
    callAppSync.mockResolvedValue({ listTasksByTag: { items: [], cursor: null } })

    await listTasks!.handler({ finished: true }, ctx, 0)

    expect(callAppSync).toHaveBeenCalledTimes(1)
    const [query, variables] = callAppSync.mock.calls[0] as [string, Record<string, unknown>]
    expect(query).toContain('listTasksByTag')
    // Carried through rather than dropped on the way: the resolver is what
    // turns it into a tag, and it cannot do that from an argument it never got.
    expect(variables).toMatchObject({ finished: true, actorId: ctx.actorId })
  })

  it('says finished is one of the drives when a call names none of them', async () => {
    await expect(listTasks!.handler({}, ctx, 0)).rejects.toThrow(/finished: true/)
  })

  it('offers finished in its schema, and says what mine cannot answer', () => {
    const schema = listTasks?.inputSchema as {
      properties?: { finished?: { description?: string } }
    }
    expect(schema.properties?.finished).toBeDefined()
    expect(schema.properties?.finished?.description).toContain('Cannot be combined with mine')
  })
})

/**
 * What the reply to a phase ending tells an agent to do with it.
 *
 * The open tasks come back whether or not anybody asks; what makes them close
 * the loop is the one line saying which call finishes one, and the one line
 * saying where the rest of them are. Neither is inferable from a field name.
 */
describe('the writes that end a phase say what to do with what came back', () => {
  const enders = ['record_finding', 'record_progress'] as const

  it('names the call that closes one of them', () => {
    for (const name of enders) {
      expect(toolByName.get(name)?.description).toContain('close it with complete_task')
    }
  })

  it('names the call that reaches the ones left out', () => {
    for (const name of enders) {
      const description = toolByName.get(name)?.description ?? ''
      // The whole sentence, not the tool name: `record_finding` already
      // mentions `find_context` for another reason entirely, and a test that
      // looked anywhere in the text would pass without this line ever being
      // written.
      expect(description).toContain('call find_context with the same anchors')
      expect(description).toContain('moreOpenTasks')
    }
  })

  it('does not push a finished phase towards taking on more', () => {
    // This is the end of a piece of work. An agent told here to claim
    // something takes another task rather than closing the one it just did,
    // which is the failure this whole reply exists to fix.
    for (const name of enders) {
      expect(toolByName.get(name)?.description).not.toContain('claim_task')
    }
  })

  it('lets record_progress be told what the step was about', () => {
    const schema = toolByName.get('record_progress')?.inputSchema as {
      properties?: { anchors?: { maxItems?: number } }
      required?: string[]
    }
    expect(schema.properties?.anchors).toBeDefined()
    // `project` stays required: it is the log's identity, not a description of
    // the work, and a call carrying only anchors names no object to append to.
    expect(schema.required).toContain('project')
  })
})

describe('complete_task can name what came of the task', () => {
  it('offers evidence in its schema', () => {
    const schema = toolByName.get('complete_task')?.inputSchema as {
      properties?: Record<string, unknown>
    }
    expect(schema.properties?.evidence).toBeDefined()
  })

  it('says what to point it at, rather than leaving an id field unexplained', () => {
    expect(toolByName.get('complete_task')?.description).toContain('evidence')
  })
})

/**
 * What every listing of tasks asks the server for.
 *
 * The resolver answers `holders` and `availability` on every `TaskRow` it
 * builds, and a query that does not select them throws that away — the agent
 * gets rows with an empty `holders` and no way to tell "nobody is holding this"
 * from "this listing did not look for a holder". That is the reading a missing
 * field would have, and it is the one that makes an agent claim what somebody
 * else is already working on.
 *
 * Held over the query strings rather than over one of them, because that gap
 * appeared by wiring `orient` and leaving the two `list_tasks` drives behind.
 * Whatever answers with `TaskRow`s next is caught by the same test the moment
 * it is registered.
 */
describe('every listing that returns tasks asks who holds them', () => {
  /** Each `items { ... }` selection in a query, which is where a row is named. */
  const selections = (query: string) =>
    [...query.matchAll(/items\s*\{([^{}]*)\}/g)].map((match) => match[1]!)

  it('covers the three queries that answer with task rows', () => {
    // Named rather than counted so that dropping one from the record is a
    // failure here rather than a silent hole in the coverage below.
    expect(Object.keys(TASK_ROW_QUERIES).sort()).toEqual([
      'listTasksByStatus',
      'listTasksByTag',
      'orient',
    ])
  })

  for (const [name, query] of Object.entries(TASK_ROW_QUERIES)) {
    it(`selects holders and availability in every row ${name} returns`, () => {
      const rows = selections(query)
      // orient answers with three lists of them, and all three are read by a
      // session deciding what to take.
      expect(rows.length).toBeGreaterThan(0)
      for (const row of rows) {
        expect(row).toContain('holders')
        expect(row).toContain('availability')
      }
    })
  }
})

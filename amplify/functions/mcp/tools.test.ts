import { describe, expect, it, vi } from 'vitest'

import {
  CAPTURE_MAX_ITEMS,
  COMPLETES_PER_WRITE,
  CONTEXT_DEFAULT_INCLUDES_TASKS,
  CONTEXT_KINDS,
  CONTEXT_TYPES,
  DURABLE_TYPES,
  EVENT_TYPE,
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

const { MCP_DOCUMENTS, TASK_ROW_QUERIES, identityQuery, orientQuery, toolByName } =
  await import('./tools')
const { FIELDS_CARRYING_LATELY, carriesLately } = await import('../../shared/decisions')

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

  it('says that naming no types filters on none of them', () => {
    const schema = findContext?.inputSchema as {
      properties?: { types?: { description?: string; items?: { enum?: string[] } } }
    }
    // The one thing an agent cannot find out any other way, and the thing the
    // whole "a call that finds nothing costs one call" rule rests on: an empty
    // answer means an empty anchor only if an untyped note would have come back.
    expect(findContext?.description).toContain('Omit types and nothing is filtered out by type')
    expect(schema.properties?.types?.description).toContain('nothing is filtered by type')
    // Generated from the constant, so a type the vocabulary gains is one this
    // can be narrowed to without anybody widening a list written out by hand —
    // which is how `suggest_tags` came to recommend types nothing could ask for.
    expect(schema.properties?.types?.items?.enum).toEqual([...CONTEXT_TYPES])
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

  it('says the closing happens in this very call', () => {
    for (const name of enders) {
      const description = toolByName.get(name)?.description ?? ''
      expect(description).toContain('name it in completes in this very call')
    }
  })

  /*
   * The point of the whole argument, as a property of the words.
   *
   * These descriptions used to say "close it with complete_task", and in six
   * weeks nothing ever did: by the time the sentence is read the work is over
   * and a separate call does not get made. Offering both calls would put that
   * choice back, and the one that loses is the one that needs another turn — so
   * `complete_task` is deliberately absent from these two, the same way
   * `claim_task` is.
   */
  it('does not send a finished phase off to make a second call', () => {
    for (const name of enders) {
      expect(toolByName.get(name)?.description).not.toContain('complete_task')
    }
  })

  it('offers completes, capped at what a reply can name', () => {
    for (const name of enders) {
      const schema = toolByName.get(name)?.inputSchema as {
        properties?: { completes?: { maxItems?: number; description?: string } }
      }
      // From the constant, so the cap an agent is told and the cap the resolver
      // enforces cannot come apart — a caller that batches to the number it
      // read gets the whole batch refused.
      expect(schema.properties?.completes?.maxItems).toBe(COMPLETES_PER_WRITE)
      // The one thing an agent cannot work out for itself: there is no evidence
      // field, and told to say what came of the task it would conclude it
      // cannot and reach for complete_task instead.
      expect(schema.properties?.completes?.description).toContain('filled in for you')
      // And what it means when one comes back unclosed, since the write did
      // happen and a caller that reads this as a failure writes it again.
      expect(schema.properties?.completes?.description).toContain('notCompleted')
    }
  })

  /*
   * A retirement that failed, which is not the same shape of problem as a task
   * that would not close.
   *
   * Two findings both claiming to be current about one subject is the thing
   * findings exist to prevent, and a caller cannot deduce it: it never saw the
   * candidates, so the names in `supersededObjectIds` say nothing about one
   * that is missing. It also has a repair the caller can perform now rather
   * than waiting for the next finding, and an agent that is not told that waits.
   */
  it('says what it could not retire, and how to retire it by hand', () => {
    const description = toolByName.get('record_finding')?.description ?? ''
    expect(description).toContain('notSuperseded')
    expect(description).toContain('update_object')
    expect(description).toContain('status:current')
    // Asserted on the selection as well: a field nobody asked for comes back
    // absent, which reads exactly like a retirement that went through.
    expect(MCP_DOCUMENTS['recordFinding'] ?? '').toContain('notSuperseded { objectId reason }')
  })

  it('asks for what each closing did, on both documents', () => {
    // Asserted on the query: a field left out of the selection comes back
    // absent rather than as an error, so the agent would be told nothing about
    // a task it asked to have closed and could not tell that from success.
    for (const field of ['recordProgress', 'recordFinding']) {
      const document = MCP_DOCUMENTS[field] ?? ''
      expect(document, field).toContain('$completes: [String]')
      expect(document, field).toContain('completed')
      expect(document, field).toContain('notCompleted { objectId reason }')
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

  it('offers record_finding every type it accepts, and sends the event type next door', () => {
    const schema = toolByName.get('record_finding')?.inputSchema as {
      properties?: { type?: { enum?: string[] } }
    }
    // Generated from the constant, so the schema and the resolver's own
    // `validateFinding` cannot come to disagree about what a finding may be.
    expect(schema.properties?.type?.enum).toEqual([...DURABLE_TYPES])
    expect(schema.properties?.type?.enum).not.toContain(EVENT_TYPE)
    // And said in words as well, because `suggest_tags` recommends `progress`:
    // an agent that followed the recommendation needs to be told where it goes
    // rather than left to read a refusal off an enum.
    const description = toolByName.get('record_finding')?.description ?? ''
    expect(description).toContain(`type:${EVENT_TYPE}`)
    expect(description).toContain('record_progress')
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

/**
 * The two doors that can write a due date, and what they promise about it.
 *
 * `update_object` stopped taking one, so these two are the whole of what an
 * agent can reach — and a description is all an agent has to go on. One still
 * saying "ISO 8601" is not vague, it is wrong: it asks for the shape the
 * resolver now refuses, and a tool called on that description fails every time.
 */
describe('what an agent is told a due date is', () => {
  const doors = ['create_object', 'clarify_task'] as const

  const dueAtDescription = (name: string) => {
    const schema = toolByName.get(name)?.inputSchema as {
      properties?: { dueAt?: { description?: string } }
    }
    return schema.properties?.dueAt?.description ?? ''
  }

  it('says a calendar day, at both of them', () => {
    for (const name of doors) {
      expect(dueAtDescription(name)).toContain('YYYY-MM-DD')
    }
  })

  it('no longer asks for an instant at either', () => {
    for (const name of doors) {
      expect(dueAtDescription(name)).not.toContain('ISO 8601')
    }
  })

  it('is the whole list: nothing else offers a dueAt to write', () => {
    // If a third door appears, this fails rather than leaving it undescribed.
    const offering = [...toolByName.values()]
      .filter((tool) => {
        const schema = tool.inputSchema as { properties?: Record<string, unknown> }
        return Boolean(schema.properties?.dueAt)
      })
      .map((tool) => tool.name)
      .sort()
    expect(offering).toEqual([...doors].sort())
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
      // orient answers with four lists of them, and all four are read by a
      // session deciding what to take.
      expect(rows.length).toBeGreaterThan(0)
      for (const row of rows) {
        expect(row).toContain('holders')
        expect(row).toContain('availability')
        // The same reading a missing field would get, for the same reason: an
        // absent `untouchedForDays` is read as "touched today", which is the
        // opposite of what a stale task is. Whichever list it is dropped from
        // is the one where a month-old row looks fresh.
        expect(row).toContain('untouchedForDays')
      }
    })
  }
})

/**
 * What has happened here lately, and whether it survives the trip to the agent.
 *
 * A resolver that returns more does not reach anybody: these documents name
 * their fields, so a block assembled and never selected is four database reads
 * spent to fill a hole in a response nobody sees. And the reverse is worse
 * still — a document asking for it from a field that does not carry it is a
 * GraphQL error on a write that succeeded.
 *
 * Two lists with no compiler between them, held together here, over every
 * document rather than over the ones somebody thought to check.
 */
describe('the documents ask for the news exactly where the resolver sends it', () => {
  const asks = (document: string) => /\blately\s*\{/.test(document)

  it('has a document recorded for every field that carries it', () => {
    for (const field of FIELDS_CARRYING_LATELY) {
      expect(Object.keys(MCP_DOCUMENTS)).toContain(field)
    }
  })

  for (const [field, document] of Object.entries(MCP_DOCUMENTS)) {
    it(`${field} ${carriesLately(field) ? 'asks for it' : 'does not ask for it'}`, () => {
      expect(asks(document)).toBe(carriesLately(field))
    })
  }

  it('asks for the objectId on every row, which is what reads one back', () => {
    for (const field of FIELDS_CARRYING_LATELY) {
      const rows = /recent\s*\{([^{}]*)\}/.exec(MCP_DOCUMENTS[field]!)?.[1] ?? ''
      // A row without it sends a reader to the tags for a route back, where a
      // retired finding points at whatever replaced it — and the reader ends
      // up with the version that was superseded.
      expect(rows).toContain('objectId')
    }
  })

  it('asks for the line that says what to do with a row', () => {
    for (const field of FIELDS_CARRYING_LATELY) {
      expect(MCP_DOCUMENTS[field]).toContain('readWith')
    }
  })

  /**
   * And every one of them can say there is no time for it.
   *
   * A document that declares no `$withLately` cannot carry the batch's
   * decision, and AppSync refuses a variable an operation does not declare — so
   * the failure would be a write refused outright rather than a block quietly
   * assembled. Held over all of them, because it is the same one line in each.
   */
  it('declares the argument the batch says no in', () => {
    for (const field of FIELDS_CARRYING_LATELY) {
      expect(MCP_DOCUMENTS[field]).toContain('$withLately: Boolean')
      expect(MCP_DOCUMENTS[field]).toContain('withLately: $withLately')
    }
  })

  it('declares it nowhere else, since nothing else answers with the block', () => {
    for (const [field, document] of Object.entries(MCP_DOCUMENTS)) {
      if (carriesLately(field)) continue
      expect(document).not.toContain('withLately')
    }
  })
})

/**
 * The same, said in the names an agent actually types.
 *
 * The list above is by resolver field, which is what the server decides on. An
 * agent never sees one. This is the half that says `get_updates` is untouched —
 * a feed does not need a feed on it — and that nothing about a file answers
 * with anything the caller did not ask for.
 */
describe('which tools an agent sees it on', () => {
  const documentFor = async (name: string, args: Record<string, unknown>) => {
    callAppSync.mockClear()
    callAppSync.mockResolvedValue({})
    await toolByName.get(name)!.handler(args, ctx, 0)
    return String(callAppSync.mock.calls[0]?.[0])
  }

  it.each([
    ['create_object', { kind: 'note', title: 't' }],
    ['update_object', { objectId: 'o-1', expectedRevisionId: 'r-1' }],
    ['capture', { items: ['one'] }],
    ['record_progress', { project: 'p', summary: 's' }],
    ['record_finding', { anchors: ['repo:x'], type: 'research', title: 't', content: 'c', holds: 'here', subject: 's' }],
    ['claim_task', { objectId: 'o-1' }],
    ['complete_task', { objectId: 'o-1' }],
    ['block_task', { objectId: 'o-1' }],
    ['clarify_task', { objectId: 'o-1', status: 'next', criteria: 'done when green' }],
    ['find_context', { anchors: ['repo:x'] }],
  ])('%s carries it', async (name, args) => {
    expect(await documentFor(name, args)).toContain('lately {')
  })

  it.each([
    // The feed. Attaching a digest to a digest is the one case where this is
    // strictly noise, and it is the tool the whole block exists to stand in for.
    ['get_updates', {}],
    // `orient` already is this answer, in a fuller form. And its document is
    // shared with the session instructions, which read no block — so carrying
    // one there cost four reads and a possible deadline's wait on every
    // connection, for a value nothing looked at.
    ['orient', {}],
    ['get_object', { objectId: 'o-1' }],
    ['list_objects', { kind: 'note' }],
    ['list_directory', { parentObjectId: 'd-1' }],
    ['list_tasks', { status: 'inbox' }],
    ['review_vocabulary', {}],
    ['delete_object', { objectId: 'o-1', expectedRevisionId: 'r-1' }],
    ['retag', { from: 'topic:a', to: 'topic:b' }],
    ['create_node', { kind: 'directory', parentObjectId: 'd-1', title: 't' }],
    ['rename_node', { objectId: 'o-1', expectedRevisionId: 'r-1', title: 't' }],
    ['move_node', { objectId: 'o-1', expectedRevisionId: 'r-1', newParentObjectId: 'd-2' }],
    ['delete_node', { objectId: 'o-1', expectedRevisionId: 'r-1' }],
    ['get_download_url', { objectId: 'o-1' }],
  ])('%s does not', async (name, args) => {
    expect(await documentFor(name, args)).not.toContain('lately {')
  })

  /**
   * And every one of them sends the document without it when told there is no
   * time.
   *
   * This is what the whole-invocation budget actually does: not "assemble and
   * discard", but *do not ask*, so the resolver's selection gate skips the
   * reads. A tool that ignored the flag would keep the reads and the waiting,
   * and nothing about its answer would look different.
   */
  it.each([
    ['create_object', { kind: 'note', title: 't' }],
    ['update_object', { objectId: 'o-1', expectedRevisionId: 'r-1' }],
    ['capture', { items: ['one'] }],
    ['record_progress', { project: 'p', summary: 's' }],
    ['record_finding', { anchors: ['repo:x'], type: 'research', title: 't', content: 'c', holds: 'here', subject: 's' }],
    ['claim_task', { objectId: 'o-1' }],
    ['complete_task', { objectId: 'o-1' }],
    ['block_task', { objectId: 'o-1' }],
    ['clarify_task', { objectId: 'o-1', status: 'next', criteria: 'done when green' }],
    ['find_context', { anchors: ['repo:x'] }],
  ])('%s says so in an argument when there is no time', async (name, args) => {
    callAppSync.mockClear()
    callAppSync.mockResolvedValue({})
    await toolByName.get(name)!.handler(args, ctx, 0, false)
    const [document, variables] = callAppSync.mock.calls[0] as [string, Record<string, unknown>]

    // In the variables, because that is what reaches the resolver. Taking the
    // selection out instead removes the field from the answer and changes
    // nothing about what the resolver does — the payload the `@function`
    // transformer builds has no `info` for a selection to travel in.
    expect(variables.withLately).toBe(false)
    // The document is unchanged: this says "no time", not "ask for less".
    expect(document).toContain('lately {')
    expect(document).toContain('$withLately: Boolean')
  })

  it.each([
    ['create_object', { kind: 'note', title: 't' }],
    ['record_finding', { anchors: ['repo:x'], type: 'research', title: 't', content: 'c', holds: 'here', subject: 's' }],
    ['find_context', { anchors: ['repo:x'] }],
  ])('%s sends nothing at all when there is no reason to hurry', async (name, args) => {
    // Absent rather than `true`. The resolver's rule is that only an explicit
    // false declines, and sending nothing keeps every caller that has not been
    // taught about this on the served side of it.
    callAppSync.mockClear()
    callAppSync.mockResolvedValue({})
    await toolByName.get(name)!.handler(args, ctx, 0, true)
    const [, variables] = callAppSync.mock.calls[0] as [string, Record<string, unknown>]
    expect(variables).not.toHaveProperty('withLately')
  })
})

/**
 * The two places the workspace's own identity is selected.
 *
 * `readWorkspaceIdentity` and `orient` return the same type and are assembled
 * by two different Lambdas, and each is asked for by its own query. A field
 * present in the resolver and absent from a selection does not fail: the answer
 * arrives, valid, without it — so the only place this can be caught is here.
 */
const selectionOf = (query: string, opening: string): Set<string> => {
  const start = query.indexOf(opening)
  if (start < 0) return new Set()
  const open = query.indexOf('{', start)
  let depth = 0
  let end = open
  for (; end < query.length; end += 1) {
    if (query[end] === '{') depth += 1
    else if (query[end] === '}') {
      depth -= 1
      if (depth === 0) break
    }
  }
  // Nested blocks keep the name that introduced them and lose their body, so
  // `members { count complete }` reads as `members` at this level.
  const flat = query.slice(open + 1, end).replace(/\{[^{}]*\}/g, ' ')
  return new Set(flat.split(/\s+/).filter(Boolean))
}

/**
 * The other caller of the same document.
 *
 * `connectionInstructions` declines the identity because it has one. A session
 * that calls `orient` later has nothing newer than what it was handed at
 * connect time, and re-reading `orient` is how it notices the workspace being
 * described or renamed without reconnecting. So this caller sends nothing, and
 * the resolver's rule — only an explicit `false` declines — hands it one.
 */
describe('calling orient directly', () => {
  it('says nothing about the identity, and is given one', async () => {
    callAppSync.mockClear()
    callAppSync.mockResolvedValue({})
    await toolByName.get('orient')!.handler({ limit: 5 }, ctx, 0, true)
    const [, variables] = callAppSync.mock.calls[0] as [string, Record<string, unknown>]

    // Absent rather than `true`: sending nothing is what keeps every caller
    // that has not been taught about this on the served side of the gate.
    expect(variables).not.toHaveProperty('withIdentity')
  })
})

describe('both identity selections ask for the member count', () => {
  it.each([
    ['the identity query, which is what initialize renders', identityQuery, 'readWorkspaceIdentity'],
    ['the nested one in orient, which a long session re-reads', orientQuery, 'identity {'],
  ])('%s', (_name, query, opening) => {
    const selected = selectionOf(query, opening)
    // The block was found at all — a rename here would otherwise make every
    // assertion below pass against an empty set.
    expect(selected.has('workspaceRef')).toBe(true)
    expect(selected.has('members')).toBe(true)
  })

  it.each([
    ['the identity query', identityQuery],
    ['the nested one in orient', orientQuery],
  ])('%s asks for both halves of it, since a floor read as a total is the failure', (_name, query) => {
    // `count` without `complete` is the specific way this goes wrong: the
    // number arrives, and nothing says whether it finished counting.
    expect(query).toContain('members { count complete }')
  })
})

/**
 * The route an agent has into the history.
 *
 * Two tools and one argument: `list_revisions` says which versions exist, and
 * `get_object` with one of those ids reads what it said. Neither does anything
 * itself — each hands a document to AppSync — so the only evidence that the
 * revision travels is the variables the call was made with, which is where this
 * looks. `delete_object` and `delete_node` have promised readable revisions
 * since before there was a way to read one, so what they name is held here too:
 * a description that points at a tool is worth more than one that points at
 * nothing, and worth nothing if the tool is renamed out from under it.
 */
describe('reading a revision back', () => {
  const callWith = async (name: string, args: Record<string, unknown>) => {
    callAppSync.mockClear()
    callAppSync.mockResolvedValue({})
    await toolByName.get(name)!.handler(args, ctx, 0)
    return callAppSync.mock.calls[0] as [string, Record<string, unknown>]
  }

  it('offers both tools, and neither of them writes', () => {
    for (const name of ['list_revisions', 'get_object']) {
      expect(toolByName.get(name)?.readOnly).toBe(true)
    }
  })

  it('carries the revision an agent names through to the resolver', async () => {
    const [document, variables] = await callWith('get_object', {
      objectId: 'o-1',
      revisionId: 'r-7',
    })
    expect(document).toContain('$revisionId: String')
    expect(document).toContain('revisionId: $revisionId')
    expect(variables.revisionId).toBe('r-7')
  })

  it('asks for what says the body is gone rather than empty', async () => {
    const [document] = await callWith('get_object', { objectId: 'o-1' })
    // Without these in the selection the answer arrives valid and silent: an
    // empty body, and nothing saying it was destroyed or that the object it
    // belongs to has been deleted.
    expect(document).toContain('redactedAt')
    expect(document).toContain('deletedAt')
  })

  it('lists the history without the bodies, which is what get_object is for', async () => {
    const [document] = await callWith('list_revisions', { objectId: 'o-1' })
    expect(document).toContain('listRevisions(')
    expect(document).toContain('revisionId')
    // `contentBytes` is in the listing; a body is not.
    expect(document).not.toMatch(/\bcontent\b/)
  })

  it('names those tools where deletion promises the revisions stay readable', () => {
    for (const name of ['delete_object', 'delete_node']) {
      const description = toolByName.get(name)?.description ?? ''
      expect(description).toContain('revisions remain readable')
      expect(description).toContain('list_revisions')
      expect(description).toContain('revisionId')
    }
  })
})

/**
 * What `capture` promises about the two shapes a line can arrive in.
 *
 * The description is the whole of what decides whether `decided` is ever used:
 * an agent that reads "capture decides nothing" will keep putting lines in
 * inbox, which is the state every task in the real workspace was stuck in.
 */
describe('capture says it can reach next', () => {
  const capture = toolByName.get('capture')
  const schema = () =>
    capture?.inputSchema as {
      properties?: {
        items?: unknown
        decided?: { items?: { properties?: Record<string, unknown>; required?: string[] } }
      }
      required?: string[]
    }

  it('offers both halves, and requires neither on its own', () => {
    expect(schema().properties?.items).toBeDefined()
    expect(schema().properties?.decided).toBeDefined()
    // A call carrying only decided lines is as complete as one carrying only
    // items, so requiring `items` would make the new half reachable only by
    // sending an empty list beside it.
    expect(schema().required).toBeUndefined()
  })

  it('asks a decided entry for the line and the criteria together', () => {
    const entry = schema().properties?.decided?.items
    expect(Object.keys(entry?.properties ?? {}).sort()).toEqual(['criteria', 'forAgent', 'line'])
    // `forAgent` is the one that is optional: an offer without criteria is
    // exactly what the rule about offered tasks refuses, so the pair that must
    // travel together is required together.
    expect(entry?.required).toEqual(['line', 'criteria'])
  })

  it('says where a decided line lands, and that taking it is what next means', () => {
    expect(capture?.description).toContain('land in next')
    expect(capture?.description).toContain('forAgent')
  })

  it('sends a date or a "not now" to the tool that takes them', () => {
    // `decided` is next and only next. An agent that reads this as the place to
    // schedule something gets a refusal from a resolver that never saw a date.
    expect(capture?.description).toContain("clarify_task's job")
  })

  it('states the line cap from the constant, and that the mix lowers it', () => {
    // "At most 20 lines" was true of a batch that offered nothing and is a
    // promise the resolver now breaks for one that does, so the sentence has
    // to say what moves it.
    expect(capture?.description).toContain(`at most ${CAPTURE_MAX_ITEMS} lines in all`)
    expect(capture?.description).toContain('fewer again for every line offered to agents')
  })

  it('tells an agent what happens to a line it sent both ways', () => {
    const decided = schema().properties?.decided as { description?: string }
    expect(decided.description).toContain('written once, as the decided one')
  })

  it('carries both halves through to the resolver', async () => {
    callAppSync.mockClear()
    callAppSync.mockResolvedValue({ items: [] })
    await capture!.handler(
      { items: ['undecided'], decided: [{ line: 'decided', criteria: 'green', forAgent: true }] },
      ctx,
      0,
    )
    const document = String(callAppSync.mock.calls[0]?.[0])
    expect(document).toContain('$decided: [CapturedDecisionInput]')
    expect(document).toContain('decided: $decided')
    expect(callAppSync.mock.calls[0]?.[1]).toMatchObject({
      items: ['undecided'],
      decided: [{ line: 'decided', criteria: 'green', forAgent: true }],
    })
  })
})

/**
 * The limit, said in the description rather than discovered as a missing row.
 *
 * `byKindTitle`'s sort key is the normalised title, so `begins_with` is all the
 * index can be asked: the middle of a title does not match and no body is read
 * at all. An agent that reads "search" and infers full text does not get an
 * error — it gets an empty page, and concludes the workspace holds nothing
 * about the thing it was looking for. This repository has twice shipped a
 * description that promised more than the code did; the wording is the whole
 * safeguard, so it is held here.
 */
describe('search_titles says what it cannot find', () => {
  const searchTitles = toolByName.get('search_titles')
  const described = () => searchTitles?.description ?? ''

  it('is a tool at all, and a read-only one', () => {
    expect(searchTitles).toBeDefined()
    expect(searchTitles?.readOnly).toBe(true)
  })

  it('is not called search, which would promise full text in the one word always read', () => {
    expect(searchTitles?.name).toBe('search_titles')
  })

  it('says the match is from the start of a title', () => {
    expect(described()).toContain('the start of a title')
  })

  it('says the middle of a title is not matched', () => {
    expect(described()).toMatch(/middle of a title is not matched/)
  })

  it('says no body text is searched, here or anywhere', () => {
    expect(described()).toMatch(/no body text\s+is searched at all/)
    // And what that means for an empty answer, which is the inference an agent
    // actually makes: nothing starts with those characters, not nothing is here.
    expect(described()).toMatch(/empty answer/)
  })

  it('sends a caller looking for work on a subject to find_context instead', () => {
    expect(described()).toContain('find_context')
  })

  it('offers a prefix and refuses to treat an empty one as everything', () => {
    const schema = searchTitles?.inputSchema as {
      required?: string[]
      properties?: Record<string, unknown>
    }
    expect(schema.required).toEqual(['prefix'])
    expect(described()).toMatch(/blank, or only\s+whitespace, is refused/)
  })
})

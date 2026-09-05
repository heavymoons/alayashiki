import { describe, expect, it } from 'vitest'

import { CONTEXT_DEFAULT_INCLUDES_TASKS } from '../../shared/constants'
import { toolByName } from './tools'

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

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

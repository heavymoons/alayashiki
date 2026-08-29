import { describe, expect, it } from 'vitest'

import { MAX_TAGS_PER_OBJECT } from './constants'
import { snippetOf } from './ids'
import { participantTag } from './keys'
import { diffTags, mergeMachineTags } from './tags'

describe('mergeMachineTags', () => {
  it('adds the writer as a participant', () => {
    expect(mergeMachineTags(['project:x'], 'm-1')).toContain(participantTag('m-1'))
  })

  it('does not duplicate a participant who has written before', () => {
    const tags = mergeMachineTags([participantTag('m-1')], 'm-1')
    expect(tags.filter((t) => t === participantTag('m-1'))).toHaveLength(1)
  })

  it('keeps earlier participants when someone else writes', () => {
    const tags = mergeMachineTags([participantTag('m-1')], 'm-2')
    expect(tags).toEqual(expect.arrayContaining([participantTag('m-1'), participantTag('m-2')]))
  })

  it('rejects going over the budget, machine namespaces included', () => {
    const many = Array.from({ length: MAX_TAGS_PER_OBJECT }, (_, i) => `t:${i}`)
    // The budget is what closes the transaction's action count, so exceeding it
    // has to fail before a transaction is built rather than be trimmed silently.
    expect(() => mergeMachineTags(many, 'm-1')).toThrow(/40/)
  })
})

describe('diffTags', () => {
  it('reports what to add, what to remove, and what survives', () => {
    const { added, removed, kept } = diffTags(['a', 'b'], ['b', 'c'])
    expect(added).toEqual(['c'])
    expect(removed).toEqual(['a'])
    expect(kept).toEqual(['b'])
  })

  it('treats an unchanged set as all kept', () => {
    // Surviving rows still need their sort key rewritten, so "kept" is not "untouched".
    expect(diffTags(['a'], ['a'])).toEqual({ added: [], removed: [], kept: ['a'] })
  })
})

describe('snippetOf', () => {
  it('collapses whitespace so a listing shows one line', () => {
    expect(snippetOf('one\n\ntwo   three')).toBe('one two three')
  })

  it('truncates with an ellipsis', () => {
    expect(snippetOf('a'.repeat(300))).toHaveLength(200)
    expect(snippetOf('a'.repeat(300)).endsWith('…')).toBe(true)
  })

  it('counts Japanese characters, not bytes', () => {
    expect(snippetOf('あ'.repeat(10))).toBe('あ'.repeat(10))
  })
})

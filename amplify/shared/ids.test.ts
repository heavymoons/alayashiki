import { describe, expect, it } from 'vitest'

import { snippetOf } from './ids'

// Built from code points rather than written as escapes: a source file that
// holds a literal U+2028 or U+0085 is one that editors and tools mangle.
const NEL = String.fromCharCode(0x85)
const LINE_SEPARATOR = String.fromCharCode(0x2028)
const PARAGRAPH_SEPARATOR = String.fromCharCode(0x2029)

describe('snippetOf', () => {
  it('turns control characters and line separators into spaces (#113)', () => {
    expect(snippetOf(`a\u0000b\u001bc${NEL}d${LINE_SEPARATOR}e${PARAGRAPH_SEPARATOR}f\u007fg`)).toBe('a b c d e f g')
  })

  it('still folds whitespace and trims', () => {
    expect(snippetOf('  first\n\n  line\t\there  ')).toBe('first line here')
  })

  it('keeps a body at the limit whole, and cuts a longer one to the limit with an ellipsis', () => {
    expect(snippetOf('x'.repeat(200))).toBe('x'.repeat(200))
    const cut = snippetOf('x'.repeat(201))
    expect(cut).toBe(`${'x'.repeat(199)}…`)
    expect(cut).toHaveLength(200)
  })

  it('honours another limit', () => {
    expect(snippetOf('abcdef', 4)).toBe('abc…')
  })
})

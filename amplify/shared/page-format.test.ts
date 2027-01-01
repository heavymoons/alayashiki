import { describe, expect, it } from 'vitest'

import { formatArgument, formatOf, formatProblem, keywordsOf, snippetSourceOf } from './page-format'

describe('a body format', () => {
  it('is Markdown unless a revision records svg', () => {
    expect(formatOf(undefined)).toBe('markdown')
    expect(formatOf(null)).toBe('markdown')
    expect(formatOf('markdown')).toBe('markdown')
    expect(formatOf('svg')).toBe('svg')
    // A value this code does not know is drawn as text rather than refused.
    expect(formatOf('html')).toBe('markdown')
  })

  it('is left to the caller default when not named, and refused when not one of the two', () => {
    expect(formatArgument(undefined)).toEqual({})
    expect(formatArgument(null)).toEqual({})
    expect(formatArgument('svg')).toEqual({ format: 'svg' })
    expect(formatArgument('SVG')).toEqual({ problem: 'format is one of markdown, svg; "SVG" is not' })
  })

  it('may be svg only for a document', () => {
    expect(formatProblem('document', 'svg')).toBeUndefined()
    expect(formatProblem('issue', 'markdown')).toBeUndefined()
    expect(formatProblem('issue', 'svg')).toMatch(/only a document may be an SVG drawing/)
  })
})

describe('the keywords a body declares', () => {
  const svg =
    '<svg viewBox="0 0 10 10"><title>[[Show heading]]</title><desc>Used by [[Script]] for #7</desc>' +
    '<text>[[Caption]] #9</text></svg>'

  it('are read from a drawing’s <title> and <desc> only', () => {
    expect(keywordsOf(svg, 'svg')).toEqual(['show heading', 'script', '#7'])
  })

  it('are read from the whole of a Markdown body, the same text read as Markdown included', () => {
    expect(keywordsOf(svg, 'markdown')).toEqual(['show heading', 'script', 'caption', '#7', '#9'])
    expect(keywordsOf('See [[Design]] and `[[not]]`', 'markdown')).toEqual(['design'])
  })
})

describe('what a listing shows', () => {
  it('is a drawing’s title and description, and a Markdown body as it is', () => {
    expect(snippetSourceOf('<svg><title>A</title><desc>B</desc></svg>', 'svg')).toBe('A — B')
    expect(snippetSourceOf('# Heading\n\nbody', 'markdown')).toBe('# Heading\n\nbody')
  })
})

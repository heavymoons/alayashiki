import { describe, expect, it } from 'vitest'

import { snippetOf } from '../../amplify/shared/ids'
import { readableSnippet } from './page-snippet'

describe('readableSnippet', () => {
  it('reads links as their labels and drops the marks around them', () => {
    expect(
      readableSnippet('## Status - see [[Design|the design]] and **[notes](https://example.com/n)**'),
    ).toBe('Status - see the design and notes')
    expect(readableSnippet('[[Design]] first')).toBe('Design first')
    expect(readableSnippet('[[Design| ]] first')).toBe('Design first')
    expect(readableSnippet('[[開発方針|方針]]を読む')).toBe('方針を読む')
    expect(readableSnippet('![diagram](https://example.com/d.png) caption')).toBe('diagram caption')
  })

  it('keeps issue references and the hash that is not a heading', () => {
    expect(readableSnippet('See #12 and page#3; C# is fine')).toBe('See #12 and page#3; C# is fine')
  })

  it('leaves what is inside a code span as written', () => {
    expect(readableSnippet('Run `[[x]] **y**` now')).toBe('Run [[x]] **y** now')
  })

  it('drops the delimiters a cut left open, keeping what was being read', () => {
    expect(readableSnippet('Read [[Long ti…')).toBe('Read Long ti…')
    expect(readableSnippet('Read [[Design|the des…')).toBe('Read the des…')
    expect(readableSnippet('See [notes](https://exa…')).toBe('See notes…')
    expect(readableSnippet('See [not…')).toBe('See not…')
    expect(readableSnippet('Run `pnpm te…')).toBe('Run pnpm te…')
    expect(readableSnippet('This is **bo…')).toBe('This is bo…')
  })

  it('reads a snippet as snippetOf cuts it', () => {
    // Folded, `## Plan See [[Design|the design]] ` is 34 characters, so the
    // cut at 160 falls four characters into the second link.
    const body = `## Plan\n\nSee [[Design|the design]] ${'word '.repeat(24)}[[Another page|another]]`
    const cut = snippetOf(body, 160)
    expect(cut.endsWith('[[Ano…')).toBe(true)
    const read = readableSnippet(cut)
    expect(read).toBe(`Plan See the design ${'word '.repeat(24)}Ano…`)
  })

  it('drops block marks: front matter, rules, fences, bullets, quotes and task boxes', () => {
    expect(readableSnippet('--- name: s1 description: Does things ---')).toBe('name: s1 description: Does things')
    expect(readableSnippet('```ts const x = 1 ``` after')).toBe('ts const x = 1 after')
    expect(readableSnippet('~~~text plain')).toBe('text plain')
    expect(readableSnippet('- [ ] task one - two')).toBe('task one - two')
    expect(readableSnippet('> quoted words')).toBe('quoted words')
    expect(readableSnippet('1. first step')).toBe('first step')
    expect(readableSnippet('\\*not bold\\*')).toBe('*not bold*')
  })

  it('folds a snippet stored before snippets were one line', () => {
    expect(readableSnippet('first\n\n## second\nthird')).toBe('first second third')
  })

  it('is empty when the snippet was only markup, and plain text is unchanged', () => {
    expect(readableSnippet('---')).toBe('')
    expect(readableSnippet('Just words, nothing else.')).toBe('Just words, nothing else.')
  })
})

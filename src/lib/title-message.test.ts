import { describe, expect, it } from 'vitest'

import { MAX_NAME_BYTES } from '../../amplify/shared/constants'
import { titleIssue, titleProblem } from '../../amplify/shared/keys'
import { translate, type MessageKey } from './i18n'
import { titleMessage } from './title-message'

const ja = (key: MessageKey) => translate(key, 'ja')
const en = (key: MessageKey) => translate(key, 'en')

/**
 * What the title field says, in the reader's language, and when (#155).
 */
describe('titleMessage', () => {
  it('says nothing about an empty title until the field has been touched', () => {
    const issue = titleIssue('issue', '')
    expect(issue?.kind).toBe('empty')
    expect(titleMessage(issue, false, '', ja)).toBeUndefined()
    expect(titleMessage(issue, true, '', ja)).toBe('タイトルを入力してください。')
    expect(titleMessage(titleIssue('document', '   '), true, '   ', en)).toBe('Give the page a title.')
  })

  it('says what was typed wrong at once, touched or not', () => {
    expect(titleMessage(titleIssue('issue', 'a\nb'), false, 'a\nb', ja)).toContain('タイトルは1行です')
    expect(titleMessage(titleIssue('document', '#12'), false, '#12', ja)).toBe(
      '「#12」は issue を指す書き方なので、document の名前にはできません。',
    )
    const long = 'あ'.repeat(200)
    expect(titleMessage(titleIssue('document', long), false, long, ja)).toBe(
      `タイトルは ${MAX_NAME_BYTES} バイトまでです（いまは 600 バイト）。`,
    )
  })

  it('says nothing for a title the server would take', () => {
    expect(titleMessage(titleIssue('document', 'Design notes'), true, 'Design notes', ja)).toBeUndefined()
    expect(titleMessage(titleIssue('issue', '#12'), true, '#12', ja)).toBeUndefined()
  })

  it('keeps a title with $ patterns as typed', () => {
    expect(titleMessage(titleIssue('document', '#1'), true, '#1', en)).toContain('"#1"')
    expect(titleMessage({ kind: 'issueLike' }, true, "$&x$'", en)).toBe(
      `"$&x$'" is how an issue is referred to, so no document may be called it.`,
    )
  })
})

/**
 * The kind and the server's English are one check, so they never disagree
 * about which titles are refused, and what agents are told is unchanged.
 */
describe('titleIssue and titleProblem', () => {
  it.each([
    ['issue', '', 'a page needs a title'],
    ['document', 'a\tb', 'a title is one line: it may not contain a line break, a tab or another control character'],
    ['document', '#7', '"#7" is how an issue is referred to, so no document may be called it'],
    ['document', 'x'.repeat(MAX_NAME_BYTES + 1), `a title may be at most ${MAX_NAME_BYTES} bytes; this one is ${MAX_NAME_BYTES + 1}`],
  ] as const)('a %s titled %j is refused as before', (type, title, text) => {
    expect(titleIssue(type, title)).toBeDefined()
    expect(titleProblem(type, title)).toBe(text)
  })

  it('refuses exactly the titles it names a kind for', () => {
    for (const [type, title] of [['document', 'ok'], ['issue', '#3'], ['document', 'Home']] as const) {
      expect(titleIssue(type, title)).toBeUndefined()
      expect(titleProblem(type, title)).toBeUndefined()
    }
  })
})

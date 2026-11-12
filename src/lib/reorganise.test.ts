import { describe, expect, it } from 'vitest'

import { reorganisationRequest } from './reorganise'

/**
 * The request a person copies to their agent (#185): whatever language the
 * screen is in, it says what to read, what a proposal holds, and that nothing
 * changes until the person agrees.
 */
describe('reorganisationRequest', () => {
  const asked = { title: 'Home', purpose: '  alayashiki の開発記録を主題別に辿れるようにしたい  ' }

  it('says, in Japanese, the purpose, the page, what to read, and to wait for agreement', () => {
    const text = reorganisationRequest({ ...asked, locale: 'ja' })
    expect(text).toContain('用途: alayashiki の開発記録を主題別に辿れるようにしたい\n')
    expect(text).toContain('いま見ているページ: 「Home」')
    for (const tool of ['survey_wiki', 'list_pages（unlinked と recent）', 'read_page', 'pages_linking']) expect(text).toContain(tool)
    expect(text).toContain('作る・書き換える・閉じる（inactive にする）ページの一覧と、それぞれの理由')
    expect(text).toContain('確かめていないこと')
    expect(text).toContain('私が了承するまで、どのページも書き換えないでください（Home を含みます）')
    expect(text).toContain('expectedRevisionId')
  })

  it('says the same in English', () => {
    const text = reorganisationRequest({ ...asked, locale: 'en' })
    expect(text).toContain('Purpose: alayashiki の開発記録を主題別に辿れるようにしたい\n')
    expect(text).toContain('The page I am looking at: "Home"')
    for (const tool of ['survey_wiki', 'list_pages (unlinked and recent)', 'read_page', 'pages_linking']) expect(text).toContain(tool)
    expect(text).toContain('make, rewrite or close (make inactive), each with why')
    expect(text).toContain('what you have not checked')
    expect(text).toContain('Change no page until I agree, Home included.')
    expect(text).toContain('expectedRevisionId')
  })

  it('reads the steps in order: read, propose, then edit only what was agreed', () => {
    for (const locale of ['en', 'ja'] as const) {
      const lines = reorganisationRequest({ ...asked, locale }).split('\n')
      const steps = lines.filter((line) => /^[123]\. /.test(line)).map((line) => line[0])
      expect(steps).toEqual(['1', '2', '3'])
    }
  })
})

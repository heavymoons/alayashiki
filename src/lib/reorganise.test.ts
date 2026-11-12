import { describe, expect, it } from 'vitest'

import { reorganisationRequest } from './reorganise'

/**
 * The request a person copies to their agent (#185): whatever language the
 * screen is in, it says which wiki, what to read, what a proposal holds, and
 * that nothing changes until the person agrees.
 */
const PERSONAL = { ref: 'd28c5052-bff1-472e-b9ed-82db37e8e6e3', label: 'alayashiki for ishinao' }
const asked = { title: 'Home', purpose: '  alayashiki の開発記録を主題別に辿れるようにしたい  ', workspace: PERSONAL }

describe('reorganisationRequest', () => {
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

  it('reads the steps in order: which wiki, read, propose, edit only what was agreed, then record the review', () => {
    for (const locale of ['en', 'ja'] as const) {
      const lines = reorganisationRequest({ ...asked, locale }).split('\n')
      const steps = lines.filter((line) => /^[01234]\. /.test(line)).map((line) => line[0])
      expect(steps).toEqual(['0', '1', '2', '3', '4'])
    }
  })
})

/**
 * Which wiki (#186 review). Every alayashiki has a page titled Home, so an
 * agent connected to two cannot tell them apart by the page a request names;
 * the request names the workspace by the Ref its instructions show, and says
 * what to do when that does not settle it.
 */
describe('which wiki the request is for', () => {
  /** Two connections an agent might have, each with a Home: only the ref tells them apart. */
  const OTHER = { ref: '0f6b1c2e-9a1d-4c55-8e0a-7d3f2b1a9c88', label: 'team wiki' }

  it.each(['en', 'ja'] as const)('names it by its Ref and Label, in %s, and not by the page title', (locale) => {
    const text = reorganisationRequest({ ...asked, locale })
    expect(text).toContain(`Ref ${PERSONAL.ref}`)
    expect(text).toContain(PERSONAL.label)
    expect(text).not.toContain(OTHER.ref)
    // Home is named as the page being looked at, never as what identifies the wiki.
    expect(text).toMatch(locale === 'ja' ? /ページのタイトル（Home など）では、どの Wiki かを判断しないでください/ : /Do not tell the wikis apart by a page title such as Home/)
  })

  it.each(['en', 'ja'] as const)('tells the agent, in %s, to use only the matching connection and to ask when none or several match', (locale) => {
    const text = reorganisationRequest({ ...asked, locale })
    if (locale === 'ja') {
      expect(text).toContain('instructions の Ref がこの値と一致するものだけを使ってください')
      expect(text).toContain('一致するものが無い、または複数あるときは、何も読み書きせずに、どの接続を使うか私に確認してください')
    } else {
      expect(text).toContain('use only the one whose instructions show this Ref')
      expect(text).toContain('If none does, or more than one, read and write nothing and ask me which connection to use')
    }
  })

  it('gives two workspaces with the same Home two different requests', () => {
    for (const locale of ['en', 'ja'] as const) {
      const mine = reorganisationRequest({ ...asked, locale })
      const theirs = reorganisationRequest({ ...asked, locale, workspace: OTHER })
      expect(mine).not.toBe(theirs)
      expect(theirs).toContain(`Ref ${OTHER.ref}`)
      expect(theirs).not.toContain(PERSONAL.ref)
    }
  })

  it.each(['en', 'ja'] as const)('asks, in %s, for the connection to be confirmed before anything when the screen could not read it', (locale) => {
    const text = reorganisationRequest({ ...asked, locale, workspace: null })
    expect(text).not.toMatch(/Ref [0-9a-f-]{36}/)
    if (locale === 'ja') {
      expect(text).toContain('画面から識別子を読めませんでした')
      expect(text).toContain('何かを読み書きする前に、接続している alayashiki の Ref と Label を挙げ、どれを使うか私に確認してください')
    } else {
      expect(text).toContain('the screen could not read which one this is')
      expect(text).toContain('Before reading or writing anything, list the Ref and Label of each alayashiki you are connected to and ask me which to use')
    }
  })

  it('leaves the label out when the workspace has none, and still names it by its Ref', () => {
    const text = reorganisationRequest({ ...asked, locale: 'en', workspace: { ref: PERSONAL.ref, label: null } })
    expect(text).toContain(`The wiki: Ref ${PERSONAL.ref}\n`)
    expect(text).not.toContain('Label:')
  })
})

/**
 * The panel's own words (#191 review): what the request asks of the agent,
 * said as a request rather than a promise of what the agent will do; an
 * example in both languages; and a heading for the request that is not the
 * same words as its field's label.
 */
describe('the reorganisation panel’s words', async () => {
  const { STRINGS } = await import('./i18n')

  it.each(['en', 'ja'] as const)('say, in %s, what the request asks rather than what the agent will do', (locale) => {
    const hint = STRINGS[locale]['reorganise.hint']
    if (locale === 'ja') {
      expect(hint).toContain('依頼文は、エージェントにまず Wiki を読んで整理案を出し、あなたが了承するまで編集しないよう頼むものです')
      expect(hint).not.toContain('了承を得てから編集します')
    } else {
      expect(hint).toContain('The request asks the agent to read the wiki first, propose changes, and edit nothing until you agree')
      expect(hint).not.toMatch(/The agent will/)
    }
  })

  it.each(['en', 'ja'] as const)('have an example and a heading for the request distinct from its label, in %s', (locale) => {
    expect(STRINGS[locale]['reorganise.example'].length).toBeGreaterThan(0)
    expect(STRINGS[locale]['reorganise.view']).not.toBe(STRINGS[locale]['reorganise.request'])
  })

  it('name the heading as asked', () => {
    expect(STRINGS.ja['reorganise.view']).toBe('依頼文を見る')
    expect(STRINGS.en['reorganise.view']).toBe('View the request')
  })
})

/**
 * The review note (#187, #192 review): proposed with the structure, and left
 * on the guide only when the person agreed to it too — never written as a
 * step of its own past what was agreed.
 */
describe('the review note the request proposes', () => {
  it.each(['en', 'ja'] as const)('is part of the proposal in %s: which page, and what it would say', (locale) => {
    const step2 = reorganisationRequest({ ...asked, locale }).split('\n').find((line) => line.startsWith('2. '))!
    if (locale === 'ja') {
      expect(step2).toContain('見直しの記録として残すコメントの案も示してください')
      expect(step2).toContain('どのページ（目次のガイド「目次の育て方」または「Growing the contents」）に、どんな内容')
      expect(step2).toContain('ガイドが見当たらなければ、そう書いてください')
    } else {
      expect(step2).toContain('Propose the review note too: which page it would go on')
      expect(step2).toContain("what it would say — what moves, and survey_wiki's numbers before and after")
      expect(step2).toContain('If you find no guide, say so')
    }
  })

  it.each(['en', 'ja'] as const)('is written in %s only if agreed, and otherwise reported, not written', (locale) => {
    const step4 = reorganisationRequest({ ...asked, locale }).split('\n').find((line) => line.startsWith('4. '))!
    if (locale === 'ja') {
      expect(step4).toContain('私がその案も了承したときだけ')
      expect(step4).toContain('了承していない場合や、ガイドが無い場合は、どこにも書かずに、残すはずだった内容を私に伝えてください')
    } else {
      expect(step4).toContain('Leave the review note only if I agreed to it as well')
      expect(step4).toContain('If I did not agree to it, or there is no guide, write it nowhere and tell me what it would have said')
    }
  })
})

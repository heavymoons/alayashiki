import { describe, expect, it } from 'vitest'

import { TEMPLATE_ISSUE } from '../../amplify/shared/seeds/template-issue'
import { TEMPLATE_SUBJECT } from '../../amplify/shared/seeds/template-subject'
import { TEMPLATE_ISSUE as TEMPLATE_ISSUE_EN } from '../../amplify/shared/seeds/en/template-issue'
import { TEMPLATE_SUBJECT as TEMPLATE_SUBJECT_EN } from '../../amplify/shared/seeds/en/template-subject'
import { SEED_SETS } from '../../amplify/shared/seeds'
import { parseSvg, sanitizeSvg, svgKeywordText } from '../../amplify/shared/svg'
import { COPY_THE_BOX, svgStarter, templateSkeleton, templateTitles } from './template'

/**
 * A new page starts from a template's box only when the template says its
 * format is that box, and from the whole template otherwise (#153, #129).
 */
describe('templateSkeleton', () => {
  describe('the seeded templates, which say to copy the box', () => {
    it('say it in the words this looks for, so the rule and the seeds stay together', () => {
      expect(TEMPLATE_ISSUE).toContain(COPY_THE_BOX[0])
      expect(TEMPLATE_SUBJECT).toContain(COPY_THE_BOX[0])
      expect(TEMPLATE_ISSUE_EN.toLowerCase()).toContain(COPY_THE_BOX[1])
      expect(TEMPLATE_SUBJECT_EN.toLowerCase()).toContain(COPY_THE_BOX[1])
    })

    it('starts an English issue and document from their boxes too (#174)', () => {
      const issue = templateSkeleton(TEMPLATE_ISSUE_EN)
      expect(issue.startsWith('## Goal\n')).toBe(true)
      expect(issue).toContain('(not started)')
      expect(issue).not.toContain('```')
      expect(issue).not.toContain('## Taking an issue')
      const subject = templateSkeleton(TEMPLATE_SUBJECT_EN)
      expect(subject.startsWith('(A one- or two-line summary')).toBe(true)
      expect(subject).toContain('## What is known')
      expect(subject).not.toContain('## Rules')
    })

    it('starts an issue from the box, and nothing around it', () => {
      const start = templateSkeleton(TEMPLATE_ISSUE)
      expect(start.startsWith('## 目的\n')).toBe(true)
      expect(start).toContain('## 完了条件')
      expect(start).toContain('（未着手）')
      expect(start).not.toContain('```')
      expect(start).not.toContain('issue の本文の書式です')
      expect(start).not.toContain('## 担当の取り方')
    })

    it('starts a document from the box, past the rules above it', () => {
      const start = templateSkeleton(TEMPLATE_SUBJECT)
      expect(start.startsWith('（1〜2行の要約')).toBe(true)
      expect(start).toContain('## 分かっていること')
      expect(start).not.toContain('```')
      expect(start).not.toContain('## 決まり')
    })
  })

  describe('a template a workspace wrote itself, which is offered whole', () => {
    it('keeps every heading of a free-form template that carries a code block', () => {
      const body = '## 目的\n入力\n## 再現手順\n```sh\npnpm test\n```\n## 完了条件\n- [ ] 確認\n'
      expect(templateSkeleton(body)).toBe(body)
    })

    it('does not take an untagged code block either', () => {
      const body = '## 手順\n```\nstep one\n```\n## 結果\n'
      expect(templateSkeleton(body)).toBe(body)
    })

    it('offers a seed rewritten without the sentence whole, box and all', () => {
      const body = TEMPLATE_ISSUE.replace(/issue を作るときは、[^。]*。/, '')
      expect(body).not.toContain(COPY_THE_BOX)
      expect(templateSkeleton(body)).toBe(body)
    })

    it('offers a template with no box at all whole', () => {
      const body = '## 目的\n\n## 完了条件\n'
      expect(templateSkeleton(body)).toBe(body)
    })

    it('leaves an empty template empty', () => {
      expect(templateSkeleton('')).toBe('')
    })
  })

  describe('a template that says to copy the box', () => {
    it('takes only the first box after the sentence, not one before it', () => {
      const body = '```sh\nbefore\n```\n下の枠の中を写して埋めてください。\n~~~md\nthe format\n~~~\n```\nlater\n```\n'
      expect(templateSkeleton(body)).toBe('the format\n')
    })

    it('is offered whole when the box never closes', () => {
      const body = '下の枠の中を写して埋めてください。\n```\n## 目的\n'
      expect(templateSkeleton(body)).toBe(body)
    })

    it('is offered whole when no box follows the sentence', () => {
      const body = '```\nonly before\n```\n下の枠の中を写して埋めてください。\n'
      expect(templateSkeleton(body)).toBe(body)
    })

    it('does not end the box on a shorter fence', () => {
      expect(templateSkeleton('下の枠の中を写して\n````\n```\ninner\n```\n````\n')).toBe('```\ninner\n```\n')
    })
  })
})

describe('templateTitles (#174)', () => {
  it('looks for an issue template under its one title', () => {
    expect(templateTitles('issue', 'en')).toEqual(['Template:issue'])
    expect(templateTitles('issue', 'ja')).toEqual(['Template:issue'])
  })

  it("looks for a document template under both seed titles, the reader's language first", () => {
    expect(templateTitles('document', 'ja')).toEqual(['Template:主題', 'Template:subject'])
    expect(templateTitles('document', 'en')).toEqual(['Template:subject', 'Template:主題'])
  })

  it('names exactly the titles the seed sets give their templates', () => {
    for (const set of Object.values(SEED_SETS)) {
      const templates = set.filter((page) => page.title.startsWith('Template:')).map((page) => page.title)
      for (const title of templates) {
        expect([...templateTitles('issue', 'en'), ...templateTitles('document', 'en')]).toContain(title)
      }
    }
  })
})

describe('svgStarter (#339)', () => {
  it('is a drawing that parses and draws whole, titled with the page, with nothing indexed yet', () => {
    const body = svgStarter('A <b> & c')
    expect(parseSvg(body).ok).toBe(true)
    const drawn = sanitizeSvg(body)
    expect(drawn.ok && drawn.removed).toEqual([])
    expect(body).toContain('<title>A &lt;b&gt; &amp; c</title>')
    expect(svgKeywordText(body)).toBe('A <b> & c')
  })
})

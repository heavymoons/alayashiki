import { describe, expect, it } from 'vitest'

import { TEMPLATE_ISSUE } from '../../amplify/shared/seeds/template-issue'
import { TEMPLATE_SUBJECT } from '../../amplify/shared/seeds/template-subject'
import { templateSkeleton } from './template'

/**
 * A new page starts from what its template holds in its box, not from the
 * template page itself (#153).
 */
describe('templateSkeleton', () => {
  it('takes the box out of the seeded issue template, and nothing around it', () => {
    const start = templateSkeleton(TEMPLATE_ISSUE)
    expect(start.startsWith('## 目的\n')).toBe(true)
    expect(start).toContain('## 完了条件')
    expect(start).toContain('（未着手）')
    expect(start).not.toContain('```')
    expect(start).not.toContain('issue の本文の書式です')
    expect(start).not.toContain('## 担当の取り方')
  })

  it('takes the box out of the seeded subject template, past the rules above it', () => {
    const start = templateSkeleton(TEMPLATE_SUBJECT)
    expect(start.startsWith('（1〜2行の要約')).toBe(true)
    expect(start).toContain('## 分かっていること')
    expect(start).not.toContain('```')
    expect(start).not.toContain('## 決まり')
  })

  it('offers the whole body of a template rewritten without a box', () => {
    const body = '## 目的\n\n## 完了条件\n'
    expect(templateSkeleton(body)).toBe(body)
  })

  it('offers the whole body when the box is never closed', () => {
    const body = 'copy this:\n```\n## 目的\n'
    expect(templateSkeleton(body)).toBe(body)
  })

  it('takes only the first box, and knows a tilde fence and an info string', () => {
    expect(templateSkeleton('a\n~~~md\nfirst\n~~~\nb\n```\nsecond\n```\n')).toBe('first\n')
  })

  it('does not end a box on a shorter fence', () => {
    expect(templateSkeleton('````\n```\ninner\n```\n````\n')).toBe('```\ninner\n```\n')
  })

  it('leaves an empty template empty', () => {
    expect(templateSkeleton('')).toBe('')
  })
})

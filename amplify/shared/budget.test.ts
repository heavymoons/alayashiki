import { describe, expect, it } from 'vitest'

import {
  MAX_INITIALIZE_UNITS,
  MAX_INSTRUCTIONS_BYTES,
  MAX_NAME_BYTES,
  MAX_RULES_BYTES,
  MAX_SKILL_LINE_UNITS,
  MAX_WORKSPACE_DESCRIPTION_BYTES,
  OPEN_ISSUES_SHOWN,
  SKILLS_SHOWN,
} from './constants'
import { MAX_PROJECT_SCOPE, descriptionBytes, validateWorkspaceDescription } from './decisions'
import { RULE_PAIRS, instructionsText, renderInstructions } from './guidance'

/**
 * What the largest input anybody may legitimately supply renders to (#216).
 *
 * The budget is the one a real client keeps: Claude Code cuts a server's
 * instructions at 4,096 UTF-16 code units, which is what JavaScript's `length`
 * counts. So every case here is measured in units, with what a client does to
 * the text — `slice(0, 4096)` — taken as the test of whether anything is lost.
 *
 * In plain ASCII, where a character is one unit and one byte and a long
 * description holds the most characters; in Japanese, one unit and three
 * bytes; and with emoji, two units and four bytes, the surrogate pair a naive
 * cut splits in half.
 */
const bytes = (text: string) => Buffer.byteLength(text, 'utf8')

/** What Claude Code keeps of a server's instructions, as measured on 2.1.314. */
const CLIENT_KEEPS = 4096

/** A scope filling the description budget, its names padded with `pad`. */
const scopeAt = (budget: number, pad: string): string[] => {
  const each = Math.floor(budget / MAX_PROJECT_SCOPE)
  return Array.from({ length: MAX_PROJECT_SCOPE }, (_, i) => {
    let name = `${String(i).padStart(2, '0')}-p`
    while (bytes(name) + bytes(pad) + 2 <= each) name += pad
    return name
  })
}

const identityIn = (label: string, pad: string) => ({
  workspaceRef: '11111111-2222-3333-4444-555555555555',
  label,
  purpose: 'project',
  projectScope: scopeAt(MAX_WORKSPACE_DESCRIPTION_BYTES - bytes(label), pad),
  describedAt: '2026-08-30T00:00:00.000Z',
  members: { count: 1_000, complete: false },
})

/** A title as long as a page title may be, in `unit`. */
const titleIn = (unit: string) => {
  let title = 'Skill:'
  while (bytes(title + unit) <= MAX_NAME_BYTES) title += unit
  return title
}

const skillsIn = (unit: string) => ({
  rows: Array.from({ length: SKILLS_SHOWN }, (_, i) => ({
    pageId: `0000000${i}-1111-2222-3333-444444444444`,
    title: titleIn(unit),
    snippet: `--- name: s${i} description: ${unit.repeat(400)} ---`,
  })),
  cursor: `!${'QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo'.repeat(12)}`,
})

const ISSUES = {
  rows: Array.from({ length: OPEN_ISSUES_SHOWN }, (_, i) => ({ issueNumber: i + 1, title: 't', updatedAt: '2026-08-30T00:00:00.000Z' })),
  cursor: '!more',
}

const HINT = `## Worth offering\n\n${'An offer to reorganise, as long as one gets. '.repeat(12)}`

const SCRIPTS = [
  { name: 'ASCII', label: 'L'.repeat(64), pad: 'x', unit: 'a' },
  { name: 'Japanese', label: '長'.repeat(64), pad: '件', unit: '技' },
  { name: 'emoji', label: '🌸'.repeat(32), pad: '🌸', unit: '🌸' },
] as const

describe.each(SCRIPTS)('the largest payload, in $name', ({ label, pad, unit }) => {
  const identity = identityIn(label, pad)
  const rendered = renderInstructions({ identity, issues: ISSUES, home: { present: true }, skills: skillsIn(unit), hint: HINT })

  it('is built from an input the rest of the system would accept', () => {
    expect(() =>
      validateWorkspaceDescription({ label: identity.label, purpose: 'project', projectScope: identity.projectScope }),
    ).not.toThrow()
    expect(descriptionBytes(identity)).toBeLessThanOrEqual(MAX_WORKSPACE_DESCRIPTION_BYTES)
    expect(bytes(titleIn(unit))).toBeGreaterThan(MAX_NAME_BYTES - 4)
  })

  it('fits what the client keeps, and the byte ceiling', () => {
    expect(rendered.length).toBeLessThanOrEqual(MAX_INITIALIZE_UNITS)
    expect(MAX_INITIALIZE_UNITS).toBeLessThan(CLIENT_KEEPS)
    expect(bytes(rendered)).toBeLessThanOrEqual(MAX_INSTRUCTIONS_BYTES)
    // What the client does to it changes nothing.
    expect(rendered.slice(0, CLIENT_KEEPS)).toBe(rendered)
  })

  it('never splits a character', () => {
    expect(rendered).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/)
    expect(Buffer.from(rendered, 'utf8').toString('utf8')).toBe(rendered)
  })

  it('keeps which workspace this is, says it was shortened, and where the whole is', () => {
    expect(rendered).toContain(`Ref: ${identity.workspaceRef}`)
    expect(rendered).toContain(`Label: ${label.slice(0, 20)}`)
    expect(rendered).toContain('Shortened above: about_workspace() has it whole')
    expect(rendered).toMatch(/Covers: .*and \d+ more/)
    expect(rendered).toContain('at least 1000 people')
  })

  it('keeps every rule, the safety ones included', () => {
    for (const rule of RULE_PAIRS) expect(rendered).toContain(`- ${rule.short}`)
    expect(rendered).toContain('Never store credentials, tokens or keys.')
  })

  it('keeps the way to Home, the issues and every skill', () => {
    expect(rendered).toContain('read_page({title: "Home"})')
    expect(rendered).toContain('At least 10 open. Before starting work that changes anything, check list_pages({list: "open_issues"})')
    expect(rendered).toContain('- … more: list_pages({prefix: "Skill:"})')
    const rows = rendered.split('\n').filter((line) => line.startsWith('- Skill:'))
    expect(rows.length).toBeGreaterThan(0)
    for (const row of rows) {
      expect(row.length).toBeLessThanOrEqual(MAX_SKILL_LINE_UNITS)
      // The id whole, and room for what the skill is for.
      expect(row).toMatch(/\(pageId: 0000000\d-1111-2222-3333-444444444444\) — ./)
    }
    // A cursor is never offered: it leads past rows that may have given way.
    expect(rendered).not.toContain('QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo')
  })

  it('keeps what a skill is, how one grows, and where what a use showed goes', () => {
    expect(rendered).toContain('grants no permission')
    expect(rendered).toContain('unasked only when clearly worth it and allowed')
    expect(rendered).toContain("read_page's revisionId")
  })
})

describe('what gives way, and what never does', () => {
  it('lets the offer go first, then skill rows, and never the identity or a rule', () => {
    const rendered = renderInstructions({
      identity: identityIn('🌸'.repeat(32), '🌸'),
      issues: ISSUES,
      home: { present: true },
      skills: skillsIn('🌸'),
      hint: HINT,
    })
    expect(rendered).not.toContain('## Worth offering')
    for (const rule of RULE_PAIRS) expect(rendered).toContain(rule.short)
  })

  it('keeps the offer, and all three skills, when there is room', () => {
    const rendered = renderInstructions({
      identity: { workspaceRef: 'r', label: 'acme', purpose: 'personal', projectScope: [], describedAt: 'x' },
      issues: { rows: [] },
      home: { present: true },
      skills: { rows: skillsIn('a').rows.map((row) => ({ ...row, title: 'Skill:short' })) },
      hint: '## Worth offering\n\nAn offer.',
    })
    expect(rendered).toContain('## Worth offering')
    expect(rendered.split('\n').filter((line) => line.startsWith('- Skill:'))).toHaveLength(SKILLS_SHOWN)
  })

  it('holds three failures at once to their own lines', () => {
    const reason = `${'失敗🌸'.repeat(500)}`
    const rendered = renderInstructions({
      identity: identityIn('🌸'.repeat(32), '🌸'),
      issues: { failed: reason },
      home: { failed: reason },
      skills: { failed: reason },
    })
    expect(rendered.length).toBeLessThanOrEqual(MAX_INITIALIZE_UNITS)
    expect(rendered).toContain('The open issues could not be read:')
    expect(rendered).toContain('Home could not be checked:')
    expect(rendered).toContain('The skills could not be listed:')
  })
})

describe('the rules in full', () => {
  it('stay inside their own floor, which about_workspace is bounded by', () => {
    for (const purpose of ['personal', 'project', 'organization']) {
      const text = instructionsText({ workspaceRef: 'r', label: 'l', purpose, projectScope: [], describedAt: 'x' })
      expect(bytes(text)).toBeLessThanOrEqual(MAX_RULES_BYTES)
    }
  })
})

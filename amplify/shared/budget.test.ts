import { describe, expect, it, vi } from 'vitest'

import {
  MAX_HOME_BYTES,
  MAX_IDENTITY_BYTES,
  MAX_INSTRUCTIONS_BYTES,
  MAX_ISSUE_CONTINUATION_BYTES,
  MAX_ISSUE_LINE_BYTES,
  MAX_NAME_BYTES,
  MAX_PAGE_CONTENT_BYTES,
  MAX_RULES_BYTES,
  MAX_SKILL_LINE_BYTES,
  MAX_WORKSPACE_DESCRIPTION_BYTES,
  OPEN_ISSUES_SHOWN,
  SKILLS_SHOWN,
} from './constants'
import { MAX_PROJECT_SCOPE, descriptionBytes, sealCursor, validateWorkspaceDescription } from './decisions'
import { HOME_DELIMITER, renderInstructions } from './guidance'
import { pageTitlePk } from './keys'

/**
 * What the largest input anybody may legitimately supply renders to.
 *
 * A budget written as a number is a wish. This builds the payload from the
 * limits every other part of the system enforces — a description at exactly
 * `MAX_WORKSPACE_DESCRIPTION_BYTES`, ten open issues with titles at the name
 * limit, a continuation carrying a real cursor, and a Home as long as a page
 * may be — and runs it through the renderer that a session actually gets.
 *
 * In Japanese and with emoji, because both are where a byte budget written as a
 * character count comes apart: a kanji is three bytes and an emoji is a
 * surrogate pair that a naive cut splits in half.
 */
const bytes = (text: string) => Buffer.byteLength(text, 'utf8')

/** A scope filling the description budget exactly, minus room for the label. */
const LABEL = 'ワークスペースの名前🌸'
const scopeAt = (budget: number): string[] => {
  const each = Math.floor(budget / MAX_PROJECT_SCOPE)
  return Array.from({ length: MAX_PROJECT_SCOPE }, (_, i) => {
    const name = `${String(i).padStart(2, '0')}-案件`
    // Padded with kanji until this project name is as long as its share allows.
    let padded = name
    while (bytes(padded) + 3 <= each) padded += '件'
    return padded
  })
}

const SCOPE = scopeAt(MAX_WORKSPACE_DESCRIPTION_BYTES - bytes(LABEL))

const IDENTITY = {
  workspaceRef: '11111111-2222-3333-4444-555555555555',
  label: LABEL,
  purpose: 'project',
  projectScope: SCOPE,
  describedAt: '2026-08-30T00:00:00.000Z',
}

/** A title as long as a page title may be, in the script that costs most. */
const LONG_TITLE = `${'漢'.repeat(Math.floor(MAX_NAME_BYTES / 3) - 2)}🌸`

/** A sealed cursor is base64 of a whole `ExclusiveStartKey`: a few hundred bytes. */
const CURSOR = `!${'QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo'.repeat(12)}`

const ISSUES = {
  rows: Array.from({ length: OPEN_ISSUES_SHOWN }, (_, i) => ({
    issueNumber: 100_000_000 + i,
    title: LONG_TITLE,
    updatedAt: '2026-08-30T00:00:00.000Z',
  })),
  cursor: CURSOR,
}

/** A Home as long as any page may be. */
const HOME = { content: `# 規約\n\n${'長い本文🌸'.repeat(Math.floor(MAX_PAGE_CONTENT_BYTES / bytes('長い本文🌸')) - 1)}` }

const NOW = new Date('2026-09-02T00:00:00.000Z')

const identityBlockOf = (rendered: string) => rendered.split('\n\n## ')[0]!

describe('the largest payload anybody may legitimately produce', () => {
  const rendered = renderInstructions({ identity: IDENTITY, issues: ISSUES, home: HOME, now: NOW })

  it('is built from an input the rest of the system would actually accept', () => {
    // Otherwise this proves a budget against a workspace that could not exist.
    expect(descriptionBytes(IDENTITY)).toBeLessThanOrEqual(MAX_WORKSPACE_DESCRIPTION_BYTES)
    expect(descriptionBytes(IDENTITY)).toBeGreaterThan(MAX_WORKSPACE_DESCRIPTION_BYTES - 80)
    expect(() =>
      validateWorkspaceDescription({ label: LABEL, purpose: 'project', projectScope: SCOPE }),
    ).not.toThrow()
    expect(bytes(LONG_TITLE)).toBeLessThanOrEqual(MAX_NAME_BYTES)
    expect(bytes(LONG_TITLE)).toBeGreaterThan(MAX_NAME_BYTES - 8)
    expect(bytes(HOME.content)).toBeLessThanOrEqual(MAX_PAGE_CONTENT_BYTES)
    // And from something big enough to be worth asking about.
    expect(bytes(HOME.content)).toBeGreaterThan(MAX_INSTRUCTIONS_BYTES)
  })

  it('fits what a client will carry', () => {
    expect(bytes(rendered)).toBeLessThanOrEqual(MAX_INSTRUCTIONS_BYTES)
  })

  it('keeps all four things a workspace is, and every project it covers', () => {
    const identity = identityBlockOf(rendered)
    expect(bytes(identity)).toBeLessThanOrEqual(MAX_IDENTITY_BYTES)
    expect(identity).toContain(IDENTITY.workspaceRef)
    expect(identity).toContain(LABEL)
    expect(identity).toContain('(project)')
    for (const project of SCOPE) expect(identity).toContain(project)
  })

  it('keeps the rules, safety and all', () => {
    expect(rendered).toContain('Never store credentials')
    expect(rendered).toContain('shareable with this workspace')
    expect(rendered).toContain('narrowest connected workspace')
  })

  it('keeps every issue it was handed, and the continuation with its cursor intact', () => {
    for (const row of ISSUES.rows) expect(rendered).toContain(`#${row.issueNumber} `)
    expect(rendered).toContain(`cursor: "${CURSOR}"`)
  })

  it('cuts a long row without splitting a character, and keeps when it moved', () => {
    const row = rendered.split('\n').find((line) => line.startsWith('- #100000000 '))!
    expect(bytes(row)).toBeLessThanOrEqual(MAX_ISSUE_LINE_BYTES)
    expect(row).toContain('…')
    expect(row.endsWith('(updated 3d ago)')).toBe(true)
    // A surrogate half survives `Buffer.byteLength` and shows up here.
    expect(row).not.toContain('�')
    expect(Buffer.from(row, 'utf8').toString('utf8')).toBe(row)
  })

  it('cuts Home at its budget, behind the line that says whose it is, and says how to read the rest', () => {
    const home = rendered.slice(rendered.indexOf('## Home'))
    expect(home).toContain(HOME_DELIMITER)
    expect(home.indexOf(HOME_DELIMITER)).toBeLessThan(home.indexOf('# 規約'))
    expect(bytes(home)).toBeLessThanOrEqual(MAX_HOME_BYTES + 400)
    expect(home).toContain('read_page({title: "Home"})')
    expect(home).not.toContain('�')
  })
})

describe('the caps that make that arithmetic hold', () => {
  it('leaves a continuation line room for a real cursor', () => {
    expect(MAX_ISSUE_CONTINUATION_BYTES).toBeGreaterThan(bytes(CURSOR))
  })

  it('bounds a description tightly enough for the identity block it renders to', () => {
    // The gap is the fixed text around it: the heading, the ref, the readers
    // line and the sentence about what a purpose is not.
    expect(MAX_WORKSPACE_DESCRIPTION_BYTES).toBeLessThan(MAX_IDENTITY_BYTES)
  })

  it('fits every part at its cap inside the ceiling, so nothing has to give way today', () => {
    // A heading and a sentence beside each part, generously.
    const around = 600
    const issues = OPEN_ISSUES_SHOWN * (MAX_ISSUE_LINE_BYTES + 1) + MAX_ISSUE_CONTINUATION_BYTES
    expect(MAX_IDENTITY_BYTES + MAX_RULES_BYTES + issues + MAX_HOME_BYTES + around * 3).toBeLessThanOrEqual(
      MAX_INSTRUCTIONS_BYTES,
    )
  })
})

/**
 * The same, with the shared skills at their cap too (#213).
 *
 * Every other part at its cap leaves too little room for five skill lines
 * beside them, so this is the case where something gives way today: `Home`,
 * which is the one part a reader can fetch again whole. The skills and the
 * issues are kept, and so are identity and rules.
 */
describe('the largest payload, with shared skills listed', () => {
  const SKILLS = {
    rows: Array.from({ length: SKILLS_SHOWN }, (_, i) => ({
      pageId: `0000000${i}-1111-2222-3333-444444444444`,
      title: `Skill:${i}-${'技'.repeat(60)}`,
      snippet: `--- name: s${i} description: ${'説明🌸'.repeat(200)} ---`,
    })),
    cursor: CURSOR,
  }
  const rendered = renderInstructions({ identity: IDENTITY, issues: ISSUES, home: HOME, skills: SKILLS, now: NOW })
  const lines = rendered.split('\n').filter((line) => line.startsWith('- Skill:'))

  it('fits what a client will carry', () => {
    expect(bytes(rendered)).toBeLessThanOrEqual(MAX_INSTRUCTIONS_BYTES)
  })

  it('keeps every skill line inside its cap, every issue, and both continuations', () => {
    expect(lines).toHaveLength(SKILLS_SHOWN)
    for (const line of lines) {
      expect(bytes(line)).toBeLessThanOrEqual(MAX_SKILL_LINE_BYTES)
      expect(line).not.toContain('�')
    }
    for (const row of ISSUES.rows) expect(rendered).toContain(`#${row.issueNumber} `)
    expect(rendered).toContain(`list_pages({prefix: "Skill:", cursor: "${CURSOR}"})`)
    expect(rendered).toContain(`list_pages({list: "open_issues", cursor: "${CURSOR}"})`)
  })

  it('gives Home way first, and keeps identity and rules', () => {
    expect(rendered).toContain('read_page({title: "Home"})')
    expect(rendered).toContain('Never store credentials')
    for (const project of SCOPE) expect(rendered).toContain(project)
  })
})

/**
 * Skill rows given way to the budget while the listing had more (#213 review).
 *
 * The cursor leads past the five rows it came with, so a row dropped from
 * those is reached only by listing from the start. With the cursor offered
 * instead, the dropped ones would be skipped for good.
 */
describe('skill rows the budget dropped, with a cursor to the rest', () => {
  const SKILLS = {
    rows: Array.from({ length: SKILLS_SHOWN }, (_, i) => ({
      pageId: `p-row-${i}`,
      title: `Skill:row-${i}`,
      snippet: `--- name: row-${i} description: ${'Steps for a task done more than once. '.repeat(6)} ---`,
    })),
    cursor: CURSOR,
  }
  const parts = {
    identity: IDENTITY,
    issues: { rows: [], cursor: null },
    home: { content: 'Home' },
    skills: SKILLS,
    now: NOW,
  }
  const renderUnder = async (ceiling: number) => {
    vi.resetModules()
    vi.doMock('./constants', async (importOriginal) => ({
      ...(await importOriginal<typeof import('./constants')>()),
      MAX_INSTRUCTIONS_BYTES: ceiling,
    }))
    const { renderInstructions: render } = await import('./guidance')
    const rendered = render(parts)
    vi.doUnmock('./constants')
    vi.resetModules()
    return rendered
  }
  const skillLines = (text: string) => text.split('\n').filter((line) => line.startsWith('- Skill:'))

  it('offers the cursor when every row it came with is shown', () => {
    const whole = renderInstructions(parts)
    expect(skillLines(whole)).toHaveLength(SKILLS_SHOWN)
    expect(whole).toContain(`list_pages({prefix: "Skill:", cursor: "${CURSOR}"})`)
  })

  it('drops rows from the end, and then offers the listing from the start rather than the cursor past them', async () => {
    const whole = renderInstructions(parts)
    const ceiling = bytes(whole) - 300
    const rendered = await renderUnder(ceiling)
    expect(bytes(rendered)).toBeLessThanOrEqual(ceiling)

    const shown = skillLines(rendered)
    expect(shown.length).toBeGreaterThan(0)
    expect(shown.length).toBeLessThan(SKILLS_SHOWN)
    expect(shown[0]).toContain('Skill:row-0')
    expect(rendered).not.toContain(`Skill:row-${SKILLS_SHOWN - 1}`)

    expect(rendered).toContain('- … more: list_pages({prefix: "Skill:"})')
    // The cursor leads past the rows that were dropped: it is not offered for them.
    expect(rendered).not.toContain(CURSOR)
    // How skills grow is still said, and the rules are still whole.
    expect(rendered).toContain('worth keeping as a skill')
    expect(rendered).toContain('Never store credentials')
  })
})

/**
 * A workspace described before the limit existed.
 *
 * Nothing can be done to its scope that leaves it usable — half a list of
 * projects reads as a whole one — so it is not shown, and what it would have
 * decided is handed to a person. The wording has to be its own: the undescribed
 * wording tells a session to treat this as the only workspace it is on, which
 * with two connected files things in the wrong one.
 */
describe('a workspace whose description is over the limit', () => {
  const OVERSIZE = {
    ...IDENTITY,
    projectScope: Array.from({ length: MAX_PROJECT_SCOPE }, (_, i) => `${i}-${'長'.repeat(60)}`),
  }
  const rendered = renderInstructions({ identity: OVERSIZE, issues: ISSUES, home: HOME, now: NOW })
  const identity = identityBlockOf(rendered)

  it('is the state this is about', () => {
    expect(descriptionBytes(OVERSIZE)).toBeGreaterThan(MAX_WORKSPACE_DESCRIPTION_BYTES)
  })

  it('still says which workspace this is', () => {
    expect(identity).toContain(OVERSIZE.workspaceRef)
    expect(identity).toContain(LABEL)
    expect(identity).toContain('(project)')
  })

  it('says the scope is not shown, rather than showing part of it', () => {
    expect(identity).toContain('not shown')
    for (const project of OVERSIZE.projectScope) expect(identity).not.toContain(project)
  })

  it('closes what the scope would have decided, rather than only noting it', () => {
    expect(identity).toContain('do not decide from its scope')
    expect(identity).toContain('/admin/settings')
  })

  it('does not reuse the wording for a workspace nobody has described', () => {
    expect(identity).not.toContain('the only one you are connected to')
    expect(identity).not.toContain('has not been described yet')
  })

  it('is inside the budget, being smaller than the list it is standing in for', () => {
    expect(bytes(identity)).toBeLessThanOrEqual(MAX_IDENTITY_BYTES)
    expect(bytes(rendered)).toBeLessThanOrEqual(MAX_INSTRUCTIONS_BYTES)
  })
})

/**
 * What gives way when the whole does not fit.
 *
 * At today's caps it always fits — the test above holds that — so the order is
 * exercised under a ceiling made smaller than the parts, which is the day
 * somebody widens one of them. Home goes first, then issue rows from the end,
 * and neither the continuation nor identity and rules go at all.
 */
describe('a payload larger than the ceiling', () => {
  const renderUnder = async (ceiling: number) => {
    vi.resetModules()
    vi.doMock('./constants', async (importOriginal) => ({
      ...(await importOriginal<typeof import('./constants')>()),
      MAX_INSTRUCTIONS_BYTES: ceiling,
    }))
    const { renderInstructions: render } = await import('./guidance')
    const rendered = render({ identity: IDENTITY, issues: ISSUES, home: HOME, now: NOW })
    vi.doUnmock('./constants')
    vi.resetModules()
    return rendered
  }

  it('shortens Home before it drops an issue', async () => {
    const whole = renderInstructions({ identity: IDENTITY, issues: ISSUES, home: HOME, now: NOW })
    const rendered = await renderUnder(bytes(whole) - 1_000)
    expect(bytes(rendered)).toBeLessThanOrEqual(bytes(whole) - 1_000)
    for (const row of ISSUES.rows) expect(rendered).toContain(`#${row.issueNumber} `)
    expect(rendered).toContain('read_page({title: "Home"})')
  })

  it('then drops issue rows from the end, and keeps the continuation, identity and rules', async () => {
    const whole = renderInstructions({ identity: IDENTITY, issues: ISSUES, home: HOME, now: NOW })
    // Less than whole minus all of Home's body: Home has nothing left to give.
    const ceiling = bytes(whole) - MAX_HOME_BYTES - 600
    const rendered = await renderUnder(ceiling)
    expect(bytes(rendered)).toBeLessThanOrEqual(ceiling)
    expect(rendered).toContain(`#${ISSUES.rows[0]!.issueNumber} `)
    expect(rendered).not.toContain(`#${ISSUES.rows[OPEN_ISSUES_SHOWN - 1]!.issueNumber} `)
    expect(rendered).toContain(`cursor: "${CURSOR}"`)
    for (const project of SCOPE) expect(rendered).toContain(project)
    expect(rendered).toContain('Never store credentials')
    // Home is still named, and still says where the rest is.
    expect(rendered).toContain(HOME_DELIMITER)
    expect(rendered).toContain('read_page({title: "Home"})')
  })
})

/**
 * A skill whose title is as long as a title may be (#214 review).
 *
 * `MAX_NAME_BYTES` is more than a row holds, so the title shown is cut. The
 * row still carries what opens the page, and the cursor past it, which is
 * built from that title, is never offered cut short.
 */
describe('a skill titled at the name limit', () => {
  const WORKSPACE_ID = 'ws-default'
  const PAGE_ID = '01b56bd9-1472-4ee0-8169-236f48cd588e'
  const TITLE = `Skill:${'長'.repeat(Math.floor((MAX_NAME_BYTES - bytes('Skill:')) / 3))}`
  // What the title index hands back after the last row: the table key and the index key.
  const TITLE_CURSOR = sealCursor(IDENTITY.workspaceRef, {
    workspaceId: WORKSPACE_ID,
    pageId: PAGE_ID,
    titlePk: pageTitlePk(WORKSPACE_ID, 'document'),
    normalizedTitle: TITLE.toLowerCase(),
  })
  const rendered = renderInstructions({
    identity: IDENTITY,
    issues: { rows: [], cursor: null },
    home: { content: 'Home' },
    skills: { rows: [{ pageId: PAGE_ID, title: TITLE, snippet: '--- name: long description: Steps. ---' }], cursor: TITLE_CURSOR },
    now: NOW,
  })
  const line = rendered.split('\n').find((text) => text.startsWith('- Skill:'))!

  it('is a title the rest of the system would accept, and a cursor longer than its line allows', () => {
    expect(bytes(TITLE)).toBeLessThanOrEqual(MAX_NAME_BYTES)
    expect(bytes(TITLE)).toBeGreaterThan(MAX_NAME_BYTES - 4)
    expect(bytes(TITLE_CURSOR)).toBeGreaterThan(MAX_ISSUE_CONTINUATION_BYTES)
  })

  it('shows the title cut to its row, and the page id whole, so the row still opens the skill', () => {
    expect(bytes(line)).toBeLessThanOrEqual(MAX_SKILL_LINE_BYTES)
    expect(line).not.toContain(TITLE)
    expect(line).toContain(`(pageId: ${PAGE_ID})`)
    expect(line).not.toContain('�')
    expect(rendered).toContain('read_page({pageId})')
  })

  it('offers the listing from the start rather than a cursor cut short', () => {
    expect(rendered).toContain('- … more: list_pages({prefix: "Skill:"})')
    expect(rendered).not.toContain('cursor: "!')
  })
})

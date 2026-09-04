import { describe, expect, it } from 'vitest'

import {
  CAPTURE_MAX_TITLE_LENGTH,
  MAX_IDENTITY_BYTES,
  MAX_INSTRUCTIONS_BYTES,
  MAX_OWED_BYTES,
  MAX_OWED_CONTINUATION_BYTES,
  MAX_OWED_LINE_BYTES,
  MAX_WORKSPACE_DESCRIPTION_BYTES,
} from './constants'
import { MAX_PROJECT_SCOPE, descriptionBytes, validateWorkspaceDescription } from './decisions'
import { renderInstructions } from './guidance'

/**
 * What the largest input anybody may legitimately supply renders to.
 *
 * A budget written as a number is a wish. This builds the payload from the
 * limits every other part of the system enforces — a description at exactly
 * `MAX_WORKSPACE_DESCRIPTION_BYTES`, five owed rows per list with titles at the
 * cap, continuation lines carrying real cursors, guides and vocabulary — and
 * runs it through the renderer that a session actually gets.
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

/** A title as long as `capture` will take, in the script that costs most. */
const LONG_TITLE = `${'漢'.repeat(CAPTURE_MAX_TITLE_LENGTH - 1)}🌸`

/** A sealed cursor is base64 of a whole `ExclusiveStartKey`: a few hundred bytes. */
const CURSOR = `!${'QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo'.repeat(12)}`

const owedRows = (prefix: string) =>
  Array.from({ length: 5 }, (_, i) => `- [next] ${prefix}-${i} — ${LONG_TITLE} (due 2026-12-31)`)

const OWED = [
  {
    heading: 'Addressed to you',
    lines: owedRows('mine'),
    continuation: '- … more: list_tasks({mine: true, status: "next"}) or "waiting"',
  },
  {
    heading: 'Offered to agents — claim_task one of these before starting it',
    lines: owedRows('free'),
    continuation: `- … more: list_tasks({tags: ["context:agent"], status: "next", unheld: true, cursor: "${CURSOR}"})`,
  },
  {
    heading: 'Waiting to be sorted — longest first',
    lines: owedRows('inbox'),
    continuation: '- … more: list_tasks({status: "inbox"})',
  },
]

/** Guides at their cap, plus two full pages of recent rows and a vocabulary. */
const CONTEXT = [
  { heading: `Workspace guide: ${LONG_TITLE}`, lines: ['get_object: guide-workspace'] },
  { heading: `Your guide: ${LONG_TITLE}`, lines: ['get_object: guide-member-1'] },
  {
    heading: 'What you worked on recently',
    lines: Array.from({ length: 15 }, (_, i) => `- ${LONG_TITLE} [repo:example.com/acme/b topic:予算 ${i}]`),
  },
  {
    heading: 'What others changed recently',
    lines: Array.from({ length: 15 }, (_, i) => `- ${LONG_TITLE} [repo:example.com/acme/b topic:予算 ${i}]`),
  },
  {
    heading: 'Tags in use — prefer these over new ones',
    lines: Array.from({ length: 12 }, (_, n) =>
      `- ns${n}: ${Array.from({ length: 25 }, (_, i) => `ns${n}:とても長いタグの名前${i} (${i})`).join(', ')}`,
    ),
  },
]

const identityBlockOf = (rendered: string) => rendered.split('\n\n## ')[0]!

describe('the largest payload anybody may legitimately produce', () => {
  const rendered = renderInstructions({ identity: IDENTITY, owed: OWED, context: CONTEXT })

  it('is built from an input the rest of the system would actually accept', () => {
    // Otherwise this proves a budget against a workspace that could not exist.
    expect(descriptionBytes(IDENTITY)).toBeLessThanOrEqual(MAX_WORKSPACE_DESCRIPTION_BYTES)
    // And near it. A fixture that quietly shrank would keep passing while
    // proving the budget against a description nobody would ever write.
    expect(descriptionBytes(IDENTITY)).toBeGreaterThan(MAX_WORKSPACE_DESCRIPTION_BYTES - 80)
    expect(() =>
      validateWorkspaceDescription({ label: LABEL, purpose: 'project', projectScope: SCOPE }),
    ).not.toThrow()
    // And from something big enough to be worth asking about.
    expect(bytes([...OWED.flatMap((s) => s.lines), ...CONTEXT.flatMap((s) => s.lines)].join('\n')))
      .toBeGreaterThan(MAX_INSTRUCTIONS_BYTES)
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

  it('keeps every continuation line, cursor intact', () => {
    // What went is reachable only through these, so they outlive the rows.
    for (const section of OWED) expect(rendered).toContain(section.continuation)
  })

  it('cuts a long row without splitting a character', () => {
    const row = rendered.split('\n').find((line) => line.startsWith('- [next]'))!
    expect(bytes(row)).toBeLessThanOrEqual(MAX_OWED_LINE_BYTES)
    expect(row.endsWith('…')).toBe(true)
    // A surrogate half survives `Buffer.byteLength` and shows up here.
    expect(row).not.toContain('�')
    expect(Buffer.from(row, 'utf8').toString('utf8')).toBe(row)
  })

  it('gives back context rather than anything above it', () => {
    // The tail of context is what pays for the rest: the vocabulary first, then
    // recent activity. The guides are the last of it to go.
    expect(rendered).not.toContain('Tags in use')
  })
})

describe('the caps that make that arithmetic hold', () => {
  it('leaves a continuation line room for a real cursor', () => {
    expect(MAX_OWED_CONTINUATION_BYTES).toBeGreaterThan(bytes(CURSOR))
  })

  it('bounds a description tightly enough for the identity block it renders to', () => {
    // The gap is the fixed text around it: the heading, the ref, the readers
    // line and the sentence about what a purpose is not.
    expect(MAX_WORKSPACE_DESCRIPTION_BYTES).toBeLessThan(MAX_IDENTITY_BYTES)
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
  const rendered = renderInstructions({ identity: OVERSIZE, owed: OWED, context: CONTEXT })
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
    // Display alone leaves an agent to carry on placing things by a scope it
    // cannot read.
    expect(identity).toContain('do not decide from its scope')
    expect(identity).toContain('/admin/settings')
  })

  it('does not reuse the wording for a workspace nobody has described', () => {
    // That one says to treat this as the only workspace you are connected to.
    expect(identity).not.toContain('the only one you are connected to')
    expect(identity).not.toContain('has not been described yet')
  })

  it('is inside the budget, being smaller than the list it is standing in for', () => {
    expect(bytes(identity)).toBeLessThanOrEqual(MAX_IDENTITY_BYTES)
    expect(bytes(rendered)).toBeLessThanOrEqual(MAX_INSTRUCTIONS_BYTES)
  })
})

/**
 * More rows than the arithmetic was sized for.
 *
 * Five per list fits inside `MAX_OWED_BYTES` with room to spare, which is how
 * the budget was chosen — so the trimming below never runs on what `orient`
 * sends today. It runs the day somebody widens a list, and what it must not do
 * then is take the continuation lines with the rows: those are the only route
 * back to what was dropped.
 */
describe('an owed list longer than the budget holds', () => {
  const many = (prefix: string) =>
    Array.from({ length: 30 }, (_, i) => `- [next] ${prefix}-${i} — ${LONG_TITLE}`)
  const OVERLONG = OWED.map((section, i) => ({ ...section, lines: many(`s${i}`) }))
  const rendered = renderInstructions({ identity: IDENTITY, owed: OVERLONG, context: CONTEXT })
  const owedBlock = rendered.split('## What is owed here')[1]!.split('\n\n## ')[0]!

  it('is the state this is about', () => {
    expect(bytes(OVERLONG.flatMap((s) => s.lines).join('\n'))).toBeGreaterThan(MAX_OWED_BYTES)
  })

  it('trims the rows to the budget', () => {
    expect(bytes(`## What is owed here${owedBlock}`)).toBeLessThanOrEqual(MAX_OWED_BYTES)
  })

  it('keeps every continuation line, and every heading that owns one', () => {
    for (const section of OVERLONG) {
      expect(rendered).toContain(section.continuation)
      expect(rendered).toContain(section.heading)
    }
  })

  it('keeps the head of every list rather than emptying the last one', () => {
    // Each list is already in the order that puts its most valuable row first,
    // so the tail is what goes — and a turn each, so no list disappears while
    // another keeps everything.
    for (const section of [0, 1, 2]) {
      expect(rendered).toContain(`s${section}-0`)
      expect(rendered).not.toContain(`s${section}-29`)
    }
  })

  it('still keeps identity and rules whole', () => {
    const identity = identityBlockOf(rendered)
    for (const project of SCOPE) expect(identity).toContain(project)
    expect(rendered).toContain('Never store credentials')
    expect(bytes(rendered)).toBeLessThanOrEqual(MAX_INSTRUCTIONS_BYTES)
  })
})

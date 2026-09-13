import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

import { memberCountPhrase, membersContradictPurpose } from '../../amplify/shared/decisions'

/**
 * The settings screen's warning that the membership contradicts the purpose.
 *
 * The decision itself is `membersContradictPurpose`, tested where it lives.
 * What is here is the two things about it that are properties of the *screen*
 * and not of the function: that the warning is rendered where a reader will
 * meet it, and that it does not stop the save. Neither can be asked of the
 * function, and there is no DOM in this suite to ask them of a render — so they
 * are read out of the source, the way `purge-not-offered.test.ts` reads it for
 * the same reason: a route that could only be written in one place, asked of
 * that place because there is nothing else to ask. (Not the trick
 * `guidance.test.ts` plays — that one compares generated text against a
 * checked-in document, which is two artifacts agreeing, not a source read.)
 *
 * The one that matters is the second. A mismatch is fixed either by changing
 * the purpose or by removing somebody, this page can only do the first, and a
 * save refused because the purpose is wrong refuses the correction as reliably
 * as the mistake.
 */
const source = readFileSync(new URL('../app/admin/settings/page.tsx', import.meta.url), 'utf8')

describe('the warning the settings screen raises', () => {
  it('is rendered as an alert, the way the other two on this page are', () => {
    expect(source).toContain('const purposeContradicted = membersContradictPurpose(')
    // Between the flag and the alert, in the source, with nothing that could be
    // a different element in between — the flag has to reach a `role="alert"`.
    const at = source.indexOf('{purposeContradicted ? (')
    expect(at).toBeGreaterThan(-1)
    expect(source.slice(at, at + 120)).toContain('role="alert"')
  })

  it('does not stop the save', () => {
    // The submit is disabled by the size limit, which is a description that
    // cannot be shown at all, and by a request already in flight. A purpose the
    // membership contradicts is neither: it is a thing to tell somebody, and
    // this page is where they would come to correct it.
    const disabled = source.match(/<button type="submit" disabled=\{([^}]*)\}/)
    expect(disabled?.[1]).toBe('busy || overSize')
    expect(disabled?.[1]).not.toContain('purposeContradicted')
    // Nor by a refusal on the way in, which would be the same block one step
    // earlier.
    expect(source).not.toMatch(/if \(purposeContradicted\)/)
  })

  it('names the number it is warning about, rather than saying "several"', () => {
    expect(source).toContain('memberCountPhrase(identity?.members)')
  })
})

/**
 * What the screen would say, at the four states it can be in.
 *
 * Asked of the decision through the page's own call shape, because the page
 * passes the purpose *from the form* rather than the saved one — so the states
 * worth naming are the ones an admin passes through while choosing.
 */
describe('what an admin choosing a purpose is told', () => {
  it('warns when they pick "one person" for a workspace three people are in', () => {
    const members = { count: 3, complete: true }
    expect(membersContradictPurpose('personal', members)).toBe(true)
    expect(memberCountPhrase(members)).toBe('3 people')
  })

  it('warns on a floor of two, because two or more is still two or more', () => {
    expect(membersContradictPurpose('personal', { count: 2, complete: false })).toBe(true)
    expect(memberCountPhrase({ count: 2, complete: false })).toBe('at least 2 people')
  })

  it('stops warning the moment they pick something else, which is the fix', () => {
    expect(membersContradictPurpose('organization', { count: 3, complete: true })).toBe(false)
  })

  it('says nothing when the count is unknown', () => {
    // A count that failed is not a count of nobody, and a warning raised by a
    // failed query is one people learn to click past.
    expect(membersContradictPurpose('personal', undefined)).toBe(false)
    expect(memberCountPhrase(undefined)).toBeUndefined()
  })
})

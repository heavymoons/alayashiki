import { describe, expect, it } from 'vitest'

import { verifiedApplicant } from './applicant'

/**
 * The one question both doors into membership ask Cognito (#114), apart from
 * the request: confirmed, enabled, and an address the pool holds as verified.
 */
const user = (overrides: {
  status?: string
  enabled?: boolean
  verified?: string
  email?: string | null
  sub?: string | null
} = {}) => ({
  UserStatus: (overrides.status ?? 'CONFIRMED') as never,
  Enabled: overrides.enabled ?? true,
  UserAttributes: [
    ...(overrides.sub === null ? [] : [{ Name: 'sub', Value: overrides.sub ?? 'sub-1' }]),
    ...(overrides.email === null ? [] : [{ Name: 'email', Value: overrides.email ?? 'a@example.com' }]),
    { Name: 'email_verified', Value: overrides.verified ?? 'true' },
  ],
})

const refusal = (run: () => unknown): string => {
  try {
    run()
    return 'it was allowed'
  } catch (error) {
    return (error as Error).message
  }
}

describe('verifiedApplicant', () => {
  it('answers with the subject and the verified address', () => {
    expect(verifiedApplicant(user())).toEqual({ sub: 'sub-1', email: 'a@example.com' })
  })

  it('refuses a sign-up that has not confirmed its code', () => {
    expect(refusal(() => verifiedApplicant(user({ status: 'UNCONFIRMED' })))).toContain(
      'has not confirmed',
    )
    expect(refusal(() => verifiedApplicant(user({ status: 'FORCE_CHANGE_PASSWORD' })))).toContain(
      'has not confirmed',
    )
  })

  it('refuses a disabled user, and does not read an absent flag as disabled', () => {
    expect(refusal(() => verifiedApplicant(user({ enabled: false })))).toContain('disabled')
    expect(verifiedApplicant({ ...user(), Enabled: undefined })).toMatchObject({ sub: 'sub-1' })
  })

  it('refuses a confirmed user whose address is not verified, or who has none', () => {
    expect(refusal(() => verifiedApplicant(user({ verified: 'false' })))).toContain('not verified')
    expect(refusal(() => verifiedApplicant(user({ email: null })))).toContain('not verified')
  })

  it('refuses a user returned without a subject', () => {
    expect(refusal(() => verifiedApplicant(user({ sub: null })))).toContain('without a subject')
  })
})

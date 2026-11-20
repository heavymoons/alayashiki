import { describe, expect, it } from 'vitest'

import { STRINGS } from './i18n'
import {
  afterClaim,
  afterConfirm,
  afterSignInFailure,
  afterSignUp,
  claimOutcome,
  noMembershipMessage,
  withAddress,
} from './sign-up-flow'

const named = (name: string) => Object.assign(new Error('x'), { name })

describe('after registering', () => {
  it('asks for the mailed code when Cognito wants one', () => {
    expect(afterSignUp('CONFIRM_SIGN_UP')).toBe('confirm')
  })

  it('signs in when nothing is left to confirm', () => {
    expect(afterSignUp('DONE')).toBe('signIn')
    expect(afterSignUp(undefined)).toBe('signIn')
  })
})

describe('after a sign-in fails', () => {
  it('sends an unconfirmed account to the code step', () => {
    expect(afterSignInFailure(named('UserNotConfirmedException'))).toBe('confirm')
  })

  it('shows anything else as an error', () => {
    expect(afterSignInFailure(named('NotAuthorizedException'))).toBe('error')
    expect(afterSignInFailure(new Error('boom'))).toBe('error')
    expect(afterSignInFailure({ name: 'UserNotConfirmedException' })).toBe('error')
    expect(afterSignInFailure(undefined)).toBe('error')
  })
})

describe('after the code is confirmed', () => {
  it('signs in with the password still held', () => {
    expect(afterConfirm('secret')).toBe('signIn')
  })

  it('goes back to sign-in without one', () => {
    expect(afterConfirm('')).toBe('backToSignIn')
  })
})

describe('what claimWorkspace answered', () => {
  it('reads a bare outcome or one in an outcome field', () => {
    expect(claimOutcome('admin')).toBe('admin')
    expect(claimOutcome('member')).toBe('member')
    expect(claimOutcome({ outcome: 'waiting' })).toBe('waiting')
  })

  it('names nothing else', () => {
    expect(claimOutcome('owner')).toBeNull()
    expect(claimOutcome({ outcome: 1 })).toBeNull()
    expect(claimOutcome(null)).toBeNull()
    expect(claimOutcome(undefined)).toBeNull()
  })

  it('reloads the viewer once a Member row exists, and waits otherwise', () => {
    expect(afterClaim('admin')).toBe('reloadViewer')
    expect(afterClaim('member')).toBe('reloadViewer')
    expect(afterClaim('waiting')).toBe('waiting')
    expect(afterClaim(null)).toBe('unknown')
  })
})

describe('what a signed-in person with no membership reads', () => {
  it('is told to verify an unverified address first, waiting or not', () => {
    expect(noMembershipMessage(false, true)).toBe('auth.waitingUnverified')
    expect(noMembershipMessage(false, false)).toBe('auth.waitingUnverified')
  })

  it('is told an administrator has to approve them when waiting', () => {
    expect(noMembershipMessage(true, true)).toBe('auth.waiting')
    expect(noMembershipMessage(null, true)).toBe('auth.waiting')
  })

  it('is told only that they are not a member otherwise', () => {
    expect(noMembershipMessage(true, false)).toBe('common.notMember')
    expect(noMembershipMessage(null, false)).toBe('common.notMember')
  })
})

describe('the auth.* and account.verify* messages', () => {
  const table = STRINGS as Record<'en' | 'ja', Record<string, string>>
  const ours = (key: string) => key.startsWith('auth.') || key.startsWith('account.verif')

  it('are present and non-empty in both languages', () => {
    const en = Object.keys(STRINGS.en).filter(ours)
    expect(en.length).toBeGreaterThan(0)
    for (const key of en) {
      expect(table.en[key]?.trim(), `en ${key}`).toBeTruthy()
      expect(table.ja[key]?.trim(), `ja ${key}`).toBeTruthy()
    }
    expect(Object.keys(STRINGS.ja).filter(ours).sort()).toEqual([...en].sort())
  })

  it('keep the {address} placeholder, in both languages', () => {
    for (const key of ['auth.confirmLead', 'auth.resent']) {
      expect(table.en[key]).toContain('{address}')
      expect(table.ja[key]).toContain('{address}')
    }
  })

  it('put the address in as typed', () => {
    expect(withAddress('Sent to {address}.', 'x$&y@example.com')).toBe('Sent to x$&y@example.com.')
  })
})

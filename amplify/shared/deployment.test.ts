import { describe, expect, it } from 'vitest'

import { amplifyBranchDomain, relyingPartyId } from './deployment'

describe('amplifyBranchDomain', () => {
  it('composes the domain Amplify serves a branch from', () => {
    expect(amplifyBranchDomain({ AWS_APP_ID: 'd1abc', AWS_BRANCH: 'main' })).toBe(
      'main.d1abc.amplifyapp.com',
    )
  })

  it('guesses a subdomain for a branch name that cannot be one', () => {
    // Amplify's real prefix comes from the branch's displayName, which the
    // build does not publish. This is the guess; the settings page is what
    // catches it being wrong, while correcting it is still free.
    expect(amplifyBranchDomain({ AWS_APP_ID: 'd1abc', AWS_BRANCH: 'feature/Thing' })).toBe(
      'feature-thing.d1abc.amplifyapp.com',
    )
  })

  it('is absent outside an Amplify build', () => {
    expect(amplifyBranchDomain({})).toBeUndefined()
    expect(amplifyBranchDomain({ AWS_APP_ID: 'd1abc' })).toBeUndefined()
    expect(amplifyBranchDomain({ AWS_BRANCH: '' })).toBeUndefined()
  })
})

describe('relyingPartyId', () => {
  it('falls back to localhost for a sandbox', () => {
    expect(relyingPartyId({})).toBe('localhost')
  })

  it('uses the branch domain when Amplify is building', () => {
    expect(relyingPartyId({ AWS_APP_ID: 'd1abc', AWS_BRANCH: 'main' })).toBe(
      'main.d1abc.amplifyapp.com',
    )
  })

  it('lets a custom domain override it', () => {
    expect(
      relyingPartyId({
        ALAYASHIKI_WEBAUTHN_RP_ID: 'alayashiki.example.com',
        AWS_APP_ID: 'd1abc',
        AWS_BRANCH: 'main',
      }),
    ).toBe('alayashiki.example.com')
  })

  it('ignores an override that is only whitespace', () => {
    // An empty Amplify environment variable is easy to create by accident, and
    // binding every passkey to "" rather than the real domain is not a failure
    // anybody would diagnose quickly.
    expect(relyingPartyId({ ALAYASHIKI_WEBAUTHN_RP_ID: '   ', AWS_APP_ID: 'd', AWS_BRANCH: 'main' })).toBe(
      'main.d.amplifyapp.com',
    )
  })
})

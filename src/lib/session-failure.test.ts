import { describe, expect, it } from 'vitest'

import { sessionFailureKind } from './session-failure'

const named = (name: string, message = '') => Object.assign(new Error(message), { name })

describe('what a failed session check is logged as', () => {
  it('names the kinds the gate can tell apart', () => {
    expect(sessionFailureKind(named('TooManyRequestsException'))).toBe('throttled')
    expect(sessionFailureKind(named('NotAuthorizedException'))).toBe('notAuthorized')
    expect(sessionFailureKind(named('RefreshTokenReuseException'))).toBe('notAuthorized')
    expect(sessionFailureKind(named('NetworkError'))).toBe('network')
    expect(sessionFailureKind(named('InternalErrorException'))).toBe('service')
  })

  it('answers other for anything else, and never with the error itself', () => {
    expect(sessionFailureKind(named('SomethingNew', 'token=abc'))).toBe('other')
    expect(sessionFailureKind(new Error('https://example.com/?code=abc'))).toBe('other')
    expect(sessionFailureKind('a string with a token in it')).toBe('other')
    expect(sessionFailureKind(undefined)).toBe('other')
    expect(sessionFailureKind({ name: 'NotAuthorizedException' })).toBe('other')
  })
})

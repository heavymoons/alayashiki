/**
 * What the gate may say about a session check that failed (#200 review).
 *
 * Only one of a few fixed words, chosen by the error's name. Never the message,
 * never `String(cause)`, never the name itself: an error from the auth library
 * or the network can carry a token, a cookie or a URL in any of those, and a
 * log is read by more people, for longer, than a request is. A name that is not
 * one of these is `other` — which is still enough to know a check failed, and to
 * go and reproduce it.
 *
 * The names are the ones Cognito and the SDK give, matched by prefix as the
 * token orchestrator matches them (`TokenOrchestrator.isAuthenticationError`).
 */
export type SessionFailureKind = 'throttled' | 'notAuthorized' | 'network' | 'service' | 'other'

const KINDS: readonly (readonly [SessionFailureKind, readonly string[]])[] = [
  ['throttled', ['TooManyRequestsException', 'LimitExceededException', 'ThrottlingException']],
  [
    'notAuthorized',
    [
      'NotAuthorizedException',
      'TokenRevokedException',
      'RefreshTokenReuseException',
      'UserNotFoundException',
      'UserNotConfirmedException',
      'PasswordResetRequiredException',
    ],
  ],
  ['network', ['NetworkError', 'TimeoutError', 'AbortError']],
  ['service', ['InternalErrorException', 'InternalServerError', 'ServiceUnavailable']],
]

export const sessionFailureKind = (cause: unknown): SessionFailureKind => {
  const name = cause instanceof Error && typeof cause.name === 'string' ? cause.name : ''
  for (const [kind, names] of KINDS) {
    if (names.some((known) => name.startsWith(known))) return kind
  }
  return 'other'
}

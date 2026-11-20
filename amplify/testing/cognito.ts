/**
 * A user pool for the integration tests, which DynamoDB Local does not stand in
 * for (#114).
 *
 * Handed to `vi.mock('@aws-sdk/client-cognito-identity-provider', ...)` as the
 * module, so the handlers' own code runs against it:
 *
 *   vi.mock('@aws-sdk/client-cognito-identity-provider', async () =>
 *     (await import('../../testing/cognito')).cognitoModule)
 *
 * It answers the three calls the handlers make — `AdminGetUser`, `ListUsers`
 * and `AdminDisableUser` — from `pool.users`, and records every call in
 * `pool.sent`. What it is not is Cognito: the statuses, attributes and filter
 * syntax are restated from the API reference, and whether a real pool answers
 * the same way is a deploy check, not something these tests show.
 */
export type FakeUser = {
  username: string
  sub: string
  email: string
  emailVerified: boolean
  /** Cognito's `UserStatus`: `CONFIRMED`, `UNCONFIRMED`, `FORCE_CHANGE_PASSWORD`, … */
  status: string
  enabled: boolean
  createdAt: Date
}

type Input = Record<string, unknown>

export const pool = {
  users: new Map<string, FakeUser>(),
  sent: [] as { command: string; input: Input }[],
  /** Replaces the default `ListUsers` answer, for a test about paging. */
  listUsers: undefined as undefined | ((input: Input) => Record<string, unknown>),

  reset(): void {
    this.users.clear()
    this.sent.length = 0
    this.listUsers = undefined
  },

  /**
   * A user who signed up. By default confirmed, enabled and verified, with
   * the user name as the subject — which is how a pool that signs in by email
   * names its users.
   */
  add(username: string, overrides: Partial<Omit<FakeUser, 'username'>> = {}): FakeUser {
    const user: FakeUser = {
      username,
      sub: username,
      email: `${username}@example.com`,
      emailVerified: true,
      status: 'CONFIRMED',
      enabled: true,
      createdAt: new Date('2026-09-01T00:00:00.000Z'),
      ...overrides,
    }
    this.users.set(username, user)
    return user
  },
}

const attributes = (user: FakeUser) => [
  { Name: 'sub', Value: user.sub },
  { Name: 'email', Value: user.email },
  { Name: 'email_verified', Value: String(user.emailVerified) },
]

/** A user as `ListUsers` reports one. */
export const listed = (user: FakeUser) => ({
  Username: user.username,
  Attributes: attributes(user),
  UserCreateDate: user.createdAt,
  UserStatus: user.status,
  Enabled: user.enabled,
})

class Call {
  readonly kind: string = 'Unknown'
  constructor(readonly input: Input) {}
}
class AdminGetUserCommand extends Call {
  override readonly kind = 'AdminGetUser'
}
class AdminDisableUserCommand extends Call {
  override readonly kind = 'AdminDisableUser'
}
class ListUsersCommand extends Call {
  override readonly kind = 'ListUsers'
}

class UserNotFoundException extends Error {
  override readonly name = 'UserNotFoundException'
}

class CognitoIdentityProviderClient {
  async send(command: Call): Promise<Record<string, unknown>> {
    pool.sent.push({ command: command.kind, input: command.input })
    const user = pool.users.get(String(command.input.Username))
    switch (command.kind) {
      case 'AdminGetUser':
        if (!user) throw new UserNotFoundException('User does not exist.')
        return {
          Username: user.username,
          UserAttributes: attributes(user),
          UserCreateDate: user.createdAt,
          UserStatus: user.status,
          Enabled: user.enabled,
        }
      case 'AdminDisableUser':
        if (user) user.enabled = false
        return {}
      case 'ListUsers': {
        if (pool.listUsers) return pool.listUsers(command.input)
        const status = /cognito:user_status = "(\w+)"/.exec(String(command.input.Filter ?? ''))?.[1]
        return {
          Users: [...pool.users.values()]
            .filter((candidate) => !status || candidate.status === status)
            .map(listed),
        }
      }
      default:
        throw new Error(`the fake pool does not answer ${command.kind}`)
    }
  }
}

export const cognitoModule = {
  CognitoIdentityProviderClient,
  AdminGetUserCommand,
  AdminDisableUserCommand,
  ListUsersCommand,
  UserNotFoundException,
}

/**
 * What Cognito says about someone asking to be let in (#114).
 *
 * Both doors into membership — `claimWorkspace` for the first administrator,
 * `approveMember` for everyone after — ask Cognito the same question, and ask
 * the pool rather than the token: a token's `email_verified` claim is what the
 * pool said when it was issued, and an ID token is the caller's to present.
 * `AdminGetUser` is what the pool says now.
 *
 * What it proves is narrow: the person confirmed the code Cognito mailed, so
 * they receive mail at that address. Not who they are.
 */
import { AdminGetUserCommand } from '@aws-sdk/client-cognito-identity-provider'
import type {
  AdminGetUserCommandOutput,
  CognitoIdentityProviderClient,
} from '@aws-sdk/client-cognito-identity-provider'

/** A user the pool holds as confirmed, enabled and verified. */
export type VerifiedApplicant = { sub: string; email: string }

type PoolUser = Pick<AdminGetUserCommandOutput, 'UserStatus' | 'Enabled' | 'UserAttributes'>

const attribute = (user: PoolUser, name: string): string | undefined =>
  user.UserAttributes?.find((entry) => entry.Name === name)?.Value ?? undefined

/**
 * The decision, apart from the request, so it can be asked directly.
 *
 * Refuses with a sentence an administrator can act on. `Enabled` is refused
 * only when it is `false`; an absent field is not read as disabled.
 */
export const verifiedApplicant = (user: PoolUser): VerifiedApplicant => {
  if (user.UserStatus !== 'CONFIRMED') {
    throw new Error(
      `this person has not confirmed the code mailed to them (Cognito status ${String(user.UserStatus)})`,
    )
  }
  if (user.Enabled === false) throw new Error('this person’s sign-in is disabled')
  const sub = attribute(user, 'sub')
  if (!sub) throw new Error('Cognito returned this person without a subject')
  const email = attribute(user, 'email')
  if (!email || attribute(user, 'email_verified') !== 'true') {
    throw new Error('this person’s address is not verified')
  }
  return { sub, email }
}

/**
 * `AdminGetUser`, then the decision. A user the pool does not hold is refused
 * in the same words whether they never existed or were deleted.
 */
export const readApplicant = async (
  cognito: CognitoIdentityProviderClient,
  username: string,
): Promise<VerifiedApplicant> => {
  const userPoolId = process.env.USER_POOL_ID
  if (!userPoolId) throw new Error('USER_POOL_ID is not set')
  let user: PoolUser
  try {
    user = await cognito.send(new AdminGetUserCommand({ UserPoolId: userPoolId, Username: username }))
  } catch (error) {
    if (error instanceof Error && error.name === 'UserNotFoundException') {
      throw new Error('no such sign-up')
    }
    throw error
  }
  return verifiedApplicant(user)
}

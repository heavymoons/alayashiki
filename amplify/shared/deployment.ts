/**
 * Where this deployment is served from, worked out rather than configured.
 */

/**
 * The domain Amplify gives a branch, from the build environment.
 *
 * `AWS_APP_ID` and `AWS_BRANCH` are set in an Amplify build and absent
 * everywhere else, so a sandbox on a laptop gets `undefined` and falls back to
 * `localhost` — which is what a sandbox wants.
 *
 * The subdomain is the branch name lowercased with anything outside
 * `[a-z0-9-]` replaced, which is how Amplify forms it: `feature/x` is served
 * from `feature-x.<appId>.amplifyapp.com`.
 */
/** Only the three names read here; `process.env` satisfies it. */
export type DeploymentEnv = Record<string, string | undefined>

export const amplifyBranchDomain = (env: DeploymentEnv): string | undefined => {
  const appId = env.AWS_APP_ID?.trim()
  const branch = env.AWS_BRANCH?.trim()
  if (!appId || !branch) return undefined

  const subdomain = branch.toLowerCase().replace(/[^a-z0-9-]/g, '-')
  if (subdomain === '') return undefined
  return `${subdomain}.${appId}.amplifyapp.com`
}

/**
 * The relying party a passkey is bound to.
 *
 * Derived, because an owner who has to set this by hand and does not will
 * register passkeys against `localhost` and find they do not work — and will
 * find it at sign-in, not at deploy.
 *
 * **Changing it invalidates every passkey already registered.** A passkey is
 * bound to the relying party it was created under, so an owner who attaches a
 * custom domain later must set the override *before* anyone registers one, not
 * after. That is a one-way door, and the reason the override exists at all.
 */
export const relyingPartyId = (env: DeploymentEnv): string => env.ALAYASHIKI_WEBAUTHN_RP_ID?.trim() || amplifyBranchDomain(env) || 'localhost'

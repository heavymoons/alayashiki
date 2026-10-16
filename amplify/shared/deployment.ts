/**
 * Where this deployment is served from, worked out rather than configured.
 */

/**
 * The domain Amplify *probably* gives a branch, from the build environment.
 *
 * `AWS_APP_ID` and `AWS_BRANCH` are set in an Amplify build and absent
 * everywhere else, so a sandbox on a laptop gets `undefined` and falls back to
 * `localhost` — which is what a sandbox wants.
 *
 * **This is a guess, not a fact.** The subdomain of Amplify's default domain
 * comes from the branch's `displayName`, which starts out as the branch name
 * and can be changed with `UpdateBranch`; the build only publishes the branch
 * name. So a branch called `main` whose display name is `production` is served
 * from `production.<appId>...` while this returns `main.<appId>...`. The
 * lowercasing and the substitution of anything outside `[a-z0-9-]` are the
 * same kind of guess.
 *
 * It is a safe guess only because a wrong one is visible before it can cost
 * anything: `/admin/settings` reports the value in use and says when the site
 * is served from somewhere else, and a relying party is cheap to correct until
 * the first passkey exists. It is not cheap afterwards — see `relyingPartyId`.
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
 * Derived rather than demanded, because an owner who must set this by hand and
 * does not will register passkeys against `localhost` and discover it at
 * sign-in rather than at deploy.
 *
 * **Changing it on a deployment that exists does not work.** Not "invalidates
 * the passkeys" — the deploy itself fails: Cognito refuses the user pool update
 * and CloudFormation reports `User pool attributes cannot be changed after a
 * user pool has been created`, with pool recreation, and the loss of every
 * account, as the only way forward. Observed, not inferred.
 *
 * So this is settled before the first deploy of a real deployment or not at
 * all, which is why the override exists and why SETUP puts it first.
 */
export const relyingPartyId = (env: DeploymentEnv): string => env.ALAYASHIKI_WEBAUTHN_RP_ID?.trim() || amplifyBranchDomain(env) || 'localhost'

/**
 * Where an alarm about this deployment is sent, if anywhere.
 *
 * Read from the environment for the reason the relying party is: an address is
 * one owner's, and a tracked one would mail every deployment made from a copy
 * of this repository to whoever wrote it down. It is the only way this value
 * can be set, and it is set in the Amplify console beside the other one.
 *
 * **Absent is a supported answer, not a misconfiguration.** The alarms are
 * created either way; without this there is no topic for them to notify, so
 * they go red in the CloudWatch console and nothing is mailed. An owner who
 * would rather look than be told is making a choice, and the alarms are still
 * worth having for them — a deployment that only alarms when somebody has
 * filled in an address is one that usually does not alarm.
 *
 * Whitespace is nothing. An empty Amplify variable is easy to create by
 * accident, and `"   "` reaches SNS as a subscription that can never be
 * confirmed — a topic with an endpoint that looks configured and never
 * delivers, which is worse than no topic at all.
 */
export const alarmEmail = (env: DeploymentEnv): string | undefined =>
  env.ALAYASHIKI_ALARM_EMAIL?.trim() || undefined

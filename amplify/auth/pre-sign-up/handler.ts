import { getAmplifyDataClientConfig } from '@aws-amplify/backend/function/runtime'
import { Amplify } from 'aws-amplify'
import { generateClient } from 'aws-amplify/data'
import type { PreSignUpTriggerHandler } from 'aws-lambda'

import type { Schema } from '../../data/resource'

/**
 * The trigger holds no CloudFormation reference to anything in the data stack.
 *
 * Its endpoint arrives at runtime from SSM, which is what keeps the auth stack
 * from depending on the data stack — the data stack already depends on auth for
 * the user pool it authorizes against, and the two together would be a cycle.
 */
const { resourceConfig, libraryOptions } = await getAmplifyDataClientConfig(
  process.env as unknown as Parameters<typeof getAmplifyDataClientConfig>[0],
)
Amplify.configure(resourceConfig, libraryOptions)
const client = generateClient<Schema>({ authMode: 'iam' })

/**
 * The first registration is claimed, not observed. This trigger's decision *is*
 * the outcome of that conditional write.
 *
 * Every later sign-up fails the claim and stays `UNCONFIRMED` — it receives no
 * token at all, so no gap in an authorization rule can let it through. An admin
 * approves it with `AdminConfirmSignUp`.
 */
export const handler: PreSignUpTriggerHandler = async (event) => {
  const { data, errors } = await client.mutations.claimBootstrap({ userName: event.userName })

  // AppSync reports failures in `errors` rather than throwing, so a missed check
  // here would auto-confirm everyone.
  if (errors?.length) {
    console.error(
      JSON.stringify({ event: 'bootstrap.claim.error', userName: event.userName, errors }),
    )
    throw new Error('claimBootstrap failed')
  }

  const outcome = data?.outcome
  if (outcome !== 'reserved') {
    // `outcome` is logged as a string so an unexpected shape shows up here
    // rather than disappearing: JSON.stringify drops undefined values, and the
    // first version of this code lost exactly that clue.
    console.log(
      JSON.stringify({
        event: 'bootstrap.claim.declined',
        userName: event.userName,
        outcome: String(outcome),
      }),
    )
    return event
  }

  event.response.autoConfirmUser = true
  event.response.autoVerifyEmail = true
  return event
}

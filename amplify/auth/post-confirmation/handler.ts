import { getAmplifyDataClientConfig } from '@aws-amplify/backend/function/runtime'
import { Amplify } from 'aws-amplify'
import { generateClient } from 'aws-amplify/data'
import type { PostConfirmationTriggerHandler } from 'aws-lambda'

import type { Schema } from '../../data/resource'

/** As in pre sign-up: the endpoint comes from SSM at runtime, never from a stack reference. */
const { resourceConfig, libraryOptions } = await getAmplifyDataClientConfig(
  process.env as unknown as Parameters<typeof getAmplifyDataClientConfig>[0],
)
Amplify.configure(resourceConfig, libraryOptions)
const client = generateClient<Schema>({ authMode: 'iam' })

const failed = (errors: unknown[] | undefined): boolean => Array.isArray(errors) && errors.length > 0

/**
 * Creates the workspace and its first admin, or the `Member` row for someone an
 * admin has just approved.
 *
 * This must be idempotent: Cognito also fires it for `ConfirmForgotPassword`,
 * so a password reset must not duplicate a `Member` or re-assign a role. The
 * member id is derived from the Cognito subject rather than generated, and
 * every write behind these mutations is conditional.
 */
export const handler: PostConfirmationTriggerHandler = async (event) => {
  // A password reset confirms an already-confirmed user. Nothing about
  // membership changes, so the trigger does nothing at all.
  if (event.triggerSource === 'PostConfirmation_ConfirmForgotPassword') {
    console.log(
      JSON.stringify({ event: 'membership.skip', reason: 'forgot-password', userName: event.userName }),
    )
    return event
  }

  const memberId = event.request.userAttributes.sub
  if (!memberId) throw new Error('post confirmation event carries no subject')
  const email = event.request.userAttributes.email

  // Try the bootstrap first. Its conditions decide the outcome: they hold only
  // for the sign-up that actually holds a live reservation, so a stale or
  // foreign confirmation cannot consume somebody else's claim.
  const completed = await client.mutations.completeBootstrap({
    userName: event.userName,
    memberId,
    email,
  })
  if (failed(completed.errors)) {
    console.error(
      JSON.stringify({ event: 'bootstrap.complete.error', userName: event.userName, errors: completed.errors }),
    )
    throw new Error('completeBootstrap failed')
  }

  const outcome = completed.data?.outcome
  if (outcome === 'completed') {
    console.log(JSON.stringify({ event: 'bootstrap.completed', userName: event.userName, memberId }))
    return event
  }

  // Not the bootstrap: an admin approved this person, so they get an ordinary
  // member row — conditioned on the workspace existing, so a confirmation that
  // matches nothing creates nothing and reaches nothing.
  const created = await client.mutations.createApprovedMember({
    memberId,
    email,
    // Cognito's own user name. The administrator's approval is recorded against
    // it, and the write below consumes that approval — so a confirmation nobody
    // approved creates nothing.
    userName: event.userName,
  })
  if (failed(created.errors)) {
    console.error(
      JSON.stringify({ event: 'membership.create.error', memberId, errors: created.errors }),
    )
    throw new Error('createApprovedMember failed')
  }

  console.log(
    JSON.stringify({
      event: 'membership.settled',
      memberId,
      outcome: String(created.data?.outcome),
    }),
  )
  return event
}

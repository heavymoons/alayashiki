/**
 * The data API operations each Cognito trigger calls, and nothing more (#140).
 *
 * `allow.resource(trigger).to(['mutate'])` in the schema is what gives a
 * trigger the environment and the model introspection it needs to build a data
 * client, and its IAM grant is the whole `Mutation` type: every mutation of the
 * API, `writePage` and `describeWorkspace` among them, any of which accepts an
 * `actorId` from an IAM caller. `backend.ts` narrows that to these fields with
 * an explicit deny on everything else, so a trigger can only do what it was
 * written to do.
 *
 * A test reads the triggers' handlers and holds this list to the calls they
 * make, so a new call fails a test rather than failing a sign-up.
 */
export const TRIGGER_MUTATIONS = {
  preSignUp: ['claimBootstrap'],
  postConfirmation: ['completeBootstrap', 'createApprovedMember'],
} as const satisfies Record<string, readonly string[]>

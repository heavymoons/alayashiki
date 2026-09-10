/**
 * The decisions the purge action makes, separated from the screen.
 *
 * Two of them, and both are worth having outside the component: who is offered
 * the one operation in this system that destroys something, and which of the
 * four refusals came back when the server said no. Neither touches the network
 * or the DOM, which is what lets a test ask them without a browser.
 *
 * Neither is the authority. The server decides both — it reads
 * `Object.createdByActorId` and the role, and it is the only thing that knows
 * whether this deployment's gates are open. What is here exists so that a
 * button that would certainly be refused is not offered, and so that a refusal
 * arrives as the thing it is rather than as "the operation failed".
 */

/** Whoever is asking, as the `Member` row states them. */
export type PurgeViewer = { memberId: string; role: string } | null | undefined

/**
 * Whether the detail on screen is showing the thing that was just destroyed.
 *
 * **This is identity, and it is deliberately not the rule beside it.** The
 * other answers a purge comes back with are held to the selection episode they
 * were asked from — `applies`, in `uploads.ts`, which is what stops one file's
 * refusal being rendered as another's. Closing the detail cannot use that
 * comparison, because re-clicking the same row starts a new episode while
 * leaving the reader looking at the same file: the episode has changed and the
 * subject has not.
 *
 * The two costs are why they differ. A late answer applied to the wrong
 * selection tells the reader something untrue and is dropped. A pane left open
 * on a file that has just left the listing offers a *Destroy the content*
 * button for something that no longer exists — so a purge invalidates the
 * object, not the moment somebody clicked it, and what closes the pane has to
 * ask about the object.
 *
 * `showing` is null when no detail is open, which is not the destroyed thing
 * and so is not a pane to close.
 */
export const showsWhatWasDestroyed = (
  destroyedObjectId: string,
  showing: string | null | undefined,
): boolean => Boolean(showing) && showing === destroyedObjectId

/**
 * Whether to offer this person the destruction of this object.
 *
 * The canon's two axes, in the order the canon puts them: whoever placed the
 * thing, or an admin. Not the role alone — "any admin can destroy anybody's
 * file" is a different product from "each person can destroy their own
 * mistake", and the common case is the person who pasted a secret a minute
 * ago. Not the creator alone either, because the creator may have left.
 *
 * `kind` is checked because purge is refused for anything but a file: the
 * resolver says so, and a directory offering a button that will be refused
 * would say this system destroys things it does not destroy.
 *
 * A missing `createdByActorId` is not a match. That is the same answer the
 * server gives — it compares the field against the caller, and an absent field
 * equals nobody — so an admin still sees the action and nobody else does.
 */
export const purgeOffered = (args: {
  kind: string
  createdByActorId?: string | null
  viewer: PurgeViewer
}): boolean => {
  if (args.kind !== 'file') return false
  const { viewer } = args
  if (!viewer) return false
  if (viewer.role === 'admin') return true
  return Boolean(args.createdByActorId) && args.createdByActorId === viewer.memberId
}

/**
 * Which refusal this is, and what the person in front of it should do.
 *
 * Four of them are distinguishable and each means something different, so each
 * gets its own words. Flattening them into "the operation failed" would leave
 * the two that are about the deployment — a switch an administrator moves, and
 * a backfill somebody has to run — looking exactly like the one that is about
 * this file and this moment, which is fixed by asking again.
 *
 * Matched on the server's own wording rather than on a code, because there is
 * no code: the resolver throws, and AppSync hands the message through. The
 * `reason` in its log (`not-enabled`, `backfill-unsettled`) names the same two
 * gates, and these patterns are the client-side reading of them.
 *
 * Anything unrecognised is `other` and carries no guidance. Inventing advice
 * for a failure this does not recognise is how a screen tells somebody to
 * retry a thing that will never work.
 */
export type PurgeRefusalKind =
  | 'notEnabled'
  | 'backfillUnsettled'
  | 'conflict'
  | 'notAllowed'
  | 'other'

export type PurgeRefusal = {
  kind: PurgeRefusalKind
  /** What the server said, kept verbatim. */
  message: string
  /** What this screen adds about what to do, or nothing when it does not know. */
  guidance: string | null
}

/**
 * What each refusal means for somebody who has just tried to destroy a file.
 *
 * Every one of them says whether anything was destroyed, because that is the
 * question a person asks first and none of the server's messages answer it.
 * All four are refusals *before* the transaction, so the answer is always no —
 * and saying so is what stops somebody assuming a half-purge and going looking
 * for the wreckage.
 */
const GUIDANCE: Record<Exclude<PurgeRefusalKind, 'other'>, string> = {
  notEnabled:
    'Nothing was destroyed. This deployment is not carrying out purges: the switch that says a' +
    ' worker can finish one is off, and a request without that worker would make the content' +
    ' unreachable while leaving every byte of it in storage for ever. An administrator turns it' +
    ' on once the worker is deployed.',
  backfillUnsettled:
    'Nothing was destroyed. This deployment has not finished — or has not yet settled after —' +
    ' the backfill that gives every stored file a row naming its bytes. Without those rows a' +
    ' purge would walk the list, find nothing, and report success with every version still in' +
    ' storage. Run the backfill until it answers complete, leave it a day, and ask again.',
  conflict:
    'Nothing was destroyed. Somebody wrote to this file while the purge was being prepared, so' +
    ' the request was refused rather than destroying a version it had not read. Ask again: the' +
    ' next attempt reads the file as it now is.',
  notAllowed:
    'Nothing was destroyed. A purge is for whoever placed the file or for an administrator, and' +
    ' only for a person signed in here — an agent is refused even when the key it carries' +
    ' belongs to one of them.',
}

export const purgeRefusal = (message: string): PurgeRefusal => {
  const kind = ((): PurgeRefusalKind => {
    // The outer gate: `PURGE_ENABLED`, refused before anything is read.
    if (/not enabled in this deployment/i.test(message)) return 'notEnabled'
    // The inner gate: the `ObjectBlob` backfill has not finished and settled.
    if (/backfill/i.test(message)) return 'backfillUnsettled'
    // The compare-and-swap the request holds itself to, which asking again wins.
    if (/changed while the purge was being prepared/i.test(message)) return 'conflict'
    // The three ways the caller is the wrong caller: not a person, not a
    // member, not the creator or an admin.
    if (
      /whoever placed this file|an agent cannot request one|not an active member/i.test(message)
    ) {
      return 'notAllowed'
    }
    return 'other'
  })()

  return { kind, message, guidance: kind === 'other' ? null : GUIDANCE[kind] }
}

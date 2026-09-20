/**
 * The decisions the purge action makes, separated from the screen.
 *
 * Two of them, and both are worth having outside the component: who is offered
 * the one operation in this system that destroys something, and which of the
 * five refusals came back when the server said no. Neither touches the network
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
 * Whether an answer that has just landed is about the file on screen.
 *
 * **Identity, not the selection episode.** The rest of this screen holds a late
 * answer to the selection it was asked from — `applies`, in `uploads.ts` —
 * because a preview or a history rendered under another file's heading combines
 * two files into one thing that is true of neither. That comparison is wrong
 * for a purge's answer, and the case that shows it is re-clicking the same row
 * while the request is in flight: the episode changes and the subject does not.
 * Asked as an episode, the reader looking straight at the file is treated as
 * though they had walked away from it.
 *
 * Asked as identity, both cases come out right. Looking at another file, the
 * answer is not about what is on screen and is dropped, which is the whole
 * reason the guard exists. Looking at the file it is about — reselected or
 * not — the answer is shown, because it is true of what they are looking at.
 *
 * One question, and both of a purge's answers ask it. A refusal is what the
 * reader is owed about the file in front of them, and closing the pane is
 * refusing to leave a *Destroy the content* button on something that has just
 * left the listing. A purge is about the object rather than about the moment
 * somebody clicked it, so what decides both is the object.
 *
 * `showing` is null when no detail is open: nothing is on screen for an answer
 * to be about, so there is nobody to tell and no pane to close.
 */
export const aboutWhatIsShowing = (
  objectId: string,
  showing: string | null | undefined,
): boolean => Boolean(showing) && showing === objectId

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
 * Five of them are distinguishable and each means something different, so each
 * gets its own words. Flattening them into "the operation failed" would leave
 * the three that are about the deployment — a switch an administrator moves, a
 * backfill somebody has to run, and an export or import holding the workspace —
 * looking exactly like the one that is about this file and this moment, which
 * is fixed by asking again.
 *
 * Matched on the server's own wording rather than on a code, because there is
 * no code: the resolver throws, and AppSync hands the message through. The
 * `reason` in its log (`not-enabled`, `backfill-unsettled`, `transfer-held`)
 * names the same three, and these patterns are the client-side reading of them.
 *
 * Anything unrecognised is `other` and carries no guidance. Inventing advice
 * for a failure this does not recognise is how a screen tells somebody to
 * retry a thing that will never work.
 */
export type PurgeRefusalKind =
  | 'notEnabled'
  | 'backfillUnsettled'
  | 'conflict'
  | 'transferHeld'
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
 * All of them are refused before the transaction or by it as a whole, so the
 * answer is always no —
 * and saying so is what stops somebody assuming a half-purge and going looking
 * for the wreckage.
 */
const GUIDANCE: Record<Exclude<PurgeRefusalKind, 'other' | 'transferHeld'>, string> = {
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

/**
 * The transfer hold's words, which have to name the transfer.
 *
 * Unlike the other four, what to do depends on what is holding the workspace:
 * an export is released by deleting its archive, an import by finishing. The
 * server's message says which and names the id; without the id a person has
 * nothing to invoke `delete` with.
 */
const transferHeldGuidance = (message: string): string => {
  const held = /purge is held by a workspace transfer: (\S+) (\S+) \(phase ([^)]+)\)/i.exec(message)
  const kind = held?.[1]
  const transferId = held?.[2] ?? 'unknown'
  const phase = held?.[3] ?? 'unknown'
  const release =
    kind === 'export'
      ? ` Invoke the export's delete for ${transferId}: it removes the archive from storage and` +
        ' releases the hold.'
      : kind === 'import'
        ? ` Let import ${transferId} run to completion: it removes its archive from storage and` +
          ' releases the hold.'
        : ` Finish or remove transfer ${transferId} to release the hold.`
  return (
    'Nothing was destroyed. An export or import is keeping a copy of this workspace in storage' +
    ` (${kind ?? 'transfer'} ${transferId}, phase ${phase}), and a purge now would destroy the` +
    ' bytes this deployment tracks while leaving that copy behind, so no purge can run until the' +
    ' hold is released. Asking again will not help.' +
    release
  )
}

export const purgeRefusal = (message: string): PurgeRefusal => {
  const kind = ((): PurgeRefusalKind => {
    // The outer gate: `PURGE_ENABLED`, refused before anything is read.
    if (/not enabled in this deployment/i.test(message)) return 'notEnabled'
    // The inner gate: the `ObjectBlob` backfill has not finished and settled.
    if (/backfill/i.test(message)) return 'backfillUnsettled'
    // The compare-and-swap the request holds itself to, which asking again wins.
    if (/changed while the purge was being prepared/i.test(message)) return 'conflict'
    // An export or import holding the workspace, which only releasing the hold ends.
    if (/purge is held by a workspace transfer/i.test(message)) return 'transferHeld'
    // The three ways the caller is the wrong caller: not a person, not a
    // member, not the creator or an admin.
    if (
      /whoever placed this file|an agent cannot request one|not an active member/i.test(message)
    ) {
      return 'notAllowed'
    }
    return 'other'
  })()

  const guidance =
    kind === 'other' ? null : kind === 'transferHeld' ? transferHeldGuidance(message) : GUIDANCE[kind]
  return { kind, message, guidance }
}

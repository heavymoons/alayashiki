/**
 * The tags that are not content, but an actor by another name.
 *
 * Three namespaces are built out of a member id rather than out of anything
 * somebody typed: `userId:` — which **every** object carries, because every
 * write signs itself — `user:`, which is how a task says who is holding it, and
 * `finishedBy:`, which is how a finished one says who did it. Readers take them
 * apart again: `holdersOf` slices a `user:` tag to decide whether a task is
 * yours, and `list_tasks(mine: true)` and the availability of a task are both
 * that same question.
 *
 * So they are actor fields that happen to be stored as strings, and an import
 * that rewrote `createdByActorId` and left these alone would restore a workspace
 * where nothing is anybody's: every task held by a member id that does not
 * exist in the new user pool, and every object signed by a stranger.
 *
 * The prefixes are taken from the builders in `keys.ts` rather than written out
 * again here. A namespace renamed there is a namespace renamed here, which is
 * the only way two copies of a rule like this stay one rule.
 */
import { addressedTag, finishedByTag, participantTag } from '../../shared/keys'

/** `userId:`, `user:`, `finishedBy:` — each derived from the builder that writes it. */
export const ACTOR_TAG_PREFIXES: readonly string[] = [
  participantTag(''),
  addressedTag(''),
  finishedByTag(''),
]

/** Whether a tag's value is a member id, and which namespace says so. */
export const actorTagPrefix = (tag: string): string | undefined =>
  ACTOR_TAG_PREFIXES.find((prefix) => tag.startsWith(prefix))

/**
 * One object's tags, with every actor named as the deployment's owner.
 *
 * Order is kept, and duplicates are dropped. Both matter: an archive from a
 * workspace that had two members can carry `user:alice` and `user:bob` on one
 * task, and after this they are one tag rather than the same tag twice — which
 * would be two `ObjectTag` rows with one key, and a transaction that names one
 * item twice.
 */
export const rewriteActorTags = (tags: readonly string[], owner: string): string[] => {
  const out: string[] = []
  for (const tag of tags) {
    const prefix = actorTagPrefix(tag)
    const rewritten = prefix === undefined ? tag : `${prefix}${owner}`
    if (!out.includes(rewritten)) out.push(rewritten)
  }
  return out
}

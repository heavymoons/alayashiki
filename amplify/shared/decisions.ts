/**
 * The decisions the handlers make before they touch the database.
 *
 * They live here rather than inline because they are the parts most worth
 * testing: each one is a rule a review found broken at least once, and none of
 * them needs AWS to be exercised.
 */
import { DEFAULT_TASK_STATUS, DURABLE_TYPES, TASK_STATUSES } from './constants'

/**
 * Which agent a write is attributed to.
 *
 * A signed-in person is the web UI whatever the request says. Only a caller
 * that reached the API with an IAM identity — the MCP handler, which has
 * already verified an API key — may name an agent.
 */
export const attributedAgent = (
  identity: { sub?: string; userArn?: string } | null | undefined,
  declared: string | null | undefined,
): string | undefined => {
  if (identity?.sub) return 'web'
  if (identity?.userArn && declared) return declared
  return undefined
}

/**
 * Which actor a write is attributed to.
 *
 * Same rule, and the reason is the same: an argument from a browser is a claim
 * about somebody else's identity.
 */
export const attributedActor = (
  identity: { sub?: string; userArn?: string } | null | undefined,
  declared: string | null | undefined,
): string | null => {
  if (identity?.sub) return identity.sub
  if (identity?.userArn && declared) return declared
  return null
}

/**
 * What a task's facet becomes after a partial update.
 *
 * An omitted field means unchanged. Treating it as "reset to the default" sent
 * finished tasks back to `todo` when someone edited only the title.
 */
export const isTaskStatus = (value: string): boolean =>
  (TASK_STATUSES as readonly string[]).includes(value)

export const mergedTaskFacet = (
  existing: { status?: unknown; dueAt?: unknown; priority?: unknown } | undefined,
  update: { status?: string | null; dueAt?: string | null; priority?: number | null },
): { status: string; dueAt?: string; priority?: number } => ({
  status: update.status ?? (existing?.status as string | undefined) ?? DEFAULT_TASK_STATUS,
  dueAt: update.dueAt ?? (existing?.dueAt as string | undefined),
  priority: update.priority ?? (existing?.priority as number | undefined),
})

/**
 * Which existing findings a new one replaces.
 *
 * The lookup unions its anchors, which is right for reading and wrong here: a
 * finding about one anchor is not replaced by one about that anchor and
 * another. Only something covering every anchor is the same subject.
 */
export const findingsToSupersede = <T extends { status: string; tags: string[] }>(
  candidates: readonly T[],
  anchors: readonly string[],
): T[] =>
  candidates.filter(
    (item) => item.status === 'current' && anchors.every((anchor) => item.tags.includes(anchor)),
  )

/**
 * Whether an uploaded object may be committed.
 *
 * A missing checksum fails: treating absent as acceptable would admit bytes S3
 * never verified, which is the case the declared checksum exists to catch.
 */
export const uploadMatchesDeclaration = (
  head: { ContentLength?: number; ChecksumSHA256?: string; VersionId?: string },
  declared: { size: number; checksumSha256: string },
): { ok: true } | { ok: false; reason: string } => {
  if (!head.VersionId) return { ok: false, reason: 'the bucket is not versioned' }
  if (Number(head.ContentLength) !== declared.size) {
    return { ok: false, reason: 'the uploaded size does not match what was declared' }
  }
  if (!head.ChecksumSHA256) return { ok: false, reason: 'S3 returned no checksum for these bytes' }
  if (head.ChecksumSHA256 !== declared.checksumSha256) {
    return { ok: false, reason: 'the uploaded checksum does not match what was declared' }
  }
  return { ok: true }
}

/** A finding has to be one of the kinds worth carrying forward, and has to be findable. */
export const validateFinding = (
  type: string,
  anchors: readonly string[],
): { ok: true } | { ok: false; reason: string } => {
  if (!(DURABLE_TYPES as readonly string[]).includes(type)) {
    return { ok: false, reason: `type must be one of: ${DURABLE_TYPES.join(', ')}` }
  }
  if (anchors.length === 0) {
    return { ok: false, reason: 'at least one anchor is required (repo:, url: or project:)' }
  }
  return { ok: true }
}

/**
 * Who is holding a task, if anyone.
 *
 * Addressing is how that is said — `user:{memberId}` — rather than a state on
 * the facet. A task addressed to nobody is unclaimed; addressed to two people
 * it is shared, which is a thing that happens and which a single field could
 * not have expressed.
 */
export const holdersOf = (tags: readonly string[]): string[] =>
  tags.filter((tag) => tag.startsWith('user:')).map((tag) => tag.slice('user:'.length))

/**
 * Whether an agent should pick this up.
 *
 * Explicitly for agents, and not already held by someone else. Silence is not
 * consent: a task that says nothing about who does it is a task a person wrote
 * for themselves.
 */
export const claimableByAgent = (
  tags: readonly string[],
  memberId: string,
): boolean => {
  if (!tags.includes('context:agent')) return false
  const holders = holdersOf(tags)
  return holders.length === 0 || holders.includes(memberId)
}

/**
 * The tags a task carries after it changes hands.
 *
 * Holding is said by addressing, so a transition that changes who holds a task
 * must *replace* the address rather than add to it — otherwise finishing a
 * task leaves it in its old holder's queries forever, and handing one on leaves
 * two people believing it is theirs. `undefined` releases it.
 *
 * A transition that says nothing about holding (`rewrite` false) leaves every
 * existing address alone: only the state moved.
 */
export const addressedTo = (
  tags: readonly string[],
  holder: string | undefined,
  rewrite: boolean,
): string[] => {
  const kept = tags.filter((tag) => !(rewrite && tag.startsWith('user:')))
  return holder && !kept.includes(`user:${holder}`) ? [...kept, `user:${holder}`] : kept
}

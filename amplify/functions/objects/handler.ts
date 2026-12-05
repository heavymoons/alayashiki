/**
 * The page fields' resolver: who the caller is, which field answers, and the
 * lately block on the ones that carry it.
 *
 * The fields themselves are in `page-resolvers.ts`, over the library in
 * `shared/pages.ts`, `shared/page-reads.ts` and `shared/seeds.ts`. What is left
 * here is what every one of them shares — the caller resolved against their
 * `Member` row, the deployment's ref, and the block added after the answer.
 * The object fields this function answered before the wiki are gone (#159).
 */
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb'

import { LATELY_DEADLINE_MS, LATELY_RESOLVER_RESERVE_MS, WORKSPACE_ID } from '../../shared/constants'
import {
  attributedActor,
  attributedAgent,
  carriesLately,
  latelyDeadline,
  latelyReachesCaller,
  wantsLately,
} from '../../shared/decisions'
import { ensureWorkspaceRef } from '../shared/workspace'
import { isPageField, pageLatelyBlock, resolvePageField } from './page-resolvers'
import type { PageResolverDeps } from './page-resolvers'
import { webhookPublisher } from './webhook-publish'

const client = DynamoDBDocumentClient.from(new DynamoDBClient({}))

const table = (variable: string): string => {
  const name = process.env[variable]
  if (!name) throw new Error(`${variable} is not set`)
  return name
}

type ResolverEvent<Args> = {
  fieldName: string
  arguments: Args
  // A Cognito caller carries `sub`; an IAM caller carries `userArn`. The schema
  // grants IAM access to the MCP handler's role alone, narrowed in backend.ts
  // to the fields it sends (#140), so the second case is that function — or a
  // principal of the AWS account given `appsync:GraphQL` by its administrators,
  // who are outside what the app can hold to anything, as they are for the
  // tables themselves. The role that signed is not checked here.
  identity?: { sub?: string; userArn?: string } | null
}

type Member = { memberId: string; role: string; status: string }

/**
 * Which agent this write is attributed to.
 *
 * A signed-in person is the web UI, always, whatever the request says. Only the
 * MCP handler may name an agent, because it takes the label from the `ApiKey`
 * row it verified — an argument from a browser is a claim about somebody else's
 * identity.
 */
const agentOf = (event: ResolverEvent<unknown>): string | undefined =>
  attributedAgent(event.identity, (event.arguments as { agent?: string | null } | undefined)?.agent)

/**
 * Who this request acts as.
 *
 * A signed-in person is their own token's subject, and any `actorId` argument
 * they send is discarded — otherwise anyone could write history in somebody
 * else's name. The MCP handler is the one caller allowed to name an actor,
 * because it has already verified an API key and read the member off that row;
 * it reaches this API under an IAM identity no browser can obtain.
 */
const actorOf = (event: ResolverEvent<unknown>): string => {
  const actor = attributedActor(
    event.identity,
    (event.arguments as { actorId?: string } | undefined)?.actorId,
  )
  if (!actor) throw new Error('unauthenticated')
  return actor
}

/**
 * Authorization happens here, once, for every operation.
 *
 * The row is read strongly consistent and by primary key — `memberId` is the
 * Cognito subject, so identity and key are the same value. The token's claims
 * are never the authority: a demotion or a ban has to bite immediately, not
 * when the token happens to expire.
 */
const requireMember = async (event: ResolverEvent<unknown>): Promise<Member> => {
  const memberId = actorOf(event)

  const { Item } = await client.send(
    new GetCommand({
      TableName: table('MEMBER_TABLE'),
      Key: { workspaceId: WORKSPACE_ID, memberId },
      ConsistentRead: true,
    }),
  )
  // The row decides for an agent exactly as it does for a person: a banned
  // member's key authorizes nothing, without waiting for revocation to sweep.
  if (!Item || Item.status !== 'active') {
    console.log(JSON.stringify({ event: 'authz.denied', memberId, status: Item?.status ?? 'none' }))
    throw new Error('not an active member of this workspace')
  }
  return { memberId, role: String(Item.role), status: String(Item.status) }
}

/**
 * This deployment's ref, resolved once per container.
 *
 * It never changes after the first write, so re-reading it per request would
 * buy nothing. Cached at module scope, which is per warm Lambda.
 */
let cachedRef: string | undefined
const workspaceRef = async (): Promise<string> => {
  cachedRef ??= await ensureWorkspaceRef(client, table('WORKSPACE_TABLE'))
  return cachedRef
}

/** What the race answers with when the clock won it. Not a value the work can return. */
const LATE = Symbol('lately.deadline')

/**
 * The block, under a deadline.
 *
 * A `try`/`catch` catches a fetch that fails and does nothing at all about one
 * that is merely slow, which is the case that actually costs a caller
 * something: the write is already committed, the objects Lambda has thirty
 * seconds for the whole invocation, and a throttled index can spend all of them
 * without ever throwing. When the clock wins, the answer goes out without the
 * block. The read carries on and its result is discarded, which is the right
 * trade — the thing being protected is the reply to a write that happened.
 *
 * The deadline is passed in rather than read from the constant, because the
 * constant is a cap and not an entitlement: a resolver reached near the end of
 * an invocation has less time than it assumes, and this is the part that gives
 * way. This is the second guard, for one slow call; the first is the MCP
 * layer's, which stops asking at all when a batch cannot afford twenty of
 * these.
 */
const latelyFor = async <Block>(
  where: string,
  ms: number,
  /** What to assemble: the page block, for the page fields that carry it. */
  block: (where: string) => Promise<Block | undefined>,
): Promise<{ lately?: Block }> => {
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<typeof LATE>((resolve) => {
    timer = setTimeout(() => resolve(LATE), ms)
  })
  try {
    const answer = await Promise.race([block(where), deadline])
    if (answer === LATE) {
      console.error(JSON.stringify({ event: 'lately.deadline', where, ms }))
      return {}
    }
    return answer ? { lately: answer } : {}
  } finally {
    clearTimeout(timer)
  }
}

/** What the page fields are given from here: the client, who is calling, and the ref. */
const pageDeps: PageResolverDeps = {
  client,
  requireMember: (event) => requireMember(event as ResolverEvent<unknown>),
  actorOf: (event) => actorOf(event as ResolverEvent<unknown>),
  agentOf: (event) => agentOf(event as ResolverEvent<unknown>),
  workspaceRef,
  // Committed transitions, handed to the webhook delivery function (#323).
  publish: webhookPublisher({ workspaceRef }),
}

/**
 * Which resolver answers which field: the page fields, handed over as a set.
 * Nothing else is answered here.
 */
const route = async (event: ResolverEvent<never>): Promise<unknown> => {
  if (isPageField(event.fieldName)) return resolvePageField(pageDeps, event)
  throw new Error(`unsupported field ${event.fieldName}`)
}

/**
 * The resolver, plus the news, for the fields that carry it.
 *
 * Here rather than inside each of the five, because one door means the list in
 * `decisions.ts` is what decides, rather than five separate acts of
 * remembering — the shape this repository keeps getting wrong.
 *
 * After the work, always. Whatever this adds must not be able to take away the
 * answer it is added to, and the only way to hold to that is to have nothing to
 * add until the answer exists.
 */
export const handler = async (
  event: ResolverEvent<never>,
  /**
   * The invocation's own clock, where the platform provides one.
   *
   * Optional because a test drives this directly and because nothing above it
   * depends on it: with no clock the deadline is the constant, which is what it
   * was before this existed.
   */
  context?: { getRemainingTimeInMillis?: () => number },
) => {
  const answer = await route(event)
  if (!carriesLately(event.fieldName)) return answer
  // Not for a person at a screen. They have the page listings — this
  // information presented properly, whenever they want it — so the block is a
  // field their page never renders and the reads behind it are spent on
  // nothing.
  if (!latelyReachesCaller(event.identity)) return answer
  // And not for a caller that has said it has no time for this. The MCP layer
  // keeps the clock for a whole invocation and sends `withLately: false` when
  // what is left will not pay for the rest of a batch — and this is where that
  // decision stops the reads rather than merely hiding their result.
  //
  // An argument, because an argument is what arrives. The mapping template the
  // `@function` transformer generates carries `typeName`, `fieldName`,
  // `arguments`, `identity`, `source`, `request` and `prev`, and nothing else.
  if (!wantsLately(event.arguments)) return answer
  // The smaller of the constant and what this invocation actually has left.
  // None left is not a short deadline, it is no fetch: the write has committed
  // and the reply is what the remaining time is for.
  const ms = latelyDeadline({
    msLeft: context?.getRemainingTimeInMillis?.() ?? Number.POSITIVE_INFINITY,
    cap: LATELY_DEADLINE_MS,
    reserve: LATELY_RESOLVER_RESERVE_MS,
  })
  if (ms <= 0) {
    // Said here, because nothing else will say it: the MCP layer can only tell
    // the agent the block did not come (#150), and without this line the log
    // has no trace of why — the deadline and failed-read paths each leave one.
    console.log(
      JSON.stringify({
        event: 'lately.no_time',
        where: event.fieldName,
        msLeft: context?.getRemainingTimeInMillis?.() ?? null,
        reserve: LATELY_RESOLVER_RESERVE_MS,
      }),
    )
    return answer
  }
  return {
    ...(answer as Record<string, unknown>),
    ...(await latelyFor(event.fieldName, ms, (where) => pageLatelyBlock(client, where))),
  }
}

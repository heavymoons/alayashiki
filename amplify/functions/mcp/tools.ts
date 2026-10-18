import { namespaceOf, similarTags, suggestTags } from '../../shared/vocabulary'
import { STATUSES, TYPES } from '../../shared/vocabulary'
import type { KnownTag } from '../../shared/vocabulary'
import { CLARIFIABLE_STATUSES } from '../../shared/decisions'
import {
  CAPTURE_MAX_CRITERIA_LENGTH,
  CAPTURE_MAX_ITEMS,
  COMPLETES_PER_WRITE,
  CONTEXT_DEFAULT_INCLUDES_TASKS,
  CONTEXT_KINDS,
  CONTEXT_TYPES,
  DURABLE_TYPES,
  EVENT_TYPE,
  FINDING_HOLDS,
  MAX_CONTEXT_ANCHORS,
  MAX_SUGGEST_CANDIDATES,
  MAX_SUGGEST_LOOKUPS_IN_FLIGHT,
  MAX_VIEWABLE_IMAGE_BYTES,
  MIXED_ANSWER_FILE_LIMIT,
  OBJECT_KINDS,
  TASK_STATUSES,
  TITLE_SEARCH_DEFAULT_KINDS,
} from '../../shared/constants'
import { carryableBytes, inspectImage } from '../../shared/images'
import { callAppSync } from './appsync'
import { IMAGE_DATA_FIELD, IMAGE_TYPE_FIELD } from './content'
import { readCapped } from './limits'

export type ToolContext = { actorId: string; agent: string }

export type Tool = {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  readOnly: boolean
  handler: (
    args: Record<string, unknown>,
    ctx: ToolContext,
    /**
     * How many bytes of this response are still unspent.
     *
     * A parameter rather than part of the context because the context is spread
     * into GraphQL variables, and because it is not a property of the caller: it
     * shrinks as a batch is answered. Only a tool that carries bytes reads it.
     */
    budgetRemaining: number,
    /**
     * Whether there is time in this invocation to ask for the news.
     *
     * False sends the document that does not select it, which is what makes the
     * resolver's selection gate skip the reads entirely rather than doing them
     * and being ignored. Absent means "no reason to hurry" — the safe
     * direction, and what a caller with no clock gets.
     */
    askForLately?: boolean,
  ) => Promise<unknown>
}

/**
 * What every write tool tells the agent before it writes.
 *
 * An agent cannot infer these from a schema, and each one changes what a
 * careful writer would put in an object.
 */
const STORAGE_RULES =
  'Everything stored here is visible to every member of this workspace and to their agents. ' +
  'History is immutable: a revision cannot be withdrawn or edited, and deletion leaves a tombstone ' +
  'with the revisions intact. Never store credentials, tokens or keys — use a secret manager. ' +
  'This holds for a workspace with a single member too: whatever an agent reads is sent to its model provider.'

/**
 * What the two phase-ending writes say about the tasks they hand back.
 *
 * One sentence in one place, because both tools say it and the wording is the
 * mechanism: this used to read "close it with complete_task", and in six weeks
 * of use that second call was made zero times. It was not ignored out of
 * carelessness — by the time the sentence is read the agent has finished and is
 * composing its answer, and a tool call it has to decide to make separately
 * does not get made. So the instruction is now one it can follow in the call it
 * is already making, and `complete_task` is left out of it rather than offered
 * as an alternative: naming two ways is how the harder one gets chosen.
 */
const CLOSING_WHAT_IT_FINISHED =
  'The reply names the tasks still open under the same anchors. If this is what finished one of ' +
  'them, name it in completes in this very call and it is closed, with what you just wrote as ' +
  'the evidence of what came of it — nothing else will bring it back up. Anything it could not ' +
  'close comes back in notCompleted with the reason, and this write still succeeded. ' +
  'When moreOpenTasks is true, others were left out: call find_context with the same anchors to ' +
  'see them all. '

/**
 * The `completes` argument, described once for both tools that take it.
 *
 * The description is the only place an agent learns that the evidence is filled
 * in for it. Told to name "what came of it" and given no field for it, an agent
 * reasonably concludes it cannot answer and reaches for `complete_task`
 * instead, which is the call this exists to replace.
 */
const COMPLETES_ARGUMENT = {
  type: 'array' as const,
  items: { type: 'string' as const },
  maxItems: COMPLETES_PER_WRITE,
  description:
    'objectIds of the tasks this write finished — the ones openTasks just named, copied back. ' +
    'What came of each is filled in for you: the entry or the finding this call wrote is the ' +
    'evidence, so there is nothing else to pass. Closing a task does not need you to be holding ' +
    `it. At most ${COMPLETES_PER_WRITE}, which is as many as a reply names; more than that is ` +
    'refused and nothing is written. A task already finished, deleted, missing, or not a task ' +
    'at all comes back in notCompleted — the write itself still happened.',
}

/**
 * What has happened here lately, asked for on every answer that carries it.
 *
 * A resolver that returns more does not reach an agent: these documents name
 * their fields, so a block assembled and never selected is four reads spent on
 * nothing. `FIELDS_CARRYING_LATELY` says which of them, and the test beside
 * this holds the two together.
 */
/**
 * Sends a document that carries the news, saying whether there is time for it.
 *
 * As an **argument**, not by taking the selection out. Unselecting it removes
 * the field from the answer and changes nothing about what the resolver does —
 * it still reads, and still waits — because the payload the `@function`
 * transformer builds carries `typeName`, `fieldName`, `arguments`, `identity`,
 * `source`, `request` and `prev`, and no `info`. There is nothing in it for a
 * selection to travel in. `arguments` is what arrives, which is how `actorId`
 * has always reached these resolvers.
 *
 * Absent rather than `true` when there is no reason to hurry: the resolver's
 * rule is "only an explicit false declines", and sending nothing keeps every
 * other caller — the web UI, an older client — on the served side of it.
 *
 * One implementation for all ten, because the choice is one rule. Each tool
 * still names its own document and builds its own variables; what "no time for
 * the news" means does not differ between them.
 */
const carrying = <T>(
  document: string,
  variables: Record<string, unknown>,
  askForLately: boolean | undefined,
): Promise<T> =>
  callAppSync<T>(document, askForLately === false ? { ...variables, withLately: false } : variables)

/**
 * Runs the same work over every item, with a fixed number of them in flight.
 *
 * `Promise.all` over a mapped array starts all of it at once, which is the
 * right shape when the array is a handful and the wrong one when its length
 * comes from a caller: one request then becomes as many simultaneous requests
 * downstream as whoever sent it chose. The count the caller may ask for is
 * capped where it arrives; this is what keeps even that many from landing on a
 * shared resolver together.
 *
 * Order is kept, because results are placed by index rather than appended as
 * they finish. Workers pull from one shared cursor, so a slow item holds up
 * nothing but itself.
 */
const withAtMostInFlight = async <Item, Result>(
  items: readonly Item[],
  inFlight: number,
  run: (item: Item) => Promise<Result>,
): Promise<Result[]> => {
  const results = new Array<Result>(items.length)
  let next = 0
  const worker = async () => {
    for (;;) {
      const index = next++
      if (index >= items.length) return
      results[index] = await run(items[index]!)
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(inFlight, items.length) }, () => worker()),
  )
  return results
}

const LATELY = `lately {
      readWith
      cutShort
      recent { objectId kind title snippet tags updatedAt }
      vocabulary { namespace tags { tag count } }
    }`

const initiateUpload = `mutation Init($objectId: String!, $size: Int!, $checksumSha256: String!,
  $declaredMimeType: String, $retention: String, $actorId: String) {
  initiateUpload(objectId: $objectId, size: $size, checksumSha256: $checksumSha256,
    declaredMimeType: $declaredMimeType, retention: $retention, actorId: $actorId) {
    artifactId url requiredHeaders
  }
}`

const completeUpload = `mutation Complete($artifactId: String!, $objectId: String!,
  $expectedRevisionId: String!, $actorId: String, $agent: String) {
  completeUpload(artifactId: $artifactId, objectId: $objectId,
    expectedRevisionId: $expectedRevisionId, actorId: $actorId, agent: $agent) {
    objectId revisionId updatedAt artifactId
  }
}`

const getDownloadUrl = `query Download($objectId: String!, $revisionId: String, $actorId: String) {
  getDownloadUrl(objectId: $objectId, revisionId: $revisionId, actorId: $actorId) {
    url revisionId artifactId expiresInSeconds expiresAt size checksumSha256 declaredMimeType
  }
}`

const putFile = `mutation Put($name: String!, $contentBase64: String!, $tags: [String],
  $bucket: String, $declaredMimeType: String, $retention: String, $actorId: String,
  $agent: String) {
  putFile(name: $name, contentBase64: $contentBase64, tags: $tags, bucket: $bucket,
    declaredMimeType: $declaredMimeType, retention: $retention, actorId: $actorId,
    agent: $agent) {
    objectId revisionId updatedAt bucket
  }
}`

const describeFile = `mutation Describe($objectId: String!, $artifactId: String!,
  $expectedRevisionId: String!, $content: String!, $actorId: String, $agent: String) {
  describeFile(objectId: $objectId, artifactId: $artifactId,
    expectedRevisionId: $expectedRevisionId, content: $content, actorId: $actorId, agent: $agent) {
    objectId revisionId updatedAt
  }
}`

/**
 * The three transitions differ by their optional arguments and by nothing else.
 *
 * A list rather than one name, because blocking takes two: the person who can
 * answer and the event being waited for. A document missing one of them drops
 * that argument silently — GraphQL does not complain about a variable nobody
 * declared being absent from the call — which is the quietest way for a tool to
 * accept a value and throw it away.
 */
const taskTransition = (field: string, extras: readonly string[] = []) =>
  `mutation Transition($objectId: String!, $note: String, ${extras.map((extra) => `$${extra}: String, `).join('')}$actorId: String, $agent: String, $withLately: Boolean) {
  ${field}(objectId: $objectId, note: $note, ${extras.map((extra) => `${extra}: $${extra}, `).join('')}actorId: $actorId, agent: $agent, withLately: $withLately) {
    objectId revisionId updatedAt status
    ${LATELY}
  }
}`

const claimTask = taskTransition('claimTask')
const completeTask = taskTransition('completeTask', ['evidence'])
const blockTask = taskTransition('blockTask', ['waitingOn', 'until'])

/** The fourth is not a transition: it decides what the task is, so it carries its own state. */
const clarifyTask = `mutation Clarify($objectId: String!, $status: String!, $criteria: String!,
  $forAgent: Boolean, $dueAt: String, $actorId: String, $agent: String, $withLately: Boolean) {
  clarifyTask(objectId: $objectId, status: $status, criteria: $criteria, forAgent: $forAgent,
    dueAt: $dueAt, actorId: $actorId, agent: $agent, withLately: $withLately) {
    objectId revisionId updatedAt status
    ${LATELY}
  }
}`

const listTasksByTag = `query TaggedTasks($tags: [String], $mine: Boolean, $finished: Boolean,
  $status: String, $unheld: Boolean, $limit: Int, $cursor: String, $actorId: String) {
  listTasksByTag(tags: $tags, mine: $mine, finished: $finished, status: $status, unheld: $unheld,
    limit: $limit, cursor: $cursor, actorId: $actorId) {
    items {
      objectId title snippet tags status dueAt priority holders availability
      currentRevisionId updatedAt untouchedForDays
    }
    cursor
  }
}`

const listTasksByStatus = `query StatusTasks($status: String!, $limit: Int, $cursor: String,
  $actorId: String) {
  listTasks(status: $status, limit: $limit, cursor: $cursor, actorId: $actorId) {
    items {
      objectId title snippet tags status dueAt priority holders availability
      currentRevisionId updatedAt untouchedForDays
    }
    cursor
  }
}`

const captureMutation = `mutation Capture($items: [String], $decided: [CapturedDecisionInput],
  $anchors: [String], $project: String, $actorId: String, $agent: String, $withLately: Boolean) {
  capture(items: $items, decided: $decided, anchors: $anchors, project: $project,
    actorId: $actorId, agent: $agent, withLately: $withLately) {
    items { objectId title }
    ${LATELY}
  }
}`

const listDirectory = `query Dir($parentObjectId: String!, $limit: Int, $cursor: String, $actorId: String) {
  listDirectory(parentObjectId: $parentObjectId, limit: $limit, cursor: $cursor, actorId: $actorId) {
    items { objectId kind title currentRevisionId updatedAt tags }
    cursor
  }
}`

const createNode = `mutation Create($kind: String!, $parentObjectId: String!, $title: String!,
  $content: String, $tags: [String], $actorId: String, $agent: String) {
  createNode(kind: $kind, parentObjectId: $parentObjectId, title: $title, content: $content,
    tags: $tags, actorId: $actorId, agent: $agent) { objectId revisionId updatedAt }
}`

const renameNode = `mutation Rename($objectId: String!, $expectedRevisionId: String!, $title: String!,
  $actorId: String, $agent: String) {
  renameNode(objectId: $objectId, expectedRevisionId: $expectedRevisionId, title: $title,
    actorId: $actorId, agent: $agent) { objectId revisionId updatedAt }
}`

const moveNode = `mutation Move($objectId: String!, $expectedRevisionId: String!,
  $newParentObjectId: String!, $actorId: String, $agent: String) {
  moveNode(objectId: $objectId, expectedRevisionId: $expectedRevisionId,
    newParentObjectId: $newParentObjectId, actorId: $actorId, agent: $agent) {
    objectId revisionId updatedAt
  }
}`

const deleteNode = `mutation DeleteNode($objectId: String!, $expectedRevisionId: String!,
  $actorId: String, $agent: String) {
  deleteNode(objectId: $objectId, expectedRevisionId: $expectedRevisionId,
    actorId: $actorId, agent: $agent) { objectId revisionId updatedAt }
}`

const findContext = `query Context($anchors: [String]!, $types: [String], $kinds: [String],
  $limit: Int, $cursor: String, $actorId: String, $withLately: Boolean) {
  findContext(anchors: $anchors, types: $types, kinds: $kinds, limit: $limit,
    cursor: $cursor, actorId: $actorId, withLately: $withLately) {
    items {
      objectId kind title snippet tags updatedAt status dueAt holders availability
      mimeType sizeBytes retention bytesExpireAt lastEditedByActorId
    }
    cursor
    ${LATELY}
  }
}`

const recordFinding = `mutation Finding($anchors: [String]!, $type: String!, $title: String!,
  $content: String!, $holds: String!, $subject: String!, $originRef: String,
  $originObjectId: String, $completes: [String], $actorId: String, $agent: String,
  $withLately: Boolean) {
  recordFinding(anchors: $anchors, type: $type, title: $title, content: $content,
    holds: $holds, subject: $subject, originRef: $originRef, originObjectId: $originObjectId,
    completes: $completes, actorId: $actorId, agent: $agent, withLately: $withLately) {
    objectId revisionId updatedAt supersededObjectIds supersededTitles mayReplace
    notSuperseded { objectId reason }
    placement { advice canonicalIn copyTo determined }
    openTasks { objectId title status }
    moreOpenTasks
    completed
    notCompleted { objectId reason }
    ${LATELY}
  }
}`

export const identityQuery = `query Identity($actorId: String) {
  readWorkspaceIdentity(actorId: $actorId) {
    workspaceRef relyingPartyId label purpose projectScope describedBy describedAt
    members { count complete }
  }
}`

/**
 * One document, two callers, and `$withIdentity` is what separates them.
 *
 * The connecting session sends `false` because it has just rendered the
 * identity from `readWorkspaceIdentity`; the `orient` tool sends nothing and
 * gets one, which is how a long session notices a change without reconnecting.
 * The selection stays either way — taking `identity` out of the document would
 * drop the field from the answer and leave the resolver counting members for
 * nobody.
 */
export const orientQuery = `query Orient($limit: Int, $actorId: String, $withIdentity: Boolean) {
  orient(limit: $limit, actorId: $actorId, withIdentity: $withIdentity) {
    identity { workspaceRef label purpose projectScope describedAt members { count complete } }
    workspaceGuide { objectId title content truncated updatedAt }
    personalGuide { objectId title content truncated updatedAt }
    myTasks { hasMore items { objectId title status dueAt tags holders availability untouchedForDays } }
    agentQueue { hasMore cursor items { objectId title status dueAt tags holders availability untouchedForDays } }
    inbox { hasMore items { objectId title status dueAt tags holders availability untouchedForDays } }
    waiting { hasMore items { objectId title status dueAt tags holders availability untouchedForDays } }
    myRecent { objectId kind title snippet tags updatedAt lastEditedByActorId }
    recentElsewhere { objectId kind title snippet tags updatedAt lastEditedByActorId }
    vocabulary { namespace tags { tag count } }
  }
}`

/**
 * Every query that answers with `TaskRow`s, kept in one place so a test can
 * hold them all to the same selection.
 *
 * The resolver fills `holders` and `availability` on every row it builds, and
 * that is worth nothing on a query that does not ask for them: the agent gets
 * an empty `holders` and no way to tell "nobody is holding this" from "this
 * listing did not look". `orient` was wired first and the two `list_tasks`
 * drives were not, which is exactly that gap, in the one place an agent reads
 * a whole inbox from. A new query answering with `TaskRow`s belongs here.
 */
export const TASK_ROW_QUERIES: Record<string, string> = {
  listTasksByTag,
  listTasksByStatus,
  orient: orientQuery,
}

const reviewVocabulary = `query Review($limit: Int, $actorId: String) {
  reviewVocabulary(limit: $limit, actorId: $actorId) {
    totalObjects complete
    signals { kind tags detail }
  }
}`

const retagMutation = `mutation Retag($from: String!, $to: String, $objectIds: [String],
  $actorId: String, $agent: String) {
  retag(from: $from, to: $to, objectIds: $objectIds, actorId: $actorId, agent: $agent) {
    changed skipped more
  }
}`

const listTags = `query Tags($prefix: String, $limit: Int, $actorId: String) {
  listTags(prefix: $prefix, limit: $limit, actorId: $actorId) {
    items { tag count recentCount lastUsedAt }
  }
}`

const listChanges = `query Changes($since: String, $limit: Int, $actorId: String) {
  listChanges(since: $since, limit: $limit, actorId: $actorId) {
    items { objectId kind title snippet tags updatedAt lastEditedByActorId deleted }
    cursor
  }
}`

const recordProgress = `mutation Progress($project: String!, $summary: String!, $detail: String,
  $anchors: [String], $completes: [String], $actorId: String, $agent: String,
  $withLately: Boolean) {
  recordProgress(project: $project, summary: $summary, detail: $detail, anchors: $anchors,
    completes: $completes, actorId: $actorId, agent: $agent, withLately: $withLately) {
    objectId revisionId updatedAt
    openTasks { objectId title status }
    moreOpenTasks
    completed
    notCompleted { objectId reason }
    ${LATELY}
  }
}`

const listObjects = `query List($kind: String!, $limit: Int, $cursor: String, $actorId: String) {
  listObjectsByKind(kind: $kind, limit: $limit, cursor: $cursor, actorId: $actorId) {
    items { objectId kind title snippet currentRevisionId updatedAt lastEditedByActorId }
    cursor
  }
}`

const searchTitles = `query SearchTitles($prefix: String!, $kinds: [String], $limit: Int,
  $cursor: String, $actorId: String) {
  searchTitles(prefix: $prefix, kinds: $kinds, limit: $limit, cursor: $cursor, actorId: $actorId) {
    items { objectId kind title snippet tags currentRevisionId updatedAt lastEditedByActorId }
    cursor
  }
}`

const getObject = `query Get($objectId: String!, $revisionId: String, $actorId: String) {
  readObject(objectId: $objectId, revisionId: $revisionId, actorId: $actorId) {
    objectId kind title content revisionId redactedAt deletedAt
    currentRevisionId createdAt updatedAt
    createdByActorId lastEditedByActorId tags status dueAt priority
  }
}`

const listRevisions = `query History($objectId: String!, $limit: Int, $cursor: String,
  $actorId: String) {
  listRevisions(objectId: $objectId, limit: $limit, cursor: $cursor, actorId: $actorId) {
    items { revisionId parentRevisionId createdAt createdByActorId createdByAgent contentBytes }
    cursor
  }
}`

const createObject = `mutation Create($kind: String!, $title: String!, $content: String, $tags: [String],
  $status: String, $dueAt: String, $actorId: String, $agent: String, $withLately: Boolean) {
  createObject(kind: $kind, title: $title, content: $content, tags: $tags, status: $status,
    dueAt: $dueAt, actorId: $actorId, agent: $agent, withLately: $withLately) {
    objectId revisionId updatedAt
    ${LATELY}
  }
}`

const updateObject = `mutation Update($objectId: String!, $expectedRevisionId: String!, $title: String,
  $content: String, $tags: [String], $actorId: String, $agent: String, $withLately: Boolean) {
  updateObject(objectId: $objectId, expectedRevisionId: $expectedRevisionId, title: $title,
    content: $content, tags: $tags, actorId: $actorId, agent: $agent, withLately: $withLately) {
    objectId revisionId updatedAt
    ${LATELY}
  }
}`

const deleteObject = `mutation Delete($objectId: String!, $expectedRevisionId: String!,
  $actorId: String, $agent: String) {
  deleteObject(objectId: $objectId, expectedRevisionId: $expectedRevisionId,
    actorId: $actorId, agent: $agent) { objectId revisionId updatedAt }
}`

/**
 * Every document this handler sends, so a rule about selections can be held to
 * all of them at once.
 *
 * The rule that needs it: an answer carries the news only if its document asked
 * for it, and the resolver's list of which fields carry it lives elsewhere. Two
 * lists that have to agree, with no compiler between them — which is exactly
 * the shape that drifts. Held together by a test that reads both, over every
 * document rather than over the ones somebody thought to check.
 *
 * A new document belongs here, and the test says so if it selects `lately`
 * without being entitled to, or is entitled to it and does not.
 */
export const MCP_DOCUMENTS: Record<string, string> = {
  blockTask,
  capture: captureMutation,
  claimTask,
  clarifyTask,
  completeTask,
  completeUpload,
  createNode,
  createObject,
  deleteNode,
  deleteObject,
  describeFile,
  findContext,
  getDownloadUrl,
  initiateUpload,
  listChanges,
  listDirectory,
  listObjectsByKind: listObjects,
  listRevisions,
  listTags,
  listTasks: listTasksByStatus,
  listTasksByTag,
  moveNode,
  orient: orientQuery,
  putFile,
  readObject: getObject,
  readWorkspaceIdentity: identityQuery,
  recordFinding,
  recordProgress,
  renameNode,
  retag: retagMutation,
  reviewVocabulary,
  searchTitles,
  updateObject,
}


type DownloadLink = {
  url: string
  revisionId: string
  artifactId: string
  expiresInSeconds: number
  expiresAt?: string | null
  size: number
  checksumSha256?: string | null
  declaredMimeType?: string | null
}

/**
 * Everything about a file except its bytes.
 *
 * The same object goes back whether the picture came with it or not, so an
 * agent that asked for one and got a link instead has not lost the answer to
 * "what is this" — only the answer to "what does it look like".
 */
const fileMetadata = (objectId: string, link: DownloadLink) => ({
  objectId,
  // Whichever revision answered, not whichever one was asked for. An agent that
  // named none and then wants to write down what it saw would otherwise have
  // nothing to pass as `expectedRevisionId` but a fresh read, which is a read
  // of something that may by then be different bytes.
  revisionId: link.revisionId,
  // What `describe_file` is about. Without it the loop does not close: an agent
  // can be shown a picture and have no way to say which picture it saw.
  artifactId: link.artifactId,
  size: link.size,
  checksumSha256: link.checksumSha256 ?? null,
  // Recorded as claimed, and not what decided whether this was shown: the
  // format came from the bytes.
  declaredMimeType: link.declaredMimeType ?? null,
  expiresAt: link.expiresAt ?? null,
})

/**
 * Reads the bytes back through the link that was just signed.
 *
 * Going through `get_download_url` rather than reaching for S3 directly is the
 * point of it. The deadline on ephemeral bytes is enforced in exactly one
 * function, and a second read path with its own idea of when bytes stop being
 * readable is how a deadline comes to mean two different things — so this path
 * has no idea of its own, and asks the one that does.
 */
const fetchBytes = async (url: string): Promise<Uint8Array> => {
  /*
   * Two bounds, on two different things.
   *
   * `Range` bounds what crosses the wire, and asks for one byte more than may be
   * shown: an oversized file then arrives as exactly that many bytes and is
   * refused for being that long, where asking for the limit exactly would hand
   * back a valid-looking header on top of half a picture. It is not part of a
   * presigned GET's signature, so adding it does not invalidate the URL; S3
   * answers 206 with the shorter body.
   *
   * `readCapped` bounds what lands in memory, which the first does not. `fetch`
   * decodes a `Content-Encoding` as it reads, so bytes that arrive small can
   * become large — and `arrayBuffer()`, which is what this used to call, does
   * the whole allocation before anything can look at how big it got.
   */
  const response = await fetch(url, {
    headers: { range: `bytes=0-${MAX_VIEWABLE_IMAGE_BYTES}` },
  })
  if (!response.ok) {
    throw new Error(`the bytes could not be read back (S3 answered ${response.status})`)
  }
  if (!response.body) return new Uint8Array(0)
  return readCapped(response.body, MAX_VIEWABLE_IMAGE_BYTES)
}

export const tools: Tool[] = [
  {
    name: 'review_vocabulary',
    description:
      'Where the tag vocabulary needs a hand. Returns evidence, never verdicts: two tags spelt ' +
      'alike that never appear together, a tag on so much of the workspace that it excludes ' +
      'almost nothing, a tag that has never appeared without another, a tag used once. Whether ' +
      'any of those mean what they look like is your judgement — the server cannot know whether ' +
      'two names mean one thing. Run it when the vocabulary has grown, or when asked to tidy up, ' +
      'and act on it with retag.',
    inputSchema: {
      type: 'object',
      properties: { limit: { type: 'integer', description: 'Signals to return. Defaults to 50.' } },
    },
    readOnly: true,
    handler: async (args, ctx) => callAppSync(reviewVocabulary, { ...args, actorId: ctx.actorId }),
  },
  {
    name: 'retag',
    description:
      'Rename a tag across the notes and tasks carrying it, or remove it by leaving `to` out. Files and directories are reported as skipped: their writes need the tree checks this does not make. This is how a tidy ' +
      'pass acts: merging two spellings of one concept, or clearing a tag so general it brought ' +
      'nothing to mind. Pass objectIds to change only some of them, which is how an over-broad ' +
      'tag gets split — read what carries it, decide which subset is which, and call this once ' +
      'per subset. Every object touched gets a revision: tidying is work, and it belongs in the ' +
      'history like any other. An object somebody changed mid-pass is skipped and reported, not ' +
      'forced. One pass rewrites a bounded number and tells you when more carry the tag, so a ' +
      `large merge is several calls — run it again and what was missed is still there. ${STORAGE_RULES}`,
    inputSchema: {
      type: 'object',
      properties: {
        from: { type: 'string', description: 'The tag as it is now.' },
        to: { type: 'string', description: 'What it becomes. Leave it out to remove the tag.' },
        objectIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Only these. Omit to change every object carrying the tag.',
        },
      },
      required: ['from'],
    },
    readOnly: false,
    handler: async (args, ctx) => callAppSync(retagMutation, { ...args, ...ctx }),
  },
  {
    name: 'suggest_tags',
    description:
      'Turn raw material into the tags this workspace uses, for the specific things you name. Send ' +
      'the output of `git remote get-url origin` if you are in a repository, the URLs you are ' +
      'working from, what a person calls this body of work, what kind of act this was, and whether ' +
      'it is still current — not tags you have already written. One repository lands on one tag ' +
      'whichever remote form you hold; one document lands on one tag however you reached it, and ' +
      'anything it could not use comes back with the reason. For each result it says whether the ' +
      'workspace already uses it and, when it does not, the established names closest to it, so ' +
      'the same work does not end up under two names. For the vocabulary in use, call orient — ' +
      'this answers only about the tags you asked about. Tags passed to create_object or ' +
      `record_progress are normalised the same way regardless. Name at most ${MAX_SUGGEST_CANDIDATES} ` +
      'things in one call, which is as many tags as an object will hold.',
    inputSchema: {
      type: 'object',
      properties: {
        gitRemote: { type: 'string', description: 'Verbatim output of `git remote get-url origin`.' },
        urls: {
          type: 'array',
          items: { type: 'string' },
          description: 'What this work is about: the document, ticket, dashboard or page you are working from.',
        },
        project: { type: 'string', description: 'What a person calls this body of work.' },
        type: {
          type: 'string',
          description: `What kind of act this was. Recognised: ${TYPES.join(', ')}. Common synonyms are mapped.`,
        },
        status: {
          type: 'string',
          description: `Whether this is still meant to be believed. Recognised: ${STATUSES.join(', ')}.`,
        },
        extra: {
          type: 'array',
          items: { type: 'string' },
          description: 'Anything else worth finding this by, as namespace:value (e.g. client:acme).',
        },
      },
    },
    readOnly: true,
    handler: async (args, ctx) => {
      const suggestion = suggestTags(args as Parameters<typeof suggestTags>[0])

      // Every namespace the candidates touch, looked up in one query each. This
      // is what turns normalisation into naming: the caller learns that a name
      // already exists before minting a second one for the same thing.
      const namespaces = Array.from(new Set(suggestion.tags.map(namespaceOf)))
      const known: KnownTag[] = (
        await withAtMostInFlight(namespaces, MAX_SUGGEST_LOOKUPS_IN_FLIGHT, async (namespace) => {
          const data = await callAppSync<{ listTags: { items: KnownTag[] } }>(listTags, {
            prefix: `${namespace}:`,
            limit: 200,
            actorId: ctx.actorId,
          })
          return data.listTags.items
        })
      ).flat()

      const byTag = new Map(known.map((entry) => [entry.tag, entry]))
      // Scoped to what the caller named. Returning the workspace vocabulary
      // here as well would make this and `orient` a confusable pair answering
      // the same question, which is the overlap the design refuses.
      return {
        tags: suggestion.tags,
        candidates: suggestion.tags.map((tag) => {
          const entry = byTag.get(tag)
          return {
            tag,
            established: Boolean(entry),
            count: entry?.count ?? 0,
            recentCount: entry?.recentCount ?? 0,
            lastUsedAt: entry?.lastUsedAt ?? null,
            // Names already in use for the same kind of thing. Prefer one of
            // these over a new name unless this really is something else.
            alternatives: entry ? [] : similarTags(tag, known),
          }
        }),
        dropped: suggestion.dropped,
      }
    },
  },
  {
    name: 'put_file',
    description:
      'Hand a small file to whoever else is working here, without deciding where it goes. It lands ' +
      'in a dated directory under tmp/ and comes back with that directory, which you can pass as ' +
      'bucket to keep a set of files together. Use it for what is being passed along — a ' +
      'screenshot, an export, something too small for a repository. Files that belong somewhere in ' +
      'the structure go through create_node instead, and anything over a megabyte through ' +
      'initiate_upload. What you write yourself — research, plans, progress — is a note, not a file: ' +
      'a file is not searched, and does not appear in the feed with its contents. ' +
      'The bytes stop being readable exactly a week later unless you pass retention: permanent, ' +
      'and are deleted soon after. The file itself does not go: its name, its tags and its ' +
      'revisions stay. That is what makes dropping something here cost no thought, and it is also ' +
      `why it is no place to put a secret, since what is written about a file outlives the file. ${STORAGE_RULES}`,
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'The display name, extension included.' },
        contentBase64: { type: 'string', description: 'The bytes, base64-encoded. Up to 1MB.' },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: 'How this will be found again — agents read by tag, not by walking the tree.',
        },
        bucket: { type: 'string', description: 'From a previous put_file, to group a set together.' },
        declaredMimeType: { type: 'string', description: 'Recorded as claimed; it decides nothing.' },
        retention: {
          type: 'string',
          enum: ['ephemeral', 'permanent'],
          description:
            'How long the bytes are readable. Defaults to ephemeral, which is a week — pass ' +
            'permanent for something meant to be kept. The period is not yours to choose; only ' +
            'which of the two this is.',
        },
      },
      required: ['name', 'contentBase64'],
    },
    readOnly: false,
    handler: async (args, ctx) => callAppSync(putFile, { ...args, ...ctx }),
  },
  {
    name: 'clarify_task',
    description:
      'Say what a captured line actually is: which state it belongs in, and what would make it ' +
      'finished. This is the step between capture and claim, and until it happens the task sits ' +
      'in inbox saying nothing about who does it or when it is done — claim_task refuses it ' +
      'there. The criteria go at the top of the body between markers, so clarifying again ' +
      'replaces them rather than leaving two answers to one question, and everything else ' +
      'written into the task is kept. Not for waiting, which is block_task and names who can ' +
      'answer, and not for done, which is complete_task and takes the evidence. Refused while ' +
      'another member holds it: what it is and what would finish it were agreed when they took ' +
      `it. ${STORAGE_RULES}`,
    inputSchema: {
      type: 'object',
      properties: {
        objectId: { type: 'string' },
        status: {
          type: 'string',
          enum: [...CLARIFIABLE_STATUSES],
          description:
            'next is actionable now, scheduled is not until its date, someday is not now and ' +
            'not forgotten. Putting a task away with someday releases your own hold on it.',
        },
        criteria: {
          type: 'string',
          description:
            'What would make this finished, concretely enough that somebody else could tell. A ' +
            'task whose completion only its author can judge is one only its author can do.',
        },
        forAgent: {
          type: 'boolean',
          description:
            'Whether an agent may take this (context:agent). Leave it out and the offer stands ' +
            'as it was — clarifying a date should neither make an offer nor withdraw one.',
        },
        dueAt: {
          type: 'string',
          description:
            'Required by scheduled, which says nothing without it. A calendar day, YYYY-MM-DD ' +
            '— a due date is a day, and an instant read in another zone is the day before.',
        },
      },
      required: ['objectId', 'status', 'criteria'],
    },
    readOnly: false,
    handler: async (args, ctx, _budget, askForLately) =>
      carrying(clarifyTask, { ...args, ...ctx }, askForLately),
  },
  {
    name: 'claim_task',
    description:
      'Take a task, in one call. It moves to next and is addressed to you — claim before you ' +
      'begin, not after. Only a task already in next can be taken: one in inbox has not been ' +
      'clarified, and scheduled and someday both mean not now. Refused if it was never offered ' +
      'to agents (context:agent), since silence is not an invitation, and refused if another ' +
      'member holds it. Holding is by member: it stops somebody else starting the same work, ' +
      `and it does not stop a second agent of your own. ${STORAGE_RULES}`,
    inputSchema: {
      type: 'object',
      properties: {
        objectId: { type: 'string' },
        note: { type: 'string', description: 'What you intend to do, if it is not obvious.' },
      },
      required: ['objectId'],
    },
    readOnly: false,
    handler: async (args, ctx, _budget, askForLately) =>
      carrying(claimTask, { ...args, ...ctx }, askForLately),
  },
  {
    name: 'complete_task',
    description:
      'Finish a task, in one call. It moves to done, stops being held by anyone, and is tagged ' +
      'finishedBy: with your member id — releasing the hold is what takes it out of what you owe, ' +
      'and that tag is what keeps it findable as something you did. Say in the ' +
      'note what actually came of it, so the next reader need not reconstruct it, and pass ' +
      'evidence when something here came of it — the finding you just wrote, the file you left ' +
      'behind. If you cannot tell whether it is finished, it did not say what finished meant — ' +
      'block_task instead and ask. A task that is already done is refused: what it closed ' +
      `against is recorded, and a second closing would say it closed against two things. ${STORAGE_RULES}`,
    inputSchema: {
      type: 'object',
      properties: {
        objectId: { type: 'string' },
        note: { type: 'string', description: 'What came of it, in a sentence or two.' },
        evidence: {
          type: 'string',
          description:
            'The objectId of what came of it, usually the finding you wrote at the end of the ' +
            'work. Kept as a link rather than a sentence, so somebody can later ask what this ' +
            'finding closed. It must exist and must not be the task itself.',
        },
      },
      required: ['objectId'],
    },
    readOnly: false,
    handler: async (args, ctx, _budget, askForLately) =>
      carrying(completeTask, { ...args, ...ctx }, askForLately),
  },
  {
    name: 'block_task',
    description:
      'Stop, and say what the task is waiting for. It moves to waiting. Two different things can ' +
      'be named, and they are not interchangeable: waitingOn is the person who can answer, and the ' +
      'task is addressed to them — this is how you escalate, by asking the question here rather ' +
      'than guessing. until is the event that has to happen, as a sentence or a URL, for a task ' +
      'waiting on a release, a reply from outside or a date, where there is nobody to address it ' +
      'to. Pass either, both or neither; putting an event in waitingOn invents a member and hands ' +
      'them your task. Nothing here goes and checks whether the event happened — orient shows you ' +
      'what is waiting and how many days since anybody touched it, and you decide. A task that is ' +
      'already done is refused: what it closed with is already on record, and a question about it ' +
      `belongs in a new task. ${STORAGE_RULES}`,
    inputSchema: {
      type: 'object',
      properties: {
        objectId: { type: 'string' },
        waitingOn: { type: 'string', description: 'The memberId who can answer.' },
        until: {
          type: 'string',
          description:
            'What has to happen before this can go on. A sentence or a URL, not a member: it ' +
            'becomes no tag and gives the task to nobody.',
        },
        note: { type: 'string', description: 'The question, stated so it can be answered.' },
      },
      required: ['objectId'],
    },
    readOnly: false,
    handler: async (args, ctx, _budget, askForLately) =>
      carrying(blockTask, { ...args, ...ctx }, askForLately),
  },
  {
    name: 'capture',
    description:
      'Write several things down at once. Pass items for the ones you have decided nothing ' +
      'about: one line per task, an item containing newlines becomes several, and they land in ' +
      'inbox with an empty body, waiting for somebody to say what they are. Pass decided for the ' +
      'ones you can already say what would finish — those land in next, ready to be worked on, ' +
      'and with forAgent another agent can take one straight away. Prefer decided whenever you ' +
      'can state the condition: a line left in inbox needs a second call before anybody can ' +
      'touch it, and that call is the one nobody makes. Reach for this when you are about to ' +
      'tell someone what is left: that list is the list that belongs here, and it belongs here ' +
      'before the message, not after. A date, or "not now", is clarify_task\'s job, not this ' +
      `one. All or nothing, at least one line between the two, and at most ${CAPTURE_MAX_ITEMS} ` +
      'lines in all — fewer the more anchors you pass, and fewer again for every line offered to ' +
      'agents, since each of those costs a row on every line; the refusal names the number that ' +
      `applied. ${STORAGE_RULES}`,
    inputSchema: {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          items: { type: 'string' },
          description:
            'One line per task, for what you have decided nothing about. A short phrase is ' +
            'enough; this is not the write-up.',
        },
        decided: {
          type: 'array',
          description:
            'The lines you can already say what would finish. A line sent here and in items is ' +
            'written once, as the decided one.',
          items: {
            type: 'object',
            properties: {
              line: {
                type: 'string',
                description: 'What the task is. One line: one criteria cannot finish two tasks.',
              },
              criteria: {
                type: 'string',
                description:
                  'What would make it finished, concretely enough that somebody else could tell ' +
                  `— at most ${CAPTURE_MAX_CRITERIA_LENGTH} characters. It goes at the top of ` +
                  'the task body, where clarify_task would have put it.',
              },
              forAgent: {
                type: 'boolean',
                description:
                  'True to offer it to agents, which is what lets one claim it. Leave it off and ' +
                  'the task is yours to do and yours to judge finished.',
              },
            },
            required: ['line', 'criteria'],
          },
        },
        anchors: {
          type: 'array',
          items: { type: 'string' },
          description:
            'What these are about: repo:, url: or project: tags, the same ones find_context and ' +
            'record_finding take, and kept as you give them. Up to 3. Every member can read the ' +
            'whole inbox without them; what an anchor adds is the route back — a line captured ' +
            'without one never reaches whoever picks up that repo or project next.',
        },
      },
      // Neither on its own: a call carrying only decided lines is as complete a
      // call as one carrying only items, and the refusal when both are empty
      // belongs to the resolver, which is where "there is nothing to capture"
      // has always been said.
    },
    readOnly: false,
    handler: async (args, ctx, _budget, askForLately) =>
      carrying(captureMutation, { ...args, ...ctx }, askForLately),
  },
  {
    name: 'list_tasks',
    description:
      'Tasks, either by tag or by status. With tags (or mine), the most recently touched come ' +
      'first — what is next *here*: in a context, on a project, addressed to you. With status ' +
      'alone it is the whole workspace in that status, due first and undated last; this is how ' +
      'you read a whole inbox. Pass mine to mean "addressed to me", or finished to mean "finished ' +
      'by me", without needing to know your own member id. Pass back the cursor to continue.',
    inputSchema: {
      type: 'object',
      properties: {
        tags: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Every one must be present. E.g. ["context:agent", "project:alayashiki"]. ' +
            '"finishedBy:<memberId>" is what that member has finished, which mine cannot answer: ' +
            'mine is an address, and a finished task is addressed to nobody. For your own, pass ' +
            'finished rather than this — your member id is not something you are told.',
        },
        mine: { type: 'boolean', description: 'Only tasks addressed to you.' },
        finished: {
          type: 'boolean',
          description:
            'Only tasks you finished. The server builds the finishedBy: tag from your member id, ' +
            'which you are never told — this is the only way to ask it. Cannot be combined with ' +
            'mine: finishing a task releases your hold on it, so nothing is ever both.',
        },
        status: {
          type: 'string',
          enum: [...TASK_STATUSES],
          description: 'One status. Required when you give none of tags, mine or finished.',
        },
        unheld: {
          type: 'boolean',
          description:
            'Only tasks nobody holds. This is how you read past the first few of what orient ' +
            'offers to agents: pass tags ["context:agent"], status "next", and the cursor orient ' +
            'gave you. Needs tags, and cannot be combined with mine.',
        },
        limit: { type: 'integer' },
        cursor: { type: 'string', description: 'From a previous call, to read on.' },
      },
    },
    readOnly: true,
    handler: async (args, ctx) => {
      const { tags, mine, finished, unheld } = args as {
        tags?: string[]
        mine?: boolean
        finished?: boolean
        unheld?: boolean
      }
      // Two drives, one tool: a second listing tool would only make the caller
      // choose between them, and choosing wrong is silent. `mine` and
      // `finished` are tags the server builds, so both belong to the tag drive
      // even when the caller named no tag of its own.
      if ((tags && tags.length > 0) || mine || finished) {
        return callAppSync(listTasksByTag, { ...args, actorId: ctx.actorId })
      }
      if (!(args as { status?: string }).status) {
        throw new Error('give tags, or mine: true, or finished: true, or a status')
      }
      // The status-only drive is `byStatusDue`, which hydrates and filters
      // elsewhere and knows nothing about who holds what. Answering as though
      // the filter had applied would hand back tasks somebody else is working
      // on to a caller that asked not to see them.
      if (unheld) {
        throw new Error('unheld needs tags: e.g. tags: ["context:agent"], status: "next"')
      }
      return callAppSync(listTasksByStatus, { ...args, actorId: ctx.actorId })
    },
  },
  {
    name: 'list_directory',
    description:
      'What is directly inside a directory. Returns each entry\'s display name paired with the ' +
      'objectId that is its identity — names are not unique within a directory, so every other ' +
      'operation takes the id, never a path. The root directory\'s id is "root".',
    inputSchema: {
      type: 'object',
      properties: {
        parentObjectId: { type: 'string', description: 'The directory to list. "root" for the top.' },
        limit: { type: 'integer' },
        cursor: { type: 'string' },
      },
      required: ['parentObjectId'],
    },
    readOnly: true,
    handler: async (args, ctx) => callAppSync(listDirectory, { ...args, actorId: ctx.actorId }),
  },
  {
    name: 'create_node',
    description:
      `Create a file or a directory inside an existing directory. ${STORAGE_RULES}`,
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['file', 'directory'] },
        parentObjectId: { type: 'string', description: 'The directory to create it in. "root" for the top.' },
        title: { type: 'string', description: 'The display name. Unicode is kept as written.' },
        content: { type: 'string', description: 'For files: the body, up to 64KB of UTF-8.' },
        tags: { type: 'array', items: { type: 'string' } },
      },
      required: ['kind', 'parentObjectId', 'title'],
    },
    readOnly: false,
    handler: async (args, ctx) => callAppSync(createNode, { ...args, ...ctx }),
  },
  {
    name: 'rename_node',
    description:
      'Rename a file or directory. The display name and the key it is found by change together. ' +
      `The root cannot be renamed. ${STORAGE_RULES}`,
    inputSchema: {
      type: 'object',
      properties: {
        objectId: { type: 'string' },
        expectedRevisionId: { type: 'string' },
        title: { type: 'string' },
      },
      required: ['objectId', 'expectedRevisionId', 'title'],
    },
    readOnly: false,
    handler: async (args, ctx) => callAppSync(renameNode, { ...args, ...ctx }),
  },
  {
    name: 'move_node',
    description:
      'Move a file or directory into another directory. A directory cannot be moved inside itself ' +
      'or its own descendants, and the check holds even if another agent is moving something at ' +
      'the same time. The root cannot be moved. A file still waiting for its upload is in no ' +
      'directory yet and cannot be moved either: finish the upload, or delete it. ' +
      `${STORAGE_RULES}`,
    inputSchema: {
      type: 'object',
      properties: {
        objectId: { type: 'string' },
        expectedRevisionId: { type: 'string' },
        newParentObjectId: { type: 'string' },
      },
      required: ['objectId', 'expectedRevisionId', 'newParentObjectId'],
    },
    readOnly: false,
    handler: async (args, ctx) => callAppSync(moveNode, { ...args, ...ctx }),
  },
  {
    name: 'delete_node',
    description:
      'Delete a file, or an empty directory. A directory with anything in it is refused — empty it ' +
      'first. Deletion leaves a tombstone: the revisions remain readable, through list_revisions ' +
      `and get_object with a revisionId. ${STORAGE_RULES}`,
    inputSchema: {
      type: 'object',
      properties: {
        objectId: { type: 'string' },
        expectedRevisionId: { type: 'string' },
      },
      required: ['objectId', 'expectedRevisionId'],
    },
    readOnly: false,
    handler: async (args, ctx) => callAppSync(deleteNode, { ...args, ...ctx }),
  },
  {
    name: 'initiate_upload',
    description:
      'Reserve an upload for an existing file node, and get a URL to PUT the bytes to. Send the ' +
      'base64 SHA-256 of the exact bytes: the signature covers it, so S3 rejects anything else, ' +
      'and it is checked again when you commit. Send the headers in requiredHeaders with the PUT ' +
      'or the signature will not match. Up to 100MB, one request — no multipart yet. Then call ' +
      'complete_upload: until you do, nothing points at the bytes and they are cleaned up. ' +
      'The bytes are kept indefinitely unless you pass retention: ephemeral, which stops them ' +
      `being readable exactly a week later and leaves the file, its name and its revisions behind. ${STORAGE_RULES}`,
    inputSchema: {
      type: 'object',
      properties: {
        objectId: { type: 'string', description: 'A node of kind "file" — create_node makes one.' },
        size: { type: 'integer', description: 'Exact byte length.' },
        checksumSha256: { type: 'string', description: 'Base64-encoded SHA-256 of the bytes.' },
        declaredMimeType: {
          type: 'string',
          description: 'Recorded as claimed and never verified; it decides nothing.',
        },
        retention: {
          type: 'string',
          enum: ['ephemeral', 'permanent'],
          description:
            'How long the bytes are readable. Defaults to permanent here, because a node somebody ' +
            'placed in the tree is one they decided to keep. Pass ephemeral for a week.',
        },
      },
      required: ['objectId', 'size', 'checksumSha256'],
    },
    readOnly: false,
    handler: async (args, ctx) => callAppSync(initiateUpload, { ...args, actorId: ctx.actorId }),
  },
  {
    name: 'complete_upload',
    description:
      'Commit an upload once the bytes are in place. Verifies what was actually stored against ' +
      'what you declared, then writes a revision naming that exact version — so this revision ' +
      `keeps resolving to these bytes even after the file is replaced later. ${STORAGE_RULES}`,
    inputSchema: {
      type: 'object',
      properties: {
        artifactId: { type: 'string', description: 'From initiate_upload.' },
        objectId: { type: 'string' },
        expectedRevisionId: { type: 'string', description: 'The file\'s currentRevisionId.' },
      },
      required: ['artifactId', 'objectId', 'expectedRevisionId'],
    },
    readOnly: false,
    handler: async (args, ctx) => callAppSync(completeUpload, { ...args, ...ctx }),
  },
  {
    name: 'get_download_url',
    description:
      'A short-lived link to a file\'s bytes. Defaults to the current revision; pass a revisionId ' +
      'to read what an earlier one recorded, which still resolves to the bytes of its own time. ' +
      'A revision whose bytes were ephemeral and have expired is refused rather than returned ' +
      'empty; the file and everything written about it are still there to read.',
    inputSchema: {
      type: 'object',
      properties: {
        objectId: { type: 'string' },
        revisionId: { type: 'string' },
      },
      required: ['objectId'],
    },
    readOnly: true,
    handler: async (args, ctx) => callAppSync(getDownloadUrl, { ...args, actorId: ctx.actorId }),
  },
  {
    name: 'view_file',
    description:
      'Look at a file, rather than at a link to it. A PNG or JPEG comes back as an image you can ' +
      'actually see, with its metadata beside it; anything else comes back as that same metadata ' +
      'and a download link, with a reason saying which limit it met — unsupported_format, ' +
      'oversized, dimensions_over_limit, unreadable_dimensions or response_budget. It never fails ' +
      'silently, so a link in the answer means the bytes exist and are not something to show. ' +
      'The declared MIME type decides nothing here; the format is read from the bytes. Use ' +
      'get_download_url when you want the link itself — to hand on, or to fetch with your own ' +
      'tools. A revision whose bytes were ephemeral and have expired is refused by both. ' +
      'The metadata names the revision that answered and the bytes it showed you, which is what ' +
      'describe_file takes to write down what this turned out to be.',
    inputSchema: {
      type: 'object',
      properties: {
        objectId: { type: 'string' },
        revisionId: {
          type: 'string',
          description: 'Defaults to the current revision. An earlier one still shows its own bytes.',
        },
      },
      required: ['objectId'],
    },
    readOnly: true,
    handler: async (args, ctx, budgetRemaining) => {
      const objectId = String(args.objectId)
      const revisionId = args.revisionId === undefined || args.revisionId === null
        ? undefined
        : String(args.revisionId)

      // This is also where an expired revision is refused, by the same function
      // and with the same words as get_download_url. Nothing about the deadline
      // is decided here.
      const { getDownloadUrl: link } = await callAppSync<{ getDownloadUrl: DownloadLink }>(
        getDownloadUrl,
        { objectId, revisionId, actorId: ctx.actorId },
      )
      const metadata = fileMetadata(objectId, link)
      const asLink = (reason: string, message: string) => ({
        metadata,
        url: link.url,
        expiresInSeconds: link.expiresInSeconds,
        reason,
        message,
      })

      // Asked before the download, against the size the commit verified, so a
      // hundred megabytes is refused without being moved anywhere first.
      const declared = carryableBytes(link.size, budgetRemaining)
      if (!declared.ok) return asLink(declared.reason, declared.message)

      const bytes = await fetchBytes(link.url)
      // And asked again about what actually arrived. Same rule, same function;
      // the recorded size and the object are written by different steps, and the
      // limit is worth being true of the bytes in hand rather than of a number.
      const arrived = carryableBytes(bytes.length, budgetRemaining)
      if (!arrived.ok) return asLink(arrived.reason, arrived.message)

      const verdict = inspectImage(bytes)
      if (!verdict.ok) return asLink(verdict.reason, verdict.message)

      return {
        [IMAGE_DATA_FIELD]: Buffer.from(bytes).toString('base64'),
        [IMAGE_TYPE_FIELD]: verdict.mediaType,
        metadata: { ...metadata, width: verdict.width, height: verdict.height },
      }
    },
  },
  {
    name: 'describe_file',
    description:
      'Write back what a file turned out to be, once you have looked at it. Until somebody does, ' +
      'a file is a name and nothing else: uploads leave its body empty, so the change feed shows ' +
      'nothing about it and nobody can tell what it is without fetching the bytes again. What you ' +
      'write here becomes its snippet, and it outlives the bytes — an ephemeral file stops being ' +
      'readable after a week, and the description of it stays. Say what the file is and what is ' +
      'in it, the way you would to somebody who will never open it. ' +
      'Pass the artifactId you were shown alongside expectedRevisionId, because a description ' +
      'belongs to one particular stretch of bytes: replacing a file writes a new version, and a ' +
      'description that did not name which version it was about would sooner or later be read as ' +
      'a description of bytes nobody has seen. Both are checked at once, so if either the file or ' +
      'its bytes moved while you were looking, this fails as a conflict — look again and describe ' +
      `what it names now, rather than re-sending what you wrote. ${STORAGE_RULES}`,
    inputSchema: {
      type: 'object',
      properties: {
        objectId: { type: 'string' },
        artifactId: {
          type: 'string',
          description: 'The bytes you looked at, from view_file or get_download_url.',
        },
        expectedRevisionId: { type: 'string', description: 'The revision you read.' },
        content: { type: 'string', description: 'What the file is. Prose, not a label.' },
      },
      required: ['objectId', 'artifactId', 'expectedRevisionId', 'content'],
    },
    readOnly: false,
    handler: async (args, ctx) => callAppSync(describeFile, { ...args, ...ctx }),
  },
  {
    name: 'find_context',
    description:
      'What this workspace already knows about something, and what is still owed on it, before ' +
      'you plan work on it again. Pass anchors — repo:, url: or project: tags, the ones ' +
      'suggest_tags returns — and kinds: ["note","task"], and it comes back with everything ' +
      'recorded against them, each marked current or superseded, and ' +
      'with the open tasks carrying the same anchors, newest first. Call it when you pick up a ' +
      'non-trivial task, before investigating or planning: the work may already have been done, ' +
      'or already be somebody\'s. ' +
      'Omit types and nothing is filtered out by type: a note carrying no type at all comes back ' +
      'too, so an empty answer means nothing is recorded under that anchor rather than nothing ' +
      'of the types you happened to name. Name types to narrow it — the work log a project\'s ' +
      `record_progress entries go into carries type:${EVENT_TYPE}, so naming the types you want ` +
      'is how you read the findings without the log in the way. ' +
      'A task row says what you may do with it in availability — claim_task only what says ' +
      'available; needsClarification is in the inbox and wants a person, notOffered was never ' +
      'offered to agents, notNow is not actionable yet, heldByOther is somebody else\'s. ' +
      'Files are answered only when kinds names them, and a row for one carries what ' +
      'describe_file wrote about it in snippet, its mimeType and sizeBytes, and status: ' +
      'readable, expired (the record and the description remain, the bytes are gone) or empty. ' +
      `Asked for beside notes or tasks, a page carries at most ${MIXED_ANSWER_FILE_LIMIT} of ` +
      'them and drops the rest of that page\'s files rather than push a finding out; ' +
      'kinds: ["file"] pages through every one of them. Titles ' +
      'and snippets only; use get_object for the ones that matter, get_download_url for the ' +
      'bytes. If a cursor comes back there is more behind it — pass it here again to read on.',
    inputSchema: {
      type: 'object',
      properties: {
        anchors: {
          type: 'array',
          items: { type: 'string' },
          maxItems: MAX_CONTEXT_ANCHORS,
          description: `repo:, url: or project: tags identifying what the work is about. At most ${MAX_CONTEXT_ANCHORS}.`,
        },
        types: {
          type: 'array',
          // Generated from the constant, the same way `kinds` is: a type the
          // vocabulary gains and this list does not is one suggest_tags
          // recommends and nothing can then ask for.
          items: { type: 'string', enum: [...CONTEXT_TYPES] },
          description:
            'Which types to narrow to. Leave it out and nothing is filtered by type, including ' +
            'the notes that carry none. Applies to notes only — a task has no type.',
        },
        kinds: {
          type: 'array',
          items: { type: 'string', enum: [...CONTEXT_KINDS] },
          // Said from the constant rather than written out, because a
          // description that is one release behind the behaviour is worse than
          // none: it is read as a fact about what will come back.
          description: CONTEXT_DEFAULT_INCLUDES_TASKS
            ? 'Defaults to both. Naming types without this asks for notes alone.'
            : 'Pass ["note","task"] for both — for now, naming neither this nor types asks ' +
              'for notes alone, while session hooks installed before tasks were answerable ' +
              'are still in use.',
        },
        limit: {
          type: 'integer',
          description:
            'How many notes and tasks. Up to 100, and 20 by default. Files ride along beside ' +
            `it rather than inside it, so a mixed page may come back with up to ${MIXED_ANSWER_FILE_LIMIT} ` +
            'more rows than this.',
        },
        cursor: { type: 'string', description: 'The cursor from the previous page.' },
      },
      required: ['anchors'],
    },
    readOnly: true,
    handler: async (args, ctx, _budget, askForLately) =>
      carrying(findContext, { ...args, actorId: ctx.actorId }, askForLately),
  },
  {
    name: 'record_finding',
    description:
      'Record what an investigation or a plan concluded, so the next piece of work on the same ' +
      'thing starts from it rather than repeating it. Call it when a phase ends — the research is ' +
      'done, the plan is settled, the decision is made, the review is written, the incident is ' +
      'over — not while still ' +
      `working; use record_progress for that. There is no type:${EVENT_TYPE} here and this tool ` +
      `refuses it: a ${EVENT_TYPE} entry is what happened, record_progress appends it to the ` +
      'project\'s one work log, and nothing retires it. Anything previously recorded as current for the same ' +
      'anchors, type and subject is marked superseded automatically, and the new entry links back ' +
      'to it, so nobody has to remember to retire the old one. Anything it could not retire comes ' +
      'back in notSuperseded with the reason, and that one matters: two findings both saying they ' +
      'are current about one subject leave the next reader unable to choose. The next finding ' +
      'about that subject retires both, or you can do it now with update_object, taking ' +
      'status:current off the one that is out of date. ' +
      'Keep one living document per subject and record a new version when it changes, rather than ' +
      'adding a second document beside it — every earlier version stays readable in the revision ' +
      'history, so consolidating loses nothing. Open with a paragraph that stands on its own: that ' +
      'is what find_context shows, and what another agent judges before spending a read on the ' +
      'rest. If it grows past one sitting, split it by a narrower anchor rather than letting it ' +
      'sprawl. ' +
      CLOSING_WHAT_IT_FINISHED +
      `${STORAGE_RULES}`,
    inputSchema: {
      type: 'object',
      properties: {
        anchors: {
          type: 'array',
          items: { type: 'string' },
          maxItems: MAX_CONTEXT_ANCHORS,
          description:
            'repo:, url: or project: tags, and only those three. At least one — without it nothing ' +
            `can find this again — and at most ${MAX_CONTEXT_ANCHORS}, the same cap find_context ` +
            'reads under: retiring what this replaces costs one exact read per anchor.',
        },
        type: {
          type: 'string',
          // Every type the vocabulary has except the one event type, generated
          // so that the schema and what the resolver accepts cannot drift.
          enum: [...DURABLE_TYPES],
          description:
            'What kind of record this is. Each of these says what is true now about its ' +
            'subject, which is what makes a later one of the same type retire it.',
        },
        title: { type: 'string' },
        content: {
          type: 'string',
          description:
            'What was concluded and why, in enough detail that someone else could act on it without ' +
            'redoing the work. Open with a self-contained paragraph: it becomes the snippet others see.',
        },
        holds: {
          type: 'string',
          enum: [...FINDING_HOLDS],
          description:
            'How widely this holds. "here" is specific to this project; "organization" is how this ' +
            'organization does it and could differ elsewhere; "anywhere" is true beyond any one ' +
            'organization. The answer decides which connected workspaces should also have it, and ' +
            'the reply tells you which — a claim nobody is asked to make is one nobody makes.',
        },
        originRef: {
          type: 'string',
          description:
            'When writing a copy of something first recorded elsewhere: the workspaceRef it was ' +
            'FIRST recorded in, not the one you copied from. Pass originObjectId with it.',
        },
        originObjectId: { type: 'string', description: 'Its objectId in that workspace.' },
        subject: {
          type: 'string',
          description:
            'What this is about, in a word or two — the same words as last time when it is the ' +
            'same subject, because that is what retires the previous version. Anchors say where a ' +
            'record is filed; two decisions about one project are not one subject, and treating ' +
            'them as one retires the wrong document.',
        },
        completes: COMPLETES_ARGUMENT,
      },
      required: ['anchors', 'type', 'title', 'content', 'holds', 'subject'],
    },
    readOnly: false,
    handler: async (args, ctx, _budget, askForLately) =>
      carrying(recordFinding, { ...args, ...ctx }, askForLately),
  },
  {
    name: 'orient',
    description:
      'How this workspace is actually being used: the workspace guide, your own guide, what you ' +
      'have worked on recently, what others have, and the tag vocabulary in use with counts. The ' +
      'same payload arrives in the server instructions when a session connects, so call this to ' +
      'refresh it after long work — or use get_updates for just what is new. Nothing here is ' +
      'summarised: read the guides before writing, and take tags from the vocabulary rather than ' +
      'inventing near-duplicates.',
    inputSchema: {
      type: 'object',
      properties: { limit: { type: 'integer', description: 'Rows per section. Defaults to 15.' } },
    },
    readOnly: true,
    handler: async (args, ctx) => callAppSync(orientQuery, { ...args, actorId: ctx.actorId }),
  },
  {
    name: 'get_updates',
    description:
      'What has changed in this workspace since a cursor, oldest first — including what other ' +
      'people and their agents have written. Returns titles, snippets and tags only, so it is cheap ' +
      'to call: scan it, and read in full only what touches your own work. Deletions appear with ' +
      'deleted=true. Call it when you start a piece of work, and again during long work — others ' +
      'write while you do. Pass back the cursor you received to see only what is new since then.',
    inputSchema: {
      type: 'object',
      properties: {
        since: { type: 'string', description: 'Cursor from a previous call. Omit for the oldest changes.' },
        limit: { type: 'integer', description: 'Up to 100. Defaults to 50.' },
      },
    },
    readOnly: true,
    handler: async (args, ctx) => callAppSync(listChanges, { ...args, actorId: ctx.actorId }),
  },
  {
    name: 'record_progress',
    description:
      'Append what you just did to a project\'s work log, so other agents working on the same ' +
      'project can pick it up. One call — no revision id to carry, and a concurrent write by ' +
      'another agent is resolved for you. Write it when you finish a meaningful step, not every ' +
      'turn: a summary another agent could act on, rather than a transcript. Entries are events: ' +
      'keep them short and never revise them. What is true rather than what happened belongs in ' +
      'record_finding instead. ' +
      CLOSING_WHAT_IT_FINISHED +
      `${STORAGE_RULES}`,
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Which project this belongs to. Reused across sessions and agents.' },
        summary: { type: 'string', description: 'One or two sentences another agent could act on.' },
        detail: { type: 'string', description: 'Optional specifics: decisions made, what is left, what to avoid.' },
        completes: COMPLETES_ARGUMENT,
        anchors: {
          type: 'array',
          items: { type: 'string' },
          maxItems: 5,
          description:
            'What this step was about: repo:, url: or project: tags, the same ones find_context ' +
            'takes. They decide which open tasks come back, and are not stored on the log — a tag ' +
            'per call would fill it. Without them the project name stands in.',
        },
      },
      required: ['project', 'summary'],
    },
    readOnly: false,
    handler: async (args, ctx, _budget, askForLately) =>
      carrying(recordProgress, { ...args, ...ctx }, askForLately),
  },
  {
    name: 'list_objects',
    // Narrow by default, widened on request: a listing returns metadata and a
    // snippet, never bodies, which keeps an agent's context from filling up
    // with text it did not ask for.
    description:
      'List notes or tasks, newest first. Returns titles and snippets only — call get_object for a body. ' +
      'Pass the returned cursor to continue; a short page is normal, and only a missing cursor means there is no more.',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['note', 'task'], description: 'Which kind to list.' },
        limit: { type: 'integer', description: 'Up to 100. Defaults to 25.' },
        cursor: { type: 'string', description: 'Cursor from a previous call.' },
      },
      required: ['kind'],
    },
    readOnly: true,
    handler: async (args, ctx) => callAppSync(listObjects, { ...args, actorId: ctx.actorId }),
  },
  {
    // `search_titles`, not `search`: the name is the first thing read and the
    // only part that is read every time, so it says what is searched. A tool
    // called `search` promises the thing this cannot do, and the correction
    // would be in a description nobody re-reads.
    name: 'search_titles',
    description:
      'Find a note or task by the beginning of its title, for when you know roughly what it was ' +
      'called. Pass prefix — the first characters, capitalised however you like — and the matches ' +
      'come back in title order, titles and snippets only; call get_object for a body. ' +
      '**It matches the start of a title and nothing else.** "design" finds "Design notes" and ' +
      'does not find "The design notes": the middle of a title is not matched, and no body text ' +
      'is searched at all — nothing here indexes bodies, so a word that appears only inside a ' +
      'note cannot be found by this or by any other call. An empty answer therefore means ' +
      'nothing starts with those characters, not that nothing here is about them. ' +
      'Three tools answer three different questions: find_context says what is already recorded ' +
      'about a repo, a URL or a project and is the one to call before planning work; list_objects ' +
      'says what is here, newest first; this one says where the thing you half-remember the name ' +
      'of went. If you are looking for work on a subject rather than for one object, use ' +
      'find_context. ' +
      'kinds defaults to ["note","task"] — name file or directory to search those titles instead, ' +
      'though a file is more easily found with list_directory. A prefix that is blank, or only ' +
      'whitespace, is refused rather than read as everything. Pass the returned cursor to ' +
      'continue; a short page is normal, and only a missing cursor means there is no more.',
    inputSchema: {
      type: 'object',
      properties: {
        prefix: {
          type: 'string',
          description: 'The first characters of the title. Case and width do not matter.',
        },
        kinds: {
          type: 'array',
          items: { type: 'string', enum: [...OBJECT_KINDS] },
          description: `Which kinds to search. Defaults to ${TITLE_SEARCH_DEFAULT_KINDS.join(' and ')}.`,
        },
        limit: { type: 'integer', description: 'Up to 100. Defaults to 25.' },
        cursor: { type: 'string', description: 'Cursor from a previous call.' },
      },
      required: ['prefix'],
    },
    readOnly: true,
    handler: async (args, ctx) => callAppSync(searchTitles, { ...args, actorId: ctx.actorId }),
  },
  {
    name: 'list_revisions',
    // Metadata only, bodies through get_object: a history is read as a list,
    // and twenty bodies arriving because twenty versions exist is the context
    // of the one that was wanted spent on the nineteen that were not.
    description:
      'The history of one object, newest first: who wrote each revision, when, and how many bytes ' +
      'it carried. Pass a revisionId back to get_object to read that version of the body — which ' +
      'is how an overwritten guide, or a work-log entry trimmed out of the current snapshot, is ' +
      'read back. Pass the returned cursor to continue; only a missing cursor means there is no more.',
    inputSchema: {
      type: 'object',
      properties: {
        objectId: { type: 'string' },
        limit: { type: 'integer', description: 'Up to 100. Defaults to 50.' },
        cursor: { type: 'string', description: 'Cursor from a previous call.' },
      },
      required: ['objectId'],
    },
    readOnly: true,
    handler: async (args, ctx) => callAppSync(listRevisions, { ...args, actorId: ctx.actorId }),
  },
  {
    name: 'get_object',
    description:
      'Read one note or task in full, with its tags and its current revision id. ' +
      'The revision id is what an update must pass back as expected_revision_id. ' +
      'With revisionId, reads that older version of the body instead — the one place a deleted ' +
      "object is still readable, since deletion leaves its revisions intact. The answer's title " +
      "and tags are the object's as it stands now either way: a revision stores a body and no " +
      'title. A revision whose content has been destroyed comes back with redactedAt saying when, ' +
      'and no content — which is a different thing from a revision that said nothing.',
    inputSchema: {
      type: 'object',
      properties: {
        objectId: { type: 'string' },
        revisionId: {
          type: 'string',
          description: 'A revision from list_revisions. Omit for the current body.',
        },
      },
      required: ['objectId'],
    },
    readOnly: true,
    handler: async (args, ctx) => callAppSync(getObject, { ...args, actorId: ctx.actorId }),
  },
  {
    name: 'create_object',
    description:
      'Create a note or a task. Writing a task, open the body with what would make it finished, ' +
      'concretely enough that someone else could tell — a task whose completion only its author ' +
      'can judge is one only its author can do. Offering one for an agent to take is clarify_task ' +
      'rather than a tag passed here: a task that is next and context:agent is refused, because ' +
      'what would finish it is written by clarify_task and by no other route. Without the tag a ' +
      `task reads as someone's own. ${STORAGE_RULES}`,
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['note', 'task'] },
        title: { type: 'string' },
        content: { type: 'string', description: 'Body text. Up to 64KB of UTF-8.' },
        tags: { type: 'array', items: { type: 'string' } },
        status: {
          type: 'string',
          enum: [...TASK_STATUSES],
          description:
            'Tasks only. Defaults to inbox — captured, not yet decided on. Use next only for what ' +
            'is actionable now.',
        },
        dueAt: {
          type: 'string',
          description:
            'Tasks only. A calendar day, YYYY-MM-DD — a due date is a day, and an instant read ' +
            'in another zone is the day before.',
        },
      },
      required: ['kind', 'title'],
    },
    readOnly: false,
    handler: async (args, ctx, _budget, askForLately) =>
      carrying(createObject, { ...args, ...ctx }, askForLately),
  },
  {
    name: 'update_object',
    description:
      `Write a new revision of a note or task's title, content or tags. Pass the currentRevisionId ` +
      `you last read as expectedRevisionId: if someone else changed it since, the call fails as a ` +
      `conflict instead of overwriting their work. Does not take a task's status or dueAt — those ` +
      `move through claim_task, complete_task, block_task and clarify_task instead, and each of ` +
      `those is also where the task's holder is checked; a status carried in here would skip that ` +
      `check. ${STORAGE_RULES}`,
    inputSchema: {
      type: 'object',
      properties: {
        objectId: { type: 'string' },
        expectedRevisionId: { type: 'string', description: 'The revision you read.' },
        title: { type: 'string' },
        content: { type: 'string' },
        tags: { type: 'array', items: { type: 'string' } },
      },
      required: ['objectId', 'expectedRevisionId'],
    },
    readOnly: false,
    handler: async (args, ctx, _budget, askForLately) => {
      // The schema already leaves these out, but a caller can send whatever it
      // likes: `tools/call` hands `arguments` to this handler unexamined, so an
      // agent copying an older call, or a client that never looked at the
      // schema, would otherwise change a task's status here and skip the
      // holder check that claim_task, complete_task, block_task and
      // clarify_task each make before they allow it — done, waiting, and
      // next/scheduled/someday all have a tool of their own for exactly this
      // reason, and letting either field through here would duplicate one of
      // them without its guard.
      if ('status' in args) {
        throw new Error(
          'update_object does not take status: use complete_task for done, block_task for ' +
            'waiting, or clarify_task for next, scheduled or someday.',
        )
      }
      if ('dueAt' in args) {
        throw new Error('update_object does not take dueAt: use clarify_task to set it.')
      }
      return carrying(updateObject, { ...args, ...ctx }, askForLately)
    },
  },
  {
    name: 'delete_object',
    description:
      'Mark a note or task deleted. It leaves the listings but its revisions remain readable — ' +
      'list_revisions still answers for it, and get_object with a revisionId reads any of those ' +
      `bodies back. Nothing here erases history. ${STORAGE_RULES}`,
    inputSchema: {
      type: 'object',
      properties: {
        objectId: { type: 'string' },
        expectedRevisionId: { type: 'string' },
      },
      required: ['objectId', 'expectedRevisionId'],
    },
    readOnly: false,
    handler: async (args, ctx) => callAppSync(deleteObject, { ...args, ...ctx }),
  },
]

export const toolByName = new Map(tools.map((tool) => [tool.name, tool]))

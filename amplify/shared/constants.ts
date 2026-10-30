/**
 * Deployment-level constants.
 *
 * A deployment serves exactly one workspace, so the *value* of `workspaceId` is
 * a constant compiled into the backend — not configuration, not a deploy-time
 * argument. The field stays real on every workspace-scoped model; only its
 * value is fixed in the first slice.
 */
export const WORKSPACE_ID = 'ws-default'

/** The root directory is a real Object with a fixed id, created at bootstrap. */
export const ROOT_OBJECT_ID = 'root'

/**
 * The workspace guide: conventions everyone relies on.
 *
 * An ordinary note with a reserved id, so it inherits revisions, participation
 * and the audit trail — "who changed the conventions, and when" is answered by
 * machinery that already exists.
 */
export const WORKSPACE_GUIDE_OBJECT_ID = 'guide-workspace'

/**
 * Where light file sharing lands.
 *
 * A reserved directory, so handing a file to another agent needs no decision
 * about placement. The structured tree is for what a person has decided
 * belongs somewhere; this is for what is being passed along.
 */
export const TEMP_DIRECTORY_OBJECT_ID = 'tmp'

/** How large a file may be when its bytes travel inline rather than through a presigned PUT. */
export const MAX_INLINE_FILE_BYTES = 1024 * 1024

/**
 * How long ephemeral bytes are readable, and it is not negotiable.
 *
 * One constant rather than an argument. Letting the uploader choose a lifetime
 * means the uploader thinks about a lifetime on every upload, and thinking
 * about it is the cost that "just drop it here" exists to remove — a choice
 * offered is a choice that has to be made. Seven days is long enough to hand
 * something over and short enough that nobody treats it as storage.
 *
 * It is exact in the direction that matters, and only there. At seven days
 * every read path refuses, and a link handed out before then was already capped
 * at the seconds it had left — so nothing reads the bytes after this, whatever
 * else is true.
 *
 * Deleting them is a separate and weaker claim, and worth stating as the weaker
 * one. The sweep takes them oldest deadline first, as far as its share of an
 * hourly run allows. Should more come due in an hour than a run can take, the
 * backlog drains in that same order — and nothing waiting in it is readable,
 * because that stopped at the deadline and does not resume.
 */
export const EPHEMERAL_RETENTION_DAYS = 7

/**
 * How long a file's bytes are kept — a property of the bytes, not of the file.
 *
 * Uploading with an expiry does not make the file temporary. Its name, its
 * tags, its revisions and whatever an agent wrote about it stay forever; only
 * the bytes go. That is worth being exact about in both directions: it is why
 * dropping a screenshot here is nothing to think about, and it is why this is
 * not a place to throw a secret — a description of the contents outlives the
 * contents.
 */
export const RETENTIONS = ['ephemeral', 'permanent'] as const
export type Retention = (typeof RETENTIONS)[number]

/**
 * How long a reservation holds a key before its bytes may be collected.
 *
 * It bounds an upload: `initiateUpload` hands out a PUT URL good for 900
 * seconds, and the commit that follows it is one round trip. An hour is
 * generous on purpose — a window too tight would let collection take bytes a
 * slow but honest writer was still about to name, and there is nothing to gain
 * by cutting it fine.
 */
export const RESERVATION_MS = 60 * 60 * 1000

/** A member's own guide: how they work, not what others must do. */
export const personalGuideObjectId = (memberId: string): string => `guide-${memberId}`

/**
 * How much of a guide `orient` will hand back when it is asked directly.
 *
 * The instructions no longer carry a guide's body at all — they carry its title
 * and its id, because two guides at four thousand characters each is eight
 * thousand of a sixteen thousand byte payload, spent on text the session may
 * never need. An agent that wants one calls `get_object`.
 */
export const GUIDE_CHARACTER_CAP = 4000

/**
 * What a workspace's own description may come to, in UTF-8 bytes.
 *
 * The label and every project in the scope, added together. It is a limit on
 * the *input* rather than on what is rendered, because the rendered form cannot
 * be shortened without breaking what it is for: a session decides whether a
 * project belongs to this workspace by reading the list, and "and 44 more"
 * makes that undecidable for the projects it hides.
 *
 * Two thousand bytes is roughly fifty project names in Japanese, which is
 * `MAX_PROJECT_SCOPE`, and far more in English.
 */
export const MAX_WORKSPACE_DESCRIPTION_BYTES = 2048

/**
 * How many pages the member count reads before it stops and says it stopped.
 *
 * There is no stored counter: the number is counted from the `Member`
 * partition every time somebody reads the workspace's identity, because a
 * counter is what you reach for when counting is expensive, and counting one
 * partition once per connection is not. What a count has to admit instead is
 * that it can run out of patience, which is what the ceiling is for.
 *
 * Twenty, which is the ceiling `countObjects` and `readAll` already stop at —
 * the same number for the same reason, and the first of the three to be given
 * a name. The other two keep their bare `20` until somebody cleans them up
 * together; this is not that change.
 */
export const MEMBER_COUNT_MAX_PAGES = 20

/**
 * One page of `listMembers`, and the most a caller may ask for in one.
 *
 * Fifty, the same first page `listPendingSignUps` gives, because both lists sit
 * on one screen and fill at the same rate. The ceiling is `DRIVE_PAGE_SIZE`'s
 * hundred: a larger request is clamped rather than refused, and what it would
 * have read is still reachable by the cursor.
 */
export const MEMBER_PAGE_SIZE = 50
export const MAX_MEMBER_PAGE_SIZE = 100

/**
 * One page of `listPendingSignUps`, and the most a caller may ask for in one.
 *
 * The ceiling is Cognito's rather than ours: `ListUsers` takes at most sixty
 * per request, and each call of the listing is exactly one request. Clamped
 * rather than refused, like `MAX_MEMBER_PAGE_SIZE`.
 */
export const PENDING_PAGE_SIZE = 50
export const MAX_PENDING_PAGE_SIZE = 60

/**
 * What the whole of `initialize.instructions` may come to, in UTF-8 bytes.
 *
 * Clients truncate, and the one this was measured against cut at about ten
 * thousand characters with two workspaces connected. A payload bounded here is
 * a payload whose *own* order decides what a session keeps, rather than
 * whichever client is on the other end.
 */
export const MAX_INSTRUCTIONS_BYTES = 16_384

/**
 * The three parts of that payload with a floor under them, and one line's cap.
 *
 * `identity` and `rules` are never cut: which workspace this is, and what is
 * unsafe to store in it. They fit because the description above is bounded and
 * the rules are fixed text — 2,560 + 5,514 + 5,120 is 13,194, comfortably
 * inside the ceiling, so `context` gets what is left and gives it back first.
 *
 * The rules' floor moves when a rule is added to them, and only then: it is
 * what the fixed text actually comes to plus a line's headroom, which is what
 * makes the test that measures it worth failing. Read it as a budget somebody
 * has to spend deliberately rather than as room to grow into.
 *
 * It was 4,835 until two rules were added to the task section: that deciding
 * what a task is belongs to the moment it is written, and that closing one is
 * part of the report rather than a call after it. Both had to be said there,
 * because the mechanisms they describe exist to be reached without a second
 * call and an instruction block that does not mention them is an argument
 * nobody passes — which is the failure the whole change is about.
 *
 * It moved again, from 5,120 to 5,514, for the other half of that change: that
 * a task left in the inbox for thirty days is put away by itself, and that a
 * waiting task can name the event it waits for rather than inventing a member
 * to hold it. The first is a thing that happens to an agent's work whether or
 * not it is told, which makes not telling it the worse option; the second is an
 * argument that exists and, unmentioned here, would go the way `completes`
 * went. The largest purpose now renders at 5,310, so this is that plus one
 * line's headroom and not two — the slack is what decides whether the test
 * that measures this is worth failing.
 *
 * A continuation line is exempt from the row cap and has its own. It carries a
 * sealed cursor, which is four hundred bytes or so and is worth nothing cut in
 * half — and it is the only way back to the rows that were not printed.
 */
export const MAX_IDENTITY_BYTES = 2560
export const MAX_RULES_BYTES = 5514
export const MAX_OWED_BYTES = 5120
export const MAX_OWED_LINE_BYTES = 200
export const MAX_OWED_CONTINUATION_BYTES = 600

/** `Bootstrap` is a deployment singleton, older than any workspace. */
export const BOOTSTRAP_PK = 'bootstrap'

/**
 * A stranded reservation lapses after five minutes. Pre sign-up and post
 * confirmation happen within a single `SignUp` call, seconds apart, so nothing
 * legitimate needs longer — and the short expiry is what makes a deployment
 * self-healing when a reservation is written but the user is never created.
 */
export const BOOTSTRAP_EXPIRY_MS = 5 * 60 * 1000

/**
 * Tasks with no due date sort under a sentinel rather than omitting `dueAt`.
 * Omitting it would drop the item out of `byStatusDue` entirely — sparse-index
 * behaviour arriving where it is not wanted — and an undated task still belongs
 * in the task list.
 *
 * A calendar day, like every other due date: a sentinel of a different shape
 * from the values around it is a second format to read.
 */
export const DUE_AT_SENTINEL = '9999-12-31'

/**
 * What the sentinel was while a due date was an instant.
 *
 * Only the migration reads it, and only to recognise the rows it has to
 * rewrite: an undated task written before this change carries this in its sort
 * key, and nothing else in the system would ever tell it apart from a task due
 * on the last day of the year 9999.
 */
export const LEGACY_DUE_AT_SENTINEL = '9999-12-31T00:00:00.000Z'

/**
 * Bodies larger than this go to S3. Measured in UTF-8 bytes, not characters:
 * Japanese runs three bytes per character, so 64KB is roughly 21,000 of them.
 *
 * The limit sits well below DynamoDB's 400KB item cap on purpose. A threshold
 * set at the ceiling means the S3 path almost never runs, and a path that never
 * runs is broken by the time it does.
 */
export const INLINE_CONTENT_LIMIT_BYTES = 64 * 1024

/**
 * Total tags per Object, machine-maintained namespaces included. This is what
 * closes the transaction's action count: 47 actions in the ordinary case and 87
 * in the worst, against `TransactWriteItems`' limit of 100. One more than that
 * whenever the body went to S3, since its reservation is confirmed in the same
 * transaction.
 */
export const MAX_TAGS_PER_OBJECT = 40

/**
 * The longest string a tag may be derived from — a URL, a git remote, or anything
 * else handed to `suggest_tags`.
 *
 * Normalising one is linear, so this is not what stops a long string costing
 * time — it is what stops the work being unbounded at all, on a path a caller
 * reaches with any valid key and where nothing else says how long an anchor may
 * be. Browsers stop caring somewhere between two and eight thousand
 * characters; a URL past this is not a document anybody is anchoring work to.
 *
 * Linear is still unbounded, and the comparison against established names is
 * where that shows: one candidate is scored against every tag in its namespace,
 * up to two hundred of them, and each score builds the bigrams of both strings.
 * A single candidate of a hundred thousand characters took a second against a
 * namespace that size, and one of a million took **fourteen** — half the
 * invocation, spent on one argument.
 */
export const MAX_ANCHOR_SOURCE_CHARS = 4096

/**
 * How many things one `suggest_tags` may ask about.
 *
 * The limits in front of this endpoint count requests — so many per key per
 * minute, so many per batch — and none of them counts the queries a request
 * turns into. This tool looks up every namespace its candidates touch, one query
 * each, so the number of candidates *is* the fan-out: ten thousand of them,
 * ninety-nine kilobytes on the wire, became ten thousand simultaneous AppSync
 * requests against a resolver with twenty reserved. One valid key — a leaked
 * one, or an agent in a loop — is all that takes.
 *
 * Forty because the point of the call is tags somebody then writes, and
 * `MAX_TAGS_PER_OBJECT` is how many of those an object will hold. Asking about
 * more than can be written is not a use this needs to serve.
 */
export const MAX_SUGGEST_CANDIDATES = MAX_TAGS_PER_OBJECT

/**
 * How many of those namespace lookups are in flight at once.
 *
 * The count above bounds the total; this bounds the burst. The resolver these
 * land on is shared and has twenty reserved invocations, so one `suggest_tags`
 * firing forty at once is one member's single call taking the whole of it —
 * everybody else's writes queue behind a tag lookup. Four keeps the fan-out a
 * fraction of what is there rather than the whole of it, and forty lookups at
 * four deep is ten round trips, which is well inside the budget.
 */
export const MAX_SUGGEST_LOOKUPS_IN_FLIGHT = 4

/** Single PUT only in the first slice. The cap is what makes deferring multipart safe. */
export const MAX_ARTIFACT_BYTES = 100 * 1024 * 1024

/**
 * The largest file whose bytes are put in front of a model rather than linked.
 *
 * The MCP endpoint is a Function URL with no `InvokeMode` set, so it answers
 * BUFFERED and its response may not exceed 6MB. Base64 turns three megabytes
 * into four, and what is left over is room for the JSON around it — the
 * metadata, the envelope, and the rest of a batch.
 */
export const MAX_VIEWABLE_IMAGE_BYTES = 3 * 1024 * 1024

/**
 * How much of one response the bytes of images may take up in total.
 *
 * A JSON-RPC batch gathers every response into a single body before any of it
 * is sent, so a per-file limit bounds nothing: twenty files each under the cap
 * are twenty times over the ceiling together. This is the running total, and a
 * file that would push past it comes back as a link instead.
 *
 * The gap to the 6MB ceiling is the margin for everything that is not image
 * bytes — the JSON envelope, the metadata beside each picture, and the other
 * answers in the batch.
 */
export const VIEW_RESPONSE_BUDGET_BYTES = 4_500_000

/**
 * What a buffered Lambda invoke result may weigh. AWS's number, not ours.
 *
 * It is measured on the whole `{statusCode, headers, body}` object once
 * serialised — not on `body`, which is a string inside it and is therefore
 * escaped a second time on the way out.
 */
export const INVOKE_PAYLOAD_LIMIT_BYTES = 6 * 1024 * 1024

/**
 * The most any one response payload may come to, whatever it is made of.
 *
 * The budget above bounds pictures, and only pictures — it is read by the one
 * tool that carries bytes. That leaves everything else unbounded: a batch could
 * accept one image inside the budget and then stack large notes behind it until
 * the result could not be returned at all, and an undeliverable batch is a worse
 * answer than a large one. This applies to every answer, so the assembled
 * payload is bounded whatever the batch was made of and in whatever order it
 * arrived.
 *
 * The gap to `INVOKE_PAYLOAD_LIMIT_BYTES` is what the refusals live in — those
 * are added past this ceiling, and are bounded by the limit on a request id
 * below. The gap above the picture budget is so that an image degrades to a link
 * before anything has to be refused outright.
 */
export const MAX_RESPONSE_PAYLOAD_BYTES = 5_500_000

/**
 * How large a JSON-RPC request id may be.
 *
 * An id says which answer belongs to which question and carries nothing else, so
 * this is generous by any honest use — a number, a UUID, a short string. It is a
 * limit at all because every answer repeats the id it belongs to, and a refusal
 * repeats it too: without a bound here, the thing that keeps a payload
 * deliverable is itself unbounded and set by whoever sent the request.
 */
export const MAX_REQUEST_ID_BYTES = 256

/**
 * The largest picture, in pixels, shown inline.
 *
 * The byte cap does not bound this and cannot: compression ratio is unbounded,
 * so three megabytes of PNG may declare a header of any size it likes and a
 * reader that believes it allocates four bytes per pixel before discovering
 * otherwise. Thirty-two mebipixels covers 8K (33.2 million) and everything
 * below it, and holds that allocation to around 134MB.
 */
export const MAX_VIEWABLE_PIXELS = 32 * 1024 * 1024

/** The ancestor walk fails closed rather than reading unboundedly inside a Lambda. */
export const MAX_ANCESTOR_HOPS = 64

/** One page of the driving index, and the cap on how many pages one request drives. */
export const DRIVE_PAGE_SIZE = 100
export const MAX_DRIVE_PAGES = 10

/**
 * How many open tasks a write's reply names before it stops naming them.
 *
 * Few, because this is a reminder at the end of a phase and not a listing: an
 * agent that has just written a finding is about to move on, and three rows it
 * reads beats twenty it skips. Whether anything was left out is said in the
 * same reply, so a short list is never mistaken for a complete one.
 */
export const OPEN_TASKS_SHOWN = 3

/**
 * How many tasks one write may close on its way out.
 *
 * The same number as `OPEN_TASKS_SHOWN`, and tied to it rather than chosen
 * beside it, because this exists to close what that reply named: a caller
 * reading three open tasks and allowed to close two would have to make a second
 * call for the third, which is the second call this whole argument exists to
 * remove.
 *
 * It is a cap rather than a page because of where the work happens. Each
 * completion is its own transaction — a revision, the object, its status row
 * and its tag rows — behind about half a dozen reads, and all of it runs
 * *after* the log entry or the finding has already committed. So failing is no
 * longer available: a caller told the call failed writes the finding again.
 * What is left is to bound the tail, and three transactions is a tail the
 * objects Lambda can finish inside the seconds it has left and still answer.
 * A caller naming more than this is refused before anything is written, which
 * is the one moment refusing is still honest.
 */
export const COMPLETES_PER_WRITE = OPEN_TASKS_SHOWN

/**
 * What has happened here lately, carried on the answers agents already read.
 *
 * A client with no session hook is told what this workspace is at `initialize`
 * and then never told anything again: it writes, it searches, and the work
 * three other agents did in the meantime reaches it only if somebody thinks to
 * call `get_updates`. Nobody thinks to. So the news rides along on the answers
 * that are already being read, and these are the numbers that keep it from
 * costing anything the caller came for.
 *
 * Five rows, because this is a glance and not a listing: what is here is a
 * reason to call `get_object`, and `get_updates` is the tool for the rest.
 */
export const LATELY_ROWS_SHOWN = 5

/**
 * The kinds the block answers with.
 *
 * Notes and tasks: `byWorkspaceUpdated` carries files and directories beside
 * them, and a file that arrives unasked breaks the rule that files come back
 * only when a caller names them.
 */
export const LATELY_KINDS = ['note', 'task'] as const

/**
 * How many rows of `byWorkspaceUpdated` are read to find those five.
 *
 * Above the number shown, because the index carries files and directories and
 * tombstones as well, and every one of those is a row filtered out after it has
 * been read. Reading exactly five would answer with two.
 */
export const LATELY_ROWS_READ = 25

/**
 * How many of those pages one call may read before it gives up looking.
 *
 * One page was not enough, and the way it failed is the reason this exists: a
 * workspace where somebody had just dropped thirty files answered with an empty
 * `recent`, which to a reader is indistinguishable from a workspace where
 * nothing has happened. Those are opposite facts and the block exists to tell
 * one of them.
 *
 * Bounded rather than "read until five are found", because the tail of that
 * index is unbounded and this runs after a write has already committed. Four
 * pages is a hundred rows; past it the answer says it was cut short instead of
 * looking further, which is the honest thing and costs nothing.
 */
export const LATELY_MAX_PAGES = 4

/** How many tags of one namespace the block names before it stops naming them. */
export const LATELY_TAGS_PER_NAMESPACE = 8

/**
 * How many keywords the page block names, most recently linked first.
 *
 * One flat list where the object block groups tags by namespace: keywords are
 * read from an index already in the order a writer wants them, so there is
 * nothing to group, and this is the whole of the vocabulary's share.
 */
export const LATELY_KEYWORDS_SHOWN = 20

/** How much of one row's snippet is carried. A glance, not the note. */
export const LATELY_SNIPPET_BYTES = 160

/**
 * The fixed cap the resolver assembles the block under.
 *
 * This is not what keeps the response deliverable — the MCP layer measures the
 * real payload and drops the block if it does not fit. This is what keeps the
 * block from being most of an answer somebody asked a question to get.
 */
export const LATELY_MAX_BYTES = 6_144

/**
 * How long the whole fetch has before the answer goes without it.
 *
 * A `try`/`catch` does not save a caller from a fetch that is merely slow. The
 * write has already committed by the time this runs, and the Lambda has thirty
 * seconds for the whole invocation: an attachment still waiting on a throttled
 * index would spend a caller's request on news they did not ask for and then
 * lose them the confirmation of the write as well.
 */
export const LATELY_DEADLINE_MS = 1_500

/**
 * What the resolver keeps back from that deadline for the rest of its own work.
 *
 * The deadline is a cap, not an entitlement: a resolver reached near the end of
 * an invocation has less time than the constant assumes, and the block is the
 * part that gives way. `latelyDeadline` takes the smaller of the two.
 */
export const LATELY_RESOLVER_RESERVE_MS = 2_000

/**
 * What one more request in a batch needs, and what the reply needs after the
 * last of them — both without the news attached.
 *
 * These are what the MCP layer holds back before it asks for a block. A
 * deadline on one fetch bounds one fetch; twenty of them in sequence inside one
 * thirty-second Lambda are bounded by nothing, and waiting alone can spend the
 * invocation. Every write commits, every block is correctly omitted, and the
 * batch never returns.
 */
export const MCP_CALL_RESERVE_MS = 1_000
export const MCP_REPLY_RESERVE_MS = 1_000

export const OBJECT_KINDS = ['note', 'task', 'file', 'directory'] as const
export type ObjectKind = (typeof OBJECT_KINDS)[number]

/**
 * What a title search reads when the caller does not say.
 *
 * `byKindTitle` holds all four kinds, so any of them can be asked for. These
 * two are what somebody looking for something they wrote means: a file is found
 * in the tree it was put in, and a directory is part of that tree rather than a
 * thing with a body to read.
 */
export const TITLE_SEARCH_DEFAULT_KINDS: readonly ObjectKind[] = ['note', 'task']

/**
 * What a task is waiting on, in GTD's terms.
 *
 * `byStatusDue` partitions on this, so each value is a list someone actually
 * opens: what has not been thought about yet, what can be done now, what is
 * waiting on somebody, what is not due yet, what is not now, and what is over.
 *
 * There is no `doing`. Who holds a task is said by addressing it to them —
 * `user:{memberId}` — which the tag mechanism already indexes; a state for it
 * would say the same thing twice, and the two would disagree.
 */
export const TASK_STATUSES = [
  /** Captured, not yet decided about. Where an agent puts what a person must judge. */
  'inbox',
  /** Actionable now. */
  'next',
  /** Waiting on someone's answer. Who, is the `user:` tag. */
  'waiting',
  /** Not until its date. Carries `dueAt`. */
  'scheduled',
  /** Not now, and not forgotten. Kept out of the ordinary lists. */
  'someday',
  'done',
] as const
export type TaskStatus = (typeof TASK_STATUSES)[number]

/** What a task is when nobody has said. Capture first, decide later. */
export const DEFAULT_TASK_STATUS: TaskStatus = 'inbox'

export const MEMBER_ROLES = ['admin', 'member'] as const
export type MemberRole = (typeof MEMBER_ROLES)[number]

export const MEMBER_STATUSES = ['active', 'banned'] as const
export type MemberStatus = (typeof MEMBER_STATUSES)[number]

export const MEMBERSHIP_ACTIONS = ['approve', 'promote', 'demote', 'ban', 'unban'] as const
export type MembershipAction = (typeof MEMBERSHIP_ACTIONS)[number]

export const BOOTSTRAP_STATES = ['reserved', 'completed'] as const
export type BootstrapState = (typeof BOOTSTRAP_STATES)[number]

/**
 * What kind of act an object records.
 *
 * The canonical list, and it lives here rather than in `vocabulary.ts` — which
 * re-exports it, so every reader keeps the import it had — because the two
 * constants below have to be *derived* from it. `constants.ts` imports nothing,
 * and that is load-bearing: `vocabulary.ts` reaches `keys.ts`, which reaches
 * back here, so a `constants.ts` that imported the list would be a cycle whose
 * failure depends on which module a given entry point happens to load first.
 * The list written out twice is the other way, and it is the way this
 * repository has twice found a vocabulary drifting apart from itself.
 *
 * A recommendation to a writer rather than a constraint on one: `suggest_tags`
 * normalises towards these, and anything outside is kept as a plain tag rather
 * than rejected, because a vocabulary that refuses unfamiliar work is one
 * people route around.
 */
export const TYPES = [
  'decision',
  'research',
  'meeting',
  'runbook',
  'incident',
  'plan',
  'draft',
  'review',
  'summary',
  'progress',
  'note',
] as const
export type ObjectType = (typeof TYPES)[number]

/**
 * The one type that records an event rather than a state.
 *
 * Named so that the rule it is the exception to can say why. A work log is
 * appended to and never revised — "what happened?" — while every other type
 * answers "what is true now?", and only the second is a thing a later record
 * can supersede.
 */
export const EVENT_TYPE: ObjectType = 'progress'

/**
 * The types `find_context` will filter on when a caller names any.
 *
 * The whole vocabulary rather than the durable part of it, and that is the
 * point: `suggest_tags` recommends all eleven, so a narrower list here is a
 * `type:runbook` an agent was told to write and then cannot ask for. Naming
 * none of them filters on none of them — see `matchesContext` — so this is what
 * a caller may *narrow* to, never what it is narrowed to by default.
 */
export const CONTEXT_TYPES: readonly ObjectType[] = TYPES

/**
 * The kinds of finding worth carrying into the next piece of work: everything
 * except the one event type.
 *
 * This is the retirement vocabulary. `findingKeysOf` turns these into
 * `FindingCurrent` rows, and a row is a claim that this is *the* current record
 * about an anchor, type and subject — so the next record about the same three
 * retires it. Every type here answers "what is true now?", where exactly one
 * record being current is the thing worth saying. `progress` is excluded
 * because a work log is a sequence of events: a log that retired the log before
 * it would erase the thread it exists to keep, and `record_progress` appends to
 * one object rather than writing a second.
 */
export const DURABLE_TYPES: readonly ObjectType[] = TYPES.filter((type) => type !== EVENT_TYPE)

/**
 * What `find_context` will answer about an anchor.
 *
 * Notes are the findings; tasks are what is still owed on the same subject, and
 * an agent that reads one without the other is told what was decided and not
 * what is left. Files are what somebody uploaded under the same tag and wrote
 * a description of, which is the only thing that says what a file is without
 * fetching it.
 *
 * A file is answered only to a caller that names it — see
 * `CONTEXT_DEFAULT_KINDS` — and it shares a page with the other two under
 * `MIXED_ANSWER_FILE_LIMIT`.
 */
export const CONTEXT_KINDS = ['note', 'task', 'file'] as const
export type ContextKind = (typeof CONTEXT_KINDS)[number]

/**
 * What a caller that names neither `kinds` nor `types` is answered about, once
 * the mixed default is in force.
 *
 * Not `CONTEXT_KINDS`, which is everything answerable. The session hook's ten
 * lines are for the findings, and a workspace with many files would spend them
 * on files for every caller that named nothing — the same thing
 * `NOTES_ONLY_BELOW_HOOK_VERSION` is holding back, arriving by another route.
 * Files are asked for.
 */
export const CONTEXT_DEFAULT_KINDS: readonly ContextKind[] = ['note', 'task']

/**
 * How many files one page of a mixed answer may carry.
 *
 * Notes and tasks share the caller's `limit` and decide where the page ends;
 * files ride along beside them and never extend it. Past this the rest of the
 * files in that stretch are dropped and the cursor moves over them, because
 * one stream read at one position cannot both hold them back and keep the
 * findings' place — a caller that wants every file asks for
 * `kinds: ["file"]`, where files take the whole limit and none are lost.
 */
export const MIXED_ANSWER_FILE_LIMIT = 5

/**
 * The hook version below which a copy names no `kinds`, and must not be handed
 * tasks.
 *
 * `find_context` is meant to answer about notes and tasks together when a
 * caller names neither: asking an agent to opt in to tasks is asking it to know
 * they exist, which is why they went unused. It cannot start there, because of
 * how the session hook is distributed. `pnpm hook:install` writes a *copy* into
 * `~/.claude` and `~/.codex/hooks`, a `git pull` reaches neither, and the
 * copies live on the machines of everybody who works here rather than on the
 * one that deploys. A copy written before tasks were answerable — anything
 * below version 2 — names no `kinds`, would be handed tasks, and would print
 * them under a heading saying what this workspace already knows, pushing the
 * findings it exists to surface out of the ten lines it has.
 *
 * Nothing on the server can tell that copy from an agent that simply did not
 * name `kinds`: it sends no client identity, no `initialize`, nothing. So the
 * default is held back for everyone rather than for a caller nobody can pick
 * out. Callers that name `kinds` — every hook from version 2 on, the search
 * screen, any agent following the tool description — are unaffected throughout.
 *
 * **The value is a fact about the hook's own history, not about how far this
 * repository has moved on.** Version 2 was the first copy to name its kinds, so
 * this is 2 and stays 2 however many times the hook changes afterwards. An
 * earlier version of this constant was keyed to the shipped `HOOK_VERSION`, on
 * the reasoning that changing the hook forces everybody to reinstall. It does
 * not: changing the hook here does nothing at all to a copy on somebody else's
 * machine. It only makes that copy two versions old instead of one, and a v1
 * copy still calls `find_context` without `kinds` either way. **A release that
 * changes the hook is a reason the compatibility is still needed, not a reason
 * it has expired.**
 *
 * **How it ends.** A person confirms that every machine running the hook has
 * reinstalled it — `pnpm hook:install` prints the version it wrote beside the
 * one it replaced, which is how that is established rather than assumed — and
 * then sets this to `null`. No test can make that call, because no test can see
 * the other machines; the work is in the alayashiki inbox as `eee0cfa8`.
 */
export const NOTES_ONLY_BELOW_HOOK_VERSION: number | null = 2

/** Whether naming neither `kinds` nor `types` asks about tasks as well as notes. */
export const CONTEXT_DEFAULT_INCLUDES_TASKS = NOTES_ONLY_BELOW_HOOK_VERSION === null

/**
 * How many anchors one `find_context` may merge.
 *
 * Each anchor is a driving stream, and the merge needs a head from every one of
 * them before it can name the greatest — so the first page of the answer costs
 * one query per anchor whatever the caller does with the rest. Five is where
 * that stops being a rounding error against the page budget below it.
 */
export const MAX_CONTEXT_ANCHORS = 5

/**
 * How widely `record_finding` looks for what a new finding retires.
 *
 * Named here rather than left as a number at the call site because it is the
 * reach of the retirement rule, not a page size: a candidate outside it is one
 * that stays marked current beside its replacement.
 */
export const FINDING_CANDIDATE_LIMIT = 50

/**
 * The namespaces a finding may be anchored under.
 *
 * `record_finding` has always said this — "at least one anchor is required
 * (repo:, url: or project:)" — and never checked it. It has to be checked now,
 * because these are the tags `FindingCurrent` is partitioned by: a finding
 * anchored on something else would carry no index row for that anchor, and
 * would then be neither found nor retired by the next finding about it. An
 * unenforced sentence in an error message is exactly the kind of rule this
 * repository keeps discovering it only had at one door.
 */
export const ANCHOR_NAMESPACES = ['repo:', 'url:', 'project:'] as const

/**
 * How many `(anchor, type)` pairs one object may claim to be current under.
 *
 * The cap is a transaction budget rather than a taste: every pair is a
 * `FindingCurrent` row written in the same `TransactWriteItems` as the object,
 * its revision and up to forty tag rows, and `MAX_TRANSACT_ACTIONS` is a hard
 * hundred. The same number as `MAX_CONTEXT_ANCHORS` because it bounds the same
 * thing from the other side — what one finding costs to retire is one query per
 * anchor, and what it costs to write is one row per anchor.
 */
export const MAX_FINDING_INDEX_ROWS = MAX_CONTEXT_ANCHORS

export const ARTIFACT_STATES = ['pending', 'committed'] as const
export type ArtifactState = (typeof ARTIFACT_STATES)[number]

/**
 * What a row in `ObjectBlob` says about the bytes it names.
 *
 * `reserved` is written before anything reaches S3, which is what makes "no
 * bytes without a strongly consistent row naming them" a fact rather than a
 * hope. `live` is what the transaction that made those bytes matter leaves
 * behind. `reaping` is a claim: collection took the row, and any writer still
 * holding that reservation has already lost.
 *
 * The middle state exists because collection and commitment race. Without it a
 * collector that read a lapsed reservation could delete bytes a writer went
 * live with a millisecond later, and both would believe they had won.
 */
export const BLOB_STATES = ['reserved', 'reaping', 'live'] as const
export type BlobState = (typeof BLOB_STATES)[number]

/**
 * What a cleanup job is the aftermath of.
 *
 * `vocabulary` follows an ordinary delete: the tag rows went with the object,
 * and the counts that were maintained from them have to come down. `purge`
 * follows a redaction and does the same first, then destroys bytes. One
 * vocabulary is two kinds of job and not two kinds of model — see the note on
 * `CleanupJob`.
 */
export const CLEANUP_KINDS = ['vocabulary', 'purge'] as const
export type CleanupKind = (typeof CLEANUP_KINDS)[number]

/**
 * Where a job has got to, in the order the phases run.
 *
 * Every job starts in `vocabulary`, and a `vocabulary` job ends there — its row
 * is deleted, because a finished job is one with no row. The three after it
 * belong to purge: the bytes a strongly consistent relation names, the
 * revisions redacted a page at a time, and the re-scan that may not be reached
 * before `notBefore`. They are named here rather than added later so that a job
 * written today says where it would go.
 */
export const CLEANUP_PHASES = ['vocabulary', 'bytes', 'revisions', 'verify'] as const
export type CleanupPhase = (typeof CLEANUP_PHASES)[number]

/**
 * How long a worker's claim on a job holds without being renewed.
 *
 * Long enough that an invocation working steadily is never overtaken, short
 * enough that a worker that died is not waited on for an hour. The holder is a
 * Lambda that may simply stop existing, which is why this is a lease with a
 * deadline rather than a lock somebody has to release.
 */
export const CLEANUP_LEASE_MS = 5 * 60 * 1000

/**
 * How many corrections share one transaction.
 *
 * Each costs one action and the marker that accounts for them costs one more,
 * so this is `MAX_TRANSACT_ACTIONS` minus that one, with room left rather than
 * spent to the last: an object at the tag limit owes 820 corrections, and the
 * arithmetic that decides how many go together should not be the thing that
 * fails first.
 */
export const CLEANUP_CHUNK_ITEMS = 50

/**
 * How long the request that deleted something spends finishing the job.
 *
 * The work was already being done in that request — worse, best-effort — so
 * this is not new latency; what is new is that running out of it costs nothing.
 * The job stays open and the scheduled sweep carries it on, which is the whole
 * reason it is a job.
 */
export const CLEANUP_REQUEST_BUDGET_MS = 10 * 1000

/** One page of the open jobs. Small because the list is a working set, not a history. */
export const OPEN_CLEANUP_PAGE = 100

/**
 * How many rows a purge's walks read at a time.
 *
 * Blobs and revisions both, because both are walks of one object's own
 * partition and neither has a reason to be a different size from the other. It
 * is not what bounds the work — the place is saved per row, not per page — so
 * this only decides how often the walk goes back to the database.
 */
export const CLEANUP_WALK_PAGE = 100

/**
 * How many versions of one key a purge asks for at a time.
 *
 * The listing is asked again from the key's start after every round, because
 * what came back has just been deleted, so a page here is a round of deletes
 * rather than a place. Five hundred matches the sweep next door, which walks
 * the same bucket for the same reason.
 */
export const CLEANUP_VERSION_PAGE = 500

/**
 * How many pages of open jobs one read will take.
 *
 * A thousand open jobs is a sweep that has been broken for a long time, and the
 * readers that consult this list say so rather than quietly answering from half
 * of it — `reviewVocabulary` reports itself incomplete, exactly as it does for
 * a vocabulary it could not read whole.
 */
export const MAX_OPEN_CLEANUP_PAGES = 10

/**
 * How long a request that writes objects may run.
 *
 * Named here rather than left in the function's own definition because
 * something else has to reason about it: a create commits its transaction and
 * then adds to the tallies outside it, so this is the longest an add can still
 * be on its way after the write that ordered it. Anything deciding that a
 * vocabulary row is dead has to outlast it.
 */
export const WRITE_REQUEST_TIMEOUT_SECONDS = 30

/**
 * How long a vocabulary row at or below zero is left alone before it is taken.
 *
 * Twenty times the longest a writing request can live, and the multiplier is
 * where the honesty is: the bound that matters is one request's life, and the
 * rest is room for a write that was already on the wire when its Lambda was
 * killed, and for the clock skew between whoever stamped the row and whoever
 * reads the stamp.
 *
 * Why any window at all: a create adds to `TagStat` *after* its transaction, so
 * an add can arrive after the object it belongs to has been deleted and its
 * cleanup finished. The negative the cleanup left is what cancels that add when
 * it lands — delete the row instead and the add recreates it, and the
 * vocabulary names a tag whose only object is a tombstone. So the correction
 * leaves the row, readers hide anything not above zero, and the row itself goes
 * later, once nothing can still be on its way to it.
 */
export const VOCABULARY_GRACE_MS = 20 * WRITE_REQUEST_TIMEOUT_SECONDS * 1000

/**
 * How long an import waits, after taking the hold, before it reads or writes
 * anything.
 *
 * The fence an ordinary write carries is a condition inside its own
 * transaction, so a write that reaches its transaction after the hold is taken
 * is refused. But four write paths cannot afford that action — their
 * transactions are sized to fill `MAX_TRANSACT_ACTIONS` exactly — and ask at
 * the door instead. A request that passed *that* question a moment before the
 * hold existed is still on its way, and nothing in the transaction it is about
 * to send mentions the hold at all. No check the import makes, however late,
 * can see a write that has not landed yet.
 *
 * What bounds it is the writer's own life. Every function that writes objects
 * is given `WRITE_REQUEST_TIMEOUT_SECONDS` and no more, so a request that was
 * in flight when the hold went up has either committed or been killed by the
 * time that many seconds have passed. Waiting that long and *then* asking
 * whether the deployment is empty is what turns "no writer can still be
 * running" from a hope into a fact — the same shape as the backfill's settling
 * window in DEVELOPMENT, and for the same reason.
 *
 * Twice the timeout, because the bound that matters is one request's life and
 * the rest is room for the clock skew between whoever stamped the hold and
 * whoever is reading the stamp, and for a request already on the wire when its
 * Lambda was killed.
 */
export const IMPORT_SETTLE_MS = 2 * WRITE_REQUEST_TIMEOUT_SECONDS * 1000

/**
 * How long a page write may go on trusting one look at the `Workspace` row
 * that saw no import hold.
 *
 * Page writes do not carry the fence inside their transactions (#121): every
 * one of them naming the same row made DynamoDB refuse unrelated writes to
 * each other with `TransactionConflict`. They ask before sending instead, and
 * what makes asking before sound is `IMPORT_SETTLE_MS` above — an import takes
 * its hold and then waits twice a writer's life before it reads or writes
 * anything, so a transaction sent soon enough after a look that saw no hold
 * has landed, or died, before the import begins.
 *
 * "Soon enough" is this. A request that writes pages lives at most
 * `WRITE_REQUEST_TIMEOUT_SECONDS`, so inside one the function's own timeout
 * already keeps every send within that bound of the look it began with; the
 * number matters for the sweep, whose run is ten times as long. Half the
 * timeout, so the other half is room for the send itself — its retries after a
 * collision included — and the settling window's second half is still spare.
 */
export const IMPORT_CHECK_FRESH_MS = (WRITE_REQUEST_TIMEOUT_SECONDS * 1000) / 2

/**
 * How many times a transaction that only collided is sent, in all.
 *
 * `TransactionConflict` with no failed condition is DynamoDB refusing two
 * transactions that touched one item at the same moment. Nothing was wrong with
 * either, and the same transaction sent again a little later goes through —
 * which is what DynamoDB's own guidance says to do with it. A comment and the
 * catch-up of an edit both update one page, and a rename and a tally both
 * update one `KeywordStat` row, so on a busy page this is ordinary.
 */
export const COLLISION_ATTEMPTS = 8

/**
 * The first wait after a collision, and the longest any one wait may be.
 *
 * Each wait is drawn at random below a ceiling that doubles from the first,
 * so writers that collided once do not collide again in step. With these
 * numbers the waits of one write add up to under three seconds at the very
 * most — a tenth of the request it is in.
 */
export const COLLISION_BASE_DELAY_MS = 25
export const COLLISION_MAX_DELAY_MS = 1000

/**
 * What an audit row records. One value, and it is the one act that destroys.
 *
 * Deletion is not here and does not belong here: a tombstone adds a revision
 * saying who wrote it, and history already answers "who deleted this". Purge
 * is the act that leaves nothing behind to be asked.
 */
export const AUDIT_ACTIONS = ['purge'] as const
export type AuditAction = (typeof AUDIT_ACTIONS)[number]

/**
 * What a transfer hold on the `Workspace` row is holding the workspace for.
 *
 * `export` writes the workspace out into the bucket, and `import` writes an
 * archive back into an empty deployment. Both put a copy of content somewhere a
 * purge does not look — an archive under `exports/` or `imports/` — so both
 * keep purge out for as long as that copy is in the bucket. One hold at a time:
 * a personal workspace moving house has no use for two.
 */
export const TRANSFER_KINDS = ['export', 'import'] as const
export type TransferKind = (typeof TRANSFER_KINDS)[number]

/**
 * Where a transfer has got to, kept on the hold rather than in the archive.
 *
 * The archive is what a transfer's last step deletes, so it cannot also be what
 * a restart reads to learn whether that step had begun. An export is
 * `exporting`, then `exported` once its manifest is written, then `deleting`
 * while the archive is taken out of the bucket.
 *
 * An import is `settling` first, then `importing`, then `cleanup` once every
 * step is confirmed and its archive is being taken out. `settling` is the phase
 * an import's hold is *taken* in, and while it lasts the import does exactly
 * two things: wait out the writers that were already inside the door, and then
 * ask whether the deployment is empty. Only passing that question moves it on.
 *
 * That the waiting has its own phase is the whole of it. An invocation can run
 * out of budget inside the wait, or be killed in it, and the next one has to be
 * able to tell "the question has not been asked yet" from "the restore began
 * and its place was lost" — those need opposite answers, and only something
 * persistent can tell them apart. The place in the bucket cannot: it is absent
 * in both. The phase is written by the same conditional update as the hold, so
 * it is never half-moved.
 *
 * Which moves between them are allowed is `amplify/functions/shared/transfer.ts`,
 * and nothing else may write this attribute.
 */
export const TRANSFER_PHASES = [
  'exporting',
  'exported',
  'deleting',
  'settling',
  'importing',
  'cleanup',
] as const
export type TransferPhase = (typeof TRANSFER_PHASES)[number]

/**
 * How long an invocation of a transfer claims the right to be writing.
 *
 * A phase move and a write into the archive are not one act: an invocation that
 * is inside a `CopyObject` when another invocation deletes the archive and
 * releases the hold lands its bytes afterwards, into a prefix nothing guards
 * any more — which is exactly the copy a purge is promised never to leave
 * behind. So an invocation takes this lease on the hold before its first write,
 * and the moves that mean "somebody else is taking over" refuse while it runs.
 *
 * **Longer than a Lambda can live, deliberately.** Fifteen minutes is the most
 * an invocation gets, so twenty covers every moment one of them could still be
 * running — including a request that is retrying inside the SDK as the runtime
 * ends it. Covering the whole life is what lets the lease be taken once, at the
 * start, rather than renewed on a timer that a stalled invocation would stop
 * feeding at exactly the wrong moment. The cost is the other side: a transfer
 * whose invocation died is not deletable until this has passed, and the refusal
 * says which minute to come back at.
 */
export const TRANSFER_LEASE_MS = 20 * 60 * 1000

/**
 * The phase row that says the backfill finished.
 *
 * It is read by anything that may only delete once every key laid down before
 * `ObjectBlob` existed has a row naming it. Two places name this string, and
 * they have to be the same string, which is why it is not written twice.
 */
export const BACKFILL_COMPLETE_PHASE = 'complete'

/**
 * The phase row that says the `FindingCurrent` backfill finished.
 *
 * Separate from the one above, and it has to be separate. That flag went up on
 * deployments that have never heard of this index, and `runBackfill` does
 * nothing at all once it is up — so a finding index sharing it would be claimed
 * complete by a run that never wrote a row. Two independent claims about two
 * relations, each raised by the pass that verified its own.
 */
export const FINDING_INDEX_COMPLETE_PHASE = 'complete-finding-current'

/**
 * The phase row that says every `dueAt` is a calendar day.
 *
 * A third campaign and a third flag, for the reason the second one has: a
 * deployment that finished either of the others has that flag up, and a run
 * that finds a flag up does nothing at all. It is also the one flag here that
 * a person may have to hold down deliberately — a value nobody can convert
 * without knowing what was meant is counted rather than guessed at, and until
 * somebody decides it this stays down.
 */
export const DUE_DATE_COMPLETE_PHASE = 'complete-due-dates'

/** What one `TransactWriteItems` will accept. AWS's number, not ours. */
export const MAX_TRANSACT_ACTIONS = 100

/**
 * What `Object.purgeState` says while a purge is outstanding.
 *
 * One value so far. The request writes it and nothing removes it: it is the
 * fence every write is conditioned against, and a fence that could be lifted
 * would let the writes it stopped arrive after the worker had finished looking
 * for them.
 */
export const PURGE_STATE_REQUESTED = 'requested'

/**
 * What a purged object is called afterwards.
 *
 * `Object.title` is required and so is `ObjectSummary.title`, so a purge cannot
 * simply drop it; making the field nullable would break the API's contract for
 * every reader rather than only for the handful of purged rows. A fixed string
 * says the same thing and says it in a way every existing caller can already
 * render.
 */
export const PURGED_TITLE = '[purged]'

/**
 * How many tally corrections share one transaction with the fence that guards
 * them.
 *
 * The two tallies used to be a burst of unconditioned `UpdateItem`s — one per
 * tag and one per pair, up to 820 of them. They are conditioned now, and a
 * condition about the object can only be evaluated beside the write it guards,
 * which makes each one an action of a `TransactWriteItems` carrying a
 * `ConditionCheck` on the object's row.
 *
 * Small on purpose. A cancelled transaction takes every correction in it, so a
 * chunk is the blast radius of one lost race against a concurrent writer of the
 * same tag; and 820 corrections still cost 35 requests rather than 820.
 */
export const TALLY_CHUNK_ITEMS = 24

/**
 * How long after the fence goes up a purge may first be called finished.
 *
 * A calculated value and never an observed one, which is the whole reason it is
 * a constant rather than something the worker works out from what it can see.
 * `initiateUpload` hands out a presigned PUT good for its window and reserves
 * the key for `RESERVATION_MS`, so bytes can appear after every sweep that
 * looked for them; and neither an empty index nor a row that is not there is
 * evidence that nothing is coming. So the job records a moment, and the moment
 * is the fence plus the longest reservation plus room for a write that was
 * already on the wire and for the skew between whoever stamped it and whoever
 * reads the stamp.
 */
export const PURGE_SETTLE_MS = RESERVATION_MS + VOCABULARY_GRACE_MS

/**
 * How long a lapsed thing is left alone before its absence is acted on.
 *
 * One number for the daily sweep and for the purge gate, because they ask one
 * question. The sweep collects an upload's leftovers and the `committed/`
 * versions nothing names; the purge refuses to start until the backfill that
 * wrote those names has stood for this long. Both are decisions taken on an
 * absence, and an absence is only evidence once whatever should have written a
 * row has had time to — which is the same length of time in both cases, and a
 * day is several orders of magnitude clear of an index that lags by
 * milliseconds.
 */
export const SWEEP_GRACE_MS = 24 * 60 * 60 * 1000

/**
 * How long a task may sit in `inbox` untouched before the sweep puts it away.
 *
 * What this buys is the promise two lines of the shipped rules make: that every
 * member reads the whole inbox, and that a captured line is therefore not
 * private to whoever wrote it. On 2026-10-16 the inbox of the workspace this
 * repository deploys read past a hundred items with the cursor still
 * continuing. Nobody reads a hundred items at the start of a session, so what
 * the rules described had quietly stopped being something an agent could do —
 * and a rule nobody can follow is worse than no rule, because the lines behind
 * it are counted as read.
 *
 * Thirty days is measured against `Object.updatedAt` and not `createdAt`, which
 * is the whole of the judgement: a task somebody has been editing is a task
 * somebody is looking after, however long ago it was written down. What the
 * window therefore says is "nobody has touched this in a month", and that is a
 * statement about attention rather than about age.
 *
 * It is a move and not a deletion. `someday` is a state the six were chosen to
 * include — "not now, and not forgotten" — and `list_tasks({status:
 * "someday"})` is how it comes back. Nothing is destroyed, and the revision the
 * move writes says so in the task's own body.
 */
export const INBOX_ABANDONED_MS = 30 * 24 * 60 * 60 * 1000

/**
 * Who the hourly sweep is, when it writes a revision.
 *
 * Every revision records an actor, and until now every revision in this system
 * was written by a request somebody authenticated: `requireMember` resolves a
 * member row, and there is no member for a schedule. So the sweep signs its own
 * name rather than borrowing one — attributing a move to the person whose task
 * it is would put a decision in their history that they did not take, and
 * leaving the field empty would make it the one revision whose author cannot be
 * asked about.
 *
 * It carries a `:` on purpose. A member id is a Cognito subject, a v4 uuid, so
 * no member can ever be called this and no `user:` or `finishedBy:` tag can
 * ever be built out of it by accident.
 */
export const SWEEP_ACTOR_ID = 'sweep:reconcile'

/**
 * Whether this deployment will carry out a purge at all.
 *
 * **It is `true`, and what made it `true` is that the second half now exists.**
 * When this was `false` a request was all there was: it made the content
 * unreachable and wrote down a job, and nothing ran the job — the S3 versions
 * stayed in the bucket, every revision went on saying what it had said, and
 * that object's tags stayed withheld from the vocabulary for ever. Refusing
 * outright was the honest state to be in while that was so.
 *
 * **What is different.** `runCleanupJob` runs a `purge` job through all four
 * phases: the vocabulary correction, every version and delete marker of every
 * key the object ever named, the redaction of every revision, and a re-scan
 * after `notBefore` that has to come back empty before the relation is dropped
 * and the job closed. The hourly `reconcile` picks up whatever an invocation
 * did not finish, and the lease keeps it from walking into a worker still
 * going. So a request that commits now has something that finishes it.
 *
 * **What it does not turn off.** The other refusal — the backfill gate — is
 * about this deployment's *data* rather than its code, and it stands
 * unchanged: a file stored before `ObjectBlob` existed names no bytes, and a
 * purge of it would report success with every version still in the bucket.
 * That is why the two are separate switches and why each says which of them
 * answered. Turning this back to `false` is how a deployment that has not run
 * step 3 of the rollout, or that has found something wrong with the worker,
 * refuses purges without taking the code out.
 */
export const PURGE_ENABLED: boolean = true

/**
 * What a captured task costs before any of its tags: a revision, the object
 * and the task facet. Every tag is a further row on top of these three.
 */
export const CAPTURE_ACTIONS_PER_ITEM = 3

/**
 * How many lines one `capture` may ever carry.
 *
 * The bound is the transaction, not taste: with one routing tag a captured
 * task costs five actions — a revision, the object, its facet, that tag's row
 * and the `userId:` row — and `TransactWriteItems` allows a hundred. Twenty is
 * therefore exactly the limit at one tag, with nothing to spare, which is why a
 * test builds the real transaction rather than trusting this arithmetic to stay
 * true.
 */
export const CAPTURE_MAX_ITEMS = 20

/**
 * How many routing tags one `capture` may carry.
 *
 * Tags and lines are spent out of the same transaction, so this is where the
 * trade stops being worth making: a fourth anchor would leave room for twelve
 * lines instead of fourteen. A caller that needs more anchors than this is not
 * capturing a list — `create_object` writes one object and carries up to
 * `MAX_TAGS_PER_OBJECT` tags, and it is the call to reach for instead. Neither
 * `retag`, which renames a tag it is given a `from` for, nor `update_object`,
 * whose `tags` replace rather than extend, can add one afterwards.
 */
export const CAPTURE_MAX_ROUTING_TAGS = 3

/**
 * What one captured line costs, given what it arrives carrying.
 *
 * The three rows above, a row for every routing tag, and a row for the
 * `userId:` tag nobody passes. A line that arrives already decided and offered
 * to agents costs one more, for `context:agent` — which is why the budget below
 * cannot be a single price per line any more.
 */
export const captureActionsPerItem = (args: {
  routingTagCount: number
  offered: boolean
}): number =>
  CAPTURE_ACTIONS_PER_ITEM + args.routingTagCount + 1 + (args.offered ? 1 : 0)

/**
 * How many lines fit alongside the tags this particular batch will carry.
 *
 * Every tag is a row per item, so the answer falls as a caller adds anchors:
 * twenty lines with none or one, sixteen with two, fourteen with three. The
 * `userId:` tag is on every captured object and is counted here; a caller never
 * passes it and should not have to know it exists.
 *
 * `offeredCount` is what the mix costs. The lines offered to agents each carry
 * one tag the others do not, and that is a row rather than a rounding error —
 * so it comes off the transaction's budget before the budget is divided, which
 * is exact for any mix instead of true only for a batch that is all one kind.
 * Taken from the request rather than from the answer, so there is nothing
 * circular about it: how many of the lines said `forAgent` is known before a
 * single one of them is written.
 *
 * Floored at zero, because a caller may ask for more offers than the
 * transaction has room for at all, and "at most -3 lines" is not a thing to
 * say to anybody. The count is refused either way; only the sentence differs.
 */
export const captureMaxItems = (routingTagCount: number, offeredCount = 0): number =>
  Math.max(
    0,
    Math.min(
      CAPTURE_MAX_ITEMS,
      Math.floor(
        (MAX_TRANSACT_ACTIONS - offeredCount) /
          captureActionsPerItem({ routingTagCount, offered: false }),
      ),
    ),
  )

/**
 * The longest line `capture` will accept, in Unicode code points.
 *
 * Counted with `[...title].length` rather than `title.length`: UTF-16 units
 * would count an emoji as two and a kanji as one, and bytes would make the
 * limit depend on the language — 200 bytes is about 66 Japanese characters.
 * Code points are the closest cheap approximation of what a person sees.
 *
 * Generous for one line of text; it exists to catch a paste that went wrong,
 * not to make anyone count.
 */
export const CAPTURE_MAX_TITLE_LENGTH = 200

/**
 * The longest criteria a `capture` will take with a decided line, in code
 * points.
 *
 * Longer than a title because it is a sentence rather than a name, and far
 * shorter than a body because of where it is written. Every decided line's
 * criteria rides inline in the one transaction that writes the whole batch —
 * `capture` has no asynchronous step in which a body could be put in S3 the way
 * `writeRevision` does — so twenty of these share one `TransactWriteItems`,
 * which AWS caps at four megabytes. A thousand code points is at most three
 * kilobytes each and nowhere near that, while still being more room than
 * "what would make this finished" has ever needed.
 *
 * A caller with more to say than this is writing the task's body, not its
 * criteria: capture it, clarify it, and edit the body.
 */
export const CAPTURE_MAX_CRITERIA_LENGTH = 1000

/**
 * Who a workspace is shared with - its readers, not its subject matter.
 *
 * Not derivable from the project scope, though it is tempting to try: a
 * one-person company's organization workspace and a personal one both cover
 * everything, and it is the readers that decide where something belongs.
 * `organization` means any group of people - a company, a department, a team;
 * what separates a company's workspace from a team's is the scope, not this.
 */
export const WORKSPACE_PURPOSES = ['project', 'organization', 'personal'] as const
export type WorkspacePurpose = (typeof WORKSPACE_PURPOSES)[number]

/**
 * How widely a finding claims to hold - the breadth of the claim, not the
 * audience of a workspace.
 *
 * Related to `WORKSPACE_PURPOSES` but not the same vocabulary, and not a
 * one-to-one mapping: `anywhere` does not mean "belongs to a personal
 * workspace", it means true beyond any one organization, and the widest
 * workspace someone happens to be connected to is usually a personal one.
 */
export const FINDING_HOLDS = ['here', 'organization', 'anywhere'] as const
export type FindingHolds = (typeof FINDING_HOLDS)[number]

/**
 * What a page is, and so what names it.
 *
 * A document is named by its normalised title, which is unique; an issue by a
 * number the server hands out, and its title may repeat. Nothing finer is a
 * type — `[[type:spec]]` is a keyword, by convention (Requirements R1).
 */
export const PAGE_TYPES = ['document', 'issue'] as const
export type PageType = (typeof PAGE_TYPES)[number]

/**
 * Which listings a page is in: still to be read or done, or not.
 *
 * Two values and no more. Why something was closed is said in the body or a
 * comment; growing reasons into states is how the six task states came about,
 * and they were measured not to work.
 */
export const PAGE_STATUSES = ['active', 'inactive'] as const
export type PageStatus = (typeof PAGE_STATUSES)[number]

/**
 * What a row in a page's thread is.
 *
 * A `comment` is something somebody said, and may be hidden once the body has
 * taken it in. An `event` is something that happened to the page — a status
 * change — recorded beside the comments rather than as a revision, so that
 * closing an issue never conflicts with somebody editing its body.
 */
export const COMMENT_KINDS = ['comment', 'event'] as const
export type CommentKind = (typeof COMMENT_KINDS)[number]

/**
 * How many distinct keywords one page may declare, `[[...]]` and `#n` together.
 *
 * Not what one transaction can hold — the keyword rows are brought up to date
 * after the page commits, in batches — but what keeps a page light and the
 * catch-up short: a hundred added and a hundred removed is three batches.
 */
export const MAX_KEYWORDS_PER_PAGE = 100

/**
 * The largest body a page may have, in UTF-8 bytes.
 *
 * A body lives inside its `PageRevision` item, and DynamoDB's item limit is
 * 400 KB; this leaves the rest of the item room for what describes the body.
 */
export const MAX_PAGE_CONTENT_BYTES = 384 * 1024

/** The largest comment, in UTF-8 bytes. The same number as the old inline limit. */
export const MAX_COMMENT_BYTES = 64 * 1024

/**
 * How much one page read may answer with, measured as serialised JSON: a
 * page opened with its comments, or one call's worth of its history.
 *
 * A row limit does not bound either. A page's comments have no count limit at
 * all, and a hundred history rows may each carry a comment body: ninety-seven
 * comments at `MAX_COMMENT_BYTES` are already past `INVOKE_PAYLOAD_LIMIT_BYTES`,
 * and a page whose discussion has grown that far would fail to open rather
 * than open with less. So both reads stop at this many bytes and hand back a
 * cursor to the rest.
 *
 * Measured on the JSON, not on the UTF-8 of the text, because the JSON is what
 * travels: escaping can make a body several times its stored size. What is
 * counted is the rows as read — the page row and the revision for an opened
 * page, then each comment row; each entry for a history — which carry more
 * than the answer shows, so the count runs over what is sent rather than under.
 *
 * One mebibyte holds a full `MAX_PAGE_CONTENT_BYTES` body two and a half times
 * over, or sixteen comments at the largest a comment may be, so an ordinary
 * page opens in one call and only a long discussion pages at all. It is a fifth
 * of `MAX_RESPONSE_PAYLOAD_BYTES`, which bounds a whole MCP batch rather than
 * one answer in it, so a batch can open several pages at once without being
 * refused; and the answer is quoted as a string once more on its way to an
 * agent, which the rest of that ceiling absorbs.
 *
 * A read always returns at least one row once it has started, even past this,
 * so that a cursor always moves. The worst that allows — a largest body escaped
 * at its worst, and one largest comment beside it — stays under
 * `INVOKE_PAYLOAD_LIMIT_BYTES`.
 */
export const PAGE_READ_BUDGET_BYTES = 1024 * 1024

/**
 * The longest a normalised title or keyword may be, in UTF-8 bytes.
 *
 * Both end up in index keys — a keyword in `byKeyword`'s partition key, a title
 * in `byTitle`'s sort key — whose limits are 2,048 and 1,024 bytes. Measured
 * after normalising, because NFKC can make a string longer.
 */
export const MAX_NAME_BYTES = 512

/**
 * How many keyword row writes go in one catch-up batch.
 *
 * One short of the transaction limit: that action is the check that the page
 * is still at the revision being indexed. The import fence is asked before the
 * batch is sent rather than inside it (#121), so it costs no action.
 */
export const KEYWORD_BATCH_ACTIONS = MAX_TRANSACT_ACTIONS - 1

/**
 * How long a `KeywordStat` count that disagrees with its rows is watched
 * before it is corrected.
 *
 * The count moves after the rows it counts, best-effort, so a count that
 * differs from the rows at one look may only be waiting for an add or a
 * subtract still on its way. The recount therefore writes down what it saw —
 * the rows, and the row's `version` — and corrects only at a later look, once
 * this has passed, if the version has not moved and the rows still number the
 * same. A version that has not moved over this long means nothing that was on
 * its way at the first look is still coming.
 *
 * So it has to outlast the longest-lived thing that adds to a count, and that
 * is not a request: the reconcile sweep catches pages up too, and it runs for
 * up to 300 seconds. `VOCABULARY_GRACE_MS` is twenty requests' lives — twice
 * the sweep's — and is already this codebase's answer to "nothing can still be
 * on its way to a tally row", so it is the same number for the same reason.
 */
export const KEYWORD_RECOUNT_GRACE_MS = VOCABULARY_GRACE_MS

/** The `Sequence` row issue numbers are drawn from. */
export const ISSUE_SEQUENCE = 'issue'

/**
 * The `Sequence` row that says the seed pages have been put in place (#123 §4).
 *
 * Its presence is the whole of "seeding is finished", and not whether `Home`
 * exists: a seeding that stopped after `Home` would otherwise never come back
 * for the other four, and a `Home` a person wrote first would be read as the
 * seeding having run. Not on the `Workspace` row, for the reason the issue
 * counter is not: every page write reads that row first, and a row every write
 * reads is not one to add to.
 */
export const SEED_SEQUENCE = 'seeds'

/**
 * How many times the export reads one page from the start before it gives up
 * on the export (#124 §2).
 *
 * A page is read, then its revisions, comments and keyword rows, then read
 * again; when `writeCount` moved in between, a page transaction committed
 * while the children were being read and what was read may not belong
 * together — a comment resolved by a revision the chain does not have — so the
 * page is read again from the beginning. A page somebody is writing to as fast
 * as the export can read it never holds still, and an export that waited for it
 * would never finish; after this many readings the export fails and says to
 * run it again, rather than writing an archive whose page does not hold
 * together. Five, because a page that changed during four readings in a row is
 * a page being written continuously, and a sixth reading is not going to be the
 * one that lands in a quiet moment.
 */
export const EXPORT_PAGE_READ_ATTEMPTS = 5

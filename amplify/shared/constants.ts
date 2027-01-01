/**
 * Deployment-level constants.
 *
 * A deployment serves exactly one workspace, so the *value* of `workspaceId` is
 * a constant compiled into the backend — not configuration, not a deploy-time
 * argument. The field stays real on every workspace-scoped model; only its
 * value is fixed in the first slice.
 */
export const WORKSPACE_ID = 'ws-default'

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
 * The parts of that payload with a floor under them, and one line's cap.
 *
 * `identity` and `rules` are never cut: which workspace this is, and what is
 * unsafe to store in it. They fit because the description above is bounded and
 * the rules are fixed text. Beside them are the open issues — `OPEN_ISSUES_SHOWN`
 * rows at `MAX_ISSUE_LINE_BYTES`, and a continuation — and `Home`, at most
 * `MAX_HOME_BYTES`: 2,560 + the rules + about 2,700 + about 4,400 stays inside
 * the ceiling, and when it does not, `Home` is shortened first and issue rows
 * go after it (#127 §3).
 *
 * The rules' floor moves when a rule is added to them, and only then: it is
 * what the fixed text actually comes to plus a line's headroom, which is what
 * makes the test that measures it worth failing. Read it as a budget somebody
 * has to spend deliberately rather than as room to grow into.
 *
 * It was 5,514 for the object model's rules, whose task section alone was seven
 * lines. The page model's rules (#127 §4) are shorter — the largest purpose
 * renders at 4,462 — and the floor came down with them, to that plus the same
 * line's headroom (204) the old one carried, rather than leaving the
 * difference as room to grow into.
 *
 * Spent deliberately twice since: #179's record-of-work line came out of that
 * headroom (the largest purpose at 4,607), and #185's line on a request to
 * reorganise — read first, propose, edit only what is agreed — raised the floor
 * by its own 210 bytes, to the largest purpose's 4,817 plus the same 59 left
 * over, rather than leaving no room at all.
 *
 * And 45 of those 59 went to the same line asking for "any review note for the
 * contents guide" in the proposal, written only if agreed ("Write only what the
 * person agrees to"): a reorganisation done as agreed left no review on the
 * guide, so `lastReview` and the connection's offer could not tell it had
 * happened. The largest purpose renders at 4,862.
 *
 * And #216 rewrote the preamble's sentence on Home: a connection no longer
 * carries its body, so the rules say to read it with read_page at the start of
 * work rather than that it was sent. The largest purpose renders at 4,919; the
 * floor is that plus the same 14 left over.
 *
 * And #221 took out of these lines everything about how to use a workspace —
 * looking first, where things go, how an issue is taken, how skills grow, how to
 * reorganise, and the purpose-dependent placement line with them — which is
 * Home's to say, and left what the server does and what that asks. It renders at 2,136 whatever the purpose; the floor
 * is that plus the same 14.
 *
 * A continuation line is exempt from the row cap and has its own. It carries a
 * sealed cursor, which is four hundred bytes or so and is worth nothing cut in
 * half — and it is the only way back to the rows that were not printed.
 */
export const MAX_IDENTITY_BYTES = 2560
export const MAX_RULES_BYTES = 2150
export const MAX_ISSUE_LINE_BYTES = 200
export const MAX_ISSUE_CONTINUATION_BYTES = 600

/** How many open issues `initialize` and the hook list before they offer the rest by cursor. */
export const OPEN_ISSUES_SHOWN = 10

/**
 * Shared skills in `initialize` (#213): pages titled `Skill:<name>`, each a
 * line of its title, the page id that opens it and the start of its
 * description, and the listing that reaches the rest.
 *
 * Read from the title index's prefix listing, which carries a snippet and no
 * body, so the cost is one bounded query and these lines; a body is read only
 * when a skill fits the work. Three since #216: the instructions have to fit
 * what a client keeps, and three lines and the call to list them all is what
 * the room left beside the rules holds.
 */
export const SKILL_PREFIX = 'Skill:'
export const SKILLS_SHOWN = 3

/**
 * What `initialize.instructions` may come to, in UTF-16 code units (#216).
 *
 * Claude Code keeps the first 4,096 units of a server's instructions and
 * drops the rest behind "… [truncated]", so a payload longer than that loses
 * whatever stands after the cut — the safety rules and Home, as measured on a
 * real connection. This is under it, by enough that the instructions are never
 * the ones cut. Units rather than bytes because that is what the client
 * counts: a kanji is one unit and three bytes, an emoji two units and four.
 *
 * What does not fit is reachable, not dropped: the rules in full and the whole
 * identity from `about_workspace`, Home from `read_page`, the issues and the
 * skills from `list_pages`.
 */
export const MAX_INITIALIZE_UNITS = 4000

/**
 * The parts of those instructions a member's words can make long, in units.
 *
 * A label is at most 64 characters when written, which is up to 128 units in
 * emoji, so it is cut here and the full one is in `about_workspace`. Project
 * names are shown whole or not at all, up to `MAX_COVERS_UNITS` of them; a
 * shortened name would be another project's. A skill line carries its page id
 * whole, and its title is held to `MAX_SKILL_TITLE_UNITS` so the description
 * has the rest. A reason a read
 * failed is one line.
 */
export const MAX_LABEL_UNITS = 64
export const MAX_COVERS_UNITS = 160
export const MAX_SKILL_LINE_UNITS = 130
export const MAX_SKILL_TITLE_UNITS = 40
export const MAX_REASON_UNITS = 120

/**
 * Home in the instructions (#218): what it takes is what the rest leaves, and
 * the rest always leaves at least `MIN_HOME_UNITS` — room for the lines around
 * Home and for saying what of it is not shown. When Home does not fit whole,
 * the sections it leaves out are named, each cut to `MAX_HOME_HEADING_UNITS`
 * and all of them to `MAX_HOME_UNSHOWN_UNITS`.
 */
export const MIN_HOME_UNITS = 600
export const MAX_HOME_HEADING_UNITS = 40
export const MAX_HOME_UNSHOWN_UNITS = 240

/**
 * How long `Home` may grow before the editor warns.
 *
 * Since #216 `initialize` does not carry Home; it tells agents to read it with
 * read_page before writing, and every agent that does reads all of it. Four
 * kibibytes is a page of conventions with room to spare, and past it the
 * editor says so without refusing the save.
 */
export const MAX_HOME_BYTES = 4096

/** `Bootstrap` is a deployment singleton, older than any workspace. */
export const BOOTSTRAP_PK = 'bootstrap'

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

/** One page of the driving index, and the cap on how many pages one request drives. */
export const DRIVE_PAGE_SIZE = 100
export const MAX_DRIVE_PAGES = 10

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

export const MEMBER_ROLES = ['admin', 'member'] as const
export type MemberRole = (typeof MEMBER_ROLES)[number]

export const MEMBER_STATUSES = ['active', 'banned'] as const
export type MemberStatus = (typeof MEMBER_STATUSES)[number]

export const MEMBERSHIP_ACTIONS = ['approve', 'promote', 'demote', 'ban', 'unban'] as const
export type MembershipAction = (typeof MEMBERSHIP_ACTIONS)[number]

export const BOOTSTRAP_STATES = ['reserved', 'completed'] as const
export type BootstrapState = (typeof BOOTSTRAP_STATES)[number]

/**
 * How long a request that writes pages may run.
 *
 * Named here rather than left in the function's own definition because
 * something else has to reason about it: a write commits its transaction and
 * then catches up its keyword rows and tallies outside it, so this is the
 * longest that catch-up can still be on its way after the write that ordered
 * it. Anything deciding that a tally is wrong has to outlast it.
 */
export const WRITE_REQUEST_TIMEOUT_SECONDS = 30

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
 * What an audit row records: the acts that take something out of history.
 *
 * Deletion is not here and does not belong here: a tombstone adds a revision
 * saying who wrote it, and history already answers "who deleted this". Purge
 * (the model before the wiki, removed in #159) and redaction (#231) are the
 * acts that leave nothing behind to be asked — a redacted revision or comment
 * keeps who and when, and loses what it said.
 */
export const AUDIT_ACTIONS = ['purge', 'redact'] as const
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

/** What one `TransactWriteItems` will accept. AWS's number, not ours. */
export const MAX_TRANSACT_ACTIONS = 100

/**
 * How many past revisions and comments one redaction may name, together (#231).
 *
 * All of them go in one transaction beside at most five fixed actions — the
 * member, the API key, the workspace, the page and the audit row — so the
 * limit is far under `MAX_TRANSACT_ACTIONS`; it is small because a redaction
 * is something an administrator names one record at a time, and a long list
 * is more likely a mistake than a need.
 */
export const MAX_REDACTION_TARGETS = 25

/**
 * How long one call of a whole page's purge (#231) works before it stops and
 * says to send it again.
 *
 * A page has no limit on its revisions or comments, so its purge is divided by
 * the clock, as the reconcile sweep's passes are, and not by a count of rows.
 * Half of `WRITE_REQUEST_TIMEOUT_SECONDS`: the objects function is killed at
 * that timeout, and the MCP request waiting on it — given the same — has to
 * get its answer before it is killed too. A step runs past the line by at most
 * one batch, which the other half absorbs. A purge stopped here keeps its mark
 * and resumes from the rows, so a short budget costs calls, never progress.
 */
export const PAGE_PURGE_BUDGET_MS = (WRITE_REQUEST_TIMEOUT_SECONDS * 1000) / 2

/**
 * How many revisions a page's purge empties in one transaction, beside the
 * page row that records their keywords (#231). Also held to
 * `PAGE_PURGE_KEYWORD_BYTES`, whichever is reached first.
 */
export const PAGE_PURGE_REVISION_BATCH = 20

/** How many comments a page's purge empties in one transaction, beside the page row (#231). */
export const PAGE_PURGE_COMMENT_BATCH = 50

/**
 * How many bytes of keyword names one batch of a page's purge may add to the
 * page row's `purgeKeywords` before they are settled (#231).
 *
 * A revision declares at most `MAX_KEYWORDS_PER_PAGE` keywords of at most
 * `MAX_NAME_BYTES` each, about 50 KiB, and a DynamoDB item is at most 400 KiB:
 * so a batch takes revisions until the next would carry it past this, and
 * always at least one. A batch is not taken while what is already waiting is
 * past it, so the set stays under twice this. The names are settled — each
 * round of settling reads the whole of `PageKeyword`, resumably, across calls
 * if it must — once what the batches added since the last settling passes
 * this, and after the last batch. A round's names (`purgeSettling`) and those
 * waiting beside it (`purgeKeywords`) are each under twice this, so the page
 * row stays well under DynamoDB's 400 KiB.
 */
export const PAGE_PURGE_KEYWORD_BYTES = 64 * 1024

/** How many pages a page's purge names as still linking a keyword it kept (#231). */
export const PAGE_PURGE_LINKED_FROM = 25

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
 * What a page is, and so what names it.
 *
 * A document is named by its normalised title, which is unique; an issue by a
 * number the server hands out, and its title may repeat. Nothing finer is a
 * type — `[[type:spec]]` is a keyword, by convention (Requirements R1).
 */
export const PAGE_TYPES = ['document', 'issue'] as const
export type PageType = (typeof PAGE_TYPES)[number]

/**
 * What a page's body is written in (#339): Markdown, or an SVG drawing.
 *
 * Chosen by whoever writes the page and recorded with each revision; never
 * guessed from what the body looks like. A revision that records none is
 * Markdown — every revision written before there was a choice — so only an
 * SVG one carries the field. A document may be either; an issue, and every
 * comment, is Markdown.
 */
export const PAGE_FORMATS = ['markdown', 'svg'] as const
export type PageFormat = (typeof PAGE_FORMATS)[number]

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
 * How many active comments after a page's current revision before
 * `comment_on_page` suggests folding them into the body (#176).
 *
 * A rule of thumb, from what real use showed: issues read with five and ten
 * progress comments past a body that had gone out of date. A suggestion, not
 * a limit — nothing is refused, and the reader decides what has settled.
 */
export const FOLD_SUGGESTED_AFTER = 3

/**
 * How far counting the comments past a body may go (#177 review).
 *
 * The count rides on `read_page` and on `comment_on_page` after its comment is
 * written, so it must never be what makes either slow or lets the invocation
 * time out with the comment saved and no answer — a retry would post it
 * twice. So it reads at most `COUNT_PAGES` queries of `COUNT_ROWS_PER_PAGE`
 * rows, hidden ones and events included, and gives up when `COUNT_DEADLINE_MS`
 * has passed, aborting a query still in flight. A count that stopped short is
 * not a count: it is reported as none, with the suggestion still made when
 * what was read already reaches it.
 */
export const COMMENTS_SINCE_BODY_ROWS_PER_PAGE = 200
export const COMMENTS_SINCE_BODY_PAGES = 5
export const COMMENTS_SINCE_BODY_DEADLINE_MS = 1_000

/**
 * Where a new document might belong instead (#179): `write_page` names a
 * keyword it links when at least this many other pages already link it — the
 * subject it is about may already have a page, or many records in pieces.
 * Real use had twenty records under one repository keyword, none indexed.
 */
export const PLACEMENT_SHARED_AFTER = 3
/** At most this many such keywords, most linked first, and this many of their newest pages by title. */
export const PLACEMENT_KEYWORDS_SHOWN = 2
export const PLACEMENT_TITLES_SHOWN = 3
/** The keywords of a new page looked at, so a page with a hundred does not make a hundred reads. */
export const PLACEMENT_KEYWORDS_READ = 20

/**
 * How far `survey_wiki` reads (#181). Each indicator reads a fixed, small
 * amount, so the answer and its cost stay the same however large the wiki
 * grows; past a bound the indicator says it is not complete rather than read
 * on. The whole survey has one deadline, and an indicator it did not reach is
 * named as not measured.
 */
export const SURVEY_DEADLINE_MS = 2_500
/** Rows per COUNT query, and queries per count, for the page totals and the pending index. */
export const SURVEY_COUNT_ROWS = 1_000
export const SURVEY_COUNT_PAGES = 2
/** Keyword rows read for the wanted and busy indicators, and documents for the unlinked one. */
export const SURVEY_WANTED_ROWS = 100
export const SURVEY_KEYWORD_ROWS = 20
export const SURVEY_RECENT_DOCUMENTS = 20
/** Examples an indicator carries, at most. */
export const SURVEY_ITEMS = 5
/**
 * How far `lastReview` reads a guide's comments, newest first, for the newest
 * one that stands on its own (#189): a summary posted with an edit is not a
 * review, and a run of them can stand in front of one.
 */
export const SURVEY_REVIEW_ROWS = 10
export const SURVEY_REVIEW_PAGES = 3
/**
 * How far `pagesPastBody` reads (#170): the most recently changed active pages
 * of each type the index looks through for ones with enough comments, how many
 * of those it checks, and the active comments it reads for each. Checking a
 * page is two reads, its body's revision and the count, one after another, so
 * the whole step is at most one read per type more than twice `CHECKS`.
 */
export const SURVEY_PAST_BODY_ROWS = 25
export const SURVEY_PAST_BODY_CHECKS = 10
export const SURVEY_PAST_BODY_COMMENT_ROWS = 100

/**
 * `list_pages`' `unlinked` (#183): the documents read and checked per call,
 * at most, and how long the checks — one posting-list read each, all at once
 * — may take before the call is refused rather than answered from part of
 * them.
 */
export const UNLINKED_PAGE_SIZE = 25
export const UNLINKED_DEADLINE_MS = 3_000

/**
 * When a connection's instructions offer a reorganisation (#187), and when they
 * keep quiet. Rules of thumb, to be tuned from use, never a verdict:
 *
 * - at least `MIN_DOCUMENTS` recent documents were read, so a new wiki with
 *   three pages is not told it needs tidying;
 * - at least `SHARE` of them had nothing linking them — real use had 17 of 20;
 * - and nobody has commented on the guide to the contents in the last
 *   `QUIET_DAYS`, which is where the guide asks a review to be recorded: a
 *   review, or a decision not to, quiets it for that long. A quiet spell after
 *   a review, not a schedule.
 *
 * Read under its own short deadline beside the other connection reads; out of
 * time or failing, nothing is said.
 */
export const REORGANISE_HINT_MIN_DOCUMENTS = 10
export const REORGANISE_HINT_SHARE = 0.5
export const REORGANISE_HINT_QUIET_DAYS = 7
export const REORGANISE_HINT_DEADLINE_MS = 1_000
/**
 * The whole hint call from the MCP side — signing, the request, AppSync and
 * the resolver's own second, and any retry — after which it is abandoned and
 * the connection goes on without the offer (#188 review).
 */
export const REORGANISE_HINT_CALL_MS = 1_500
/** How `lastReview` says there is no guide page to comment on (#188 review), so the hint can tell that from "no review yet". */
export const LAST_REVIEW_NO_GUIDE = 'unknown: there is no guide page to record a review on'
/** The survey steps the hint reads, and no others. */
export const REORGANISE_HINT_STEPS = ['unlinkedRecentDocuments', 'lastReview'] as const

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
 * up to 300 seconds. Twenty requests' lives is twice the sweep's, and the
 * multiplier is room for a write that was already on the wire when its Lambda
 * was killed, and for the clock skew between whoever stamped the row and
 * whoever reads the stamp.
 */
export const KEYWORD_RECOUNT_GRACE_MS = 20 * WRITE_REQUEST_TIMEOUT_SECONDS * 1000

/**
 * Where the keyword recount carries on from: the last keyword a run finished
 * before its share ran out, or nothing once a run has reached the end.
 *
 * An attribute of the one `Workspace` row that the schema does not declare
 * (#159). It used to be a `SweepCursor` row, and that table went with the
 * model from before the wiki. No other table that stays has a row it could
 * live in without being exported, imported or read as vocabulary, and this
 * one is none of those: an export copies the description's five fields by
 * name, an import sets those same five and nothing else, and an undeclared
 * attribute is not part of the GraphQL type. An import that leaves a place
 * behind costs nothing — it is a key to start after, not a row it needs.
 *
 * Named here rather than in the sweep because `backend.ts` names it too: the
 * sweep's `UpdateItem` on that row is granted for this attribute and the key
 * and nothing else.
 */
export const KEYWORD_RECOUNT_PLACE = 'keywordRecountAfter'

/**
 * When the sweep found every live page in `byTypeActive` (#266): the instant
 * a whole pass over `byTypeStatus` found no page without a `typeActiveSk`.
 *
 * Until it is there, the `active` list reads `byTypeStatus` instead, because
 * a page written before #266 has no `typeActiveSk` and `byTypeActive` would
 * leave it out — silently, and a list that drops pages without saying so is
 * worse than one ordered by a coarser key. Once it is there it stays: every
 * writer from #266 on writes the key with the page, an import writes it for
 * every page it restores, and no write takes it off a live page.
 *
 * On the `Workspace` row for the reasons `KEYWORD_RECOUNT_PLACE` is: no other
 * row could hold it without being exported, imported or read as something
 * else, and the sweep's attribute-limited `UpdateItem` there is granted for
 * this name too. An import leaves it as it found it, which is harmless for
 * the same reason it stays: the rows an import writes carry the key.
 */
export const ACTIVE_ORDER_FILLED = 'activeOrderFilledAt'

/**
 * Where the sweep that leaves `ACTIVE_ORDER_FILLED` carries on from (#266): the
 * partition of `byTypeStatus` it was reading and the key it had read to, and
 * whether this walk has written or failed on any page. A run whose share runs
 * out keeps it here, so the next run goes on rather than starting at the top,
 * and a workspace too large to read in one share still reaches the end.
 * Removed with the mark. On the `Workspace` row, for the reasons above.
 */
export const ACTIVE_ORDER_PLACE = 'activeOrderPlace'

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

// ---------------------------------------------------------------------------
// Page files (#163)
// ---------------------------------------------------------------------------

/**
 * The largest file a page may carry, in bytes: 25 MiB.
 *
 * One presigned `PUT`, which S3 takes up to 5 GB, so the limit is not S3's. It
 * is what keeps a file something a person attaches to a page — a screenshot, a
 * log, a PDF — rather than a place to keep a dataset, and what keeps one
 * upload inside the fifteen minutes its URL is good for on a slow line.
 */
export const MAX_PAGE_FILE_BYTES = 25 * 1024 * 1024

/**
 * How long an upload URL is good for, in seconds.
 *
 * Long enough to hand the URL to `curl` and send 25 MiB over a poor
 * connection; short enough that one pasted somewhere by mistake is dead by
 * the time anybody reads it. The bytes it lets in are pinned by the signature
 * (size, type, and that nothing is there yet), so a leaked one can at most
 * deliver the bytes it was asked for.
 */
export const FILE_UPLOAD_URL_SECONDS = 15 * 60

/**
 * How long a download URL is good for, in seconds.
 *
 * A link is handed out after the member check and is a bearer credential for
 * the bytes from then on, so it lives exactly as long as it takes to follow
 * it. Anybody who needs the file again asks again, and is checked again.
 */
export const FILE_DOWNLOAD_URL_SECONDS = 5 * 60

/**
 * The longest a file's name may be, in UTF-8 bytes. The usual file system
 * limit, so a name that came from a disk fits back onto one.
 */
export const MAX_FILE_NAME_BYTES = 255

/**
 * The longest a declared content type may be. RFC 6838 caps each of the two
 * names at 127 characters; one type and one subtype at most fit in this.
 */
export const MAX_CONTENT_TYPE_BYTES = 255

/** What a file is said to be when the uploader does not say. */
export const DEFAULT_CONTENT_TYPE = 'application/octet-stream'

/**
 * How many of a page's files `readPage` lists, newest first.
 *
 * A bound on the answer rather than on the page: a page may carry more, and
 * the answer then carries `filesCursor`, which reads the rest. Fifty rows of
 * at most a few hundred bytes each is noise beside `PAGE_READ_BUDGET_BYTES`.
 */
export const PAGE_FILES_LISTED = 50

/** The statuses a file row moves through: written before the bytes, ready once they are seen. */
export const PAGE_FILE_STATUSES = ['pending', 'ready'] as const
export type PageFileStatus = (typeof PAGE_FILE_STATUSES)[number]

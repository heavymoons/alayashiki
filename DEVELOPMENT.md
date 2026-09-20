# Development

Working on alayashiki itself. Its Japanese counterpart is [DEVELOPMENT.ja.md](DEVELOPMENT.ja.md).
If you want to *run* alayashiki rather than change it, see [SETUP.md](SETUP.md).

> These steps have not yet been executed end-to-end against a live AWS account. Please report what
> breaks.

## What you need

- Node 22 or newer, and pnpm.
- AWS credentials the CLI can use — `aws sts get-caller-identity` should answer. The sandbox deploys
  into whatever account and region those credentials resolve to.
- `jq`, for the commands below.

## How dependencies are resolved

The arrangement follows ampless, which runs the same stack in production.

- **esbuild is a direct devDependency.** Amplify bundles each function by shelling out to
  `pnpm exec -- esbuild`, and pnpm's isolated `node_modules` does not link a transitive
  dependency's binary. Without it the deploy fails at `FailedToBundleAsset` with
  `Command "esbuild" not found`.
- **`pnpm.onlyBuiltDependencies` allows esbuild's build script**, which is what installs its
  platform binary. pnpm blocks package build scripts by default, so the allowlist is not optional —
  and it stays an allowlist, so nothing else runs a postinstall by accident.
- **`pnpm.overrides` pins esbuild to `^0.28.1`**, past the versions transitive dependencies ask
  for. Anything below it carries GHSA-gv7w-rqvm-qjhr and GHSA-g7r4-m6w7-qqqr.
- **`.npmrc` sets `auto-install-peers=true`**, so peer ranges resolve rather than warn.

AWS SDK versions matter more here than in an ordinary app: Amplify's bundler inlines
`@aws-sdk/*` into the Lambda artifact rather than relying on the runtime's copy, so the declared
version is the one that ships. Functions pin `runtime: 22`.

## The loop

```sh
pnpm install
pnpm test     # unit tests
pnpm lint     # eslint and tsc --noEmit
pnpm build    # static export of the web UI
```

`pnpm test` and `pnpm lint` need nothing from AWS. They cover the pure parts — index key shapes,
normalization, the inline-storage boundary — and the backend definition's types.

## Tests that need a database

Most tests need nothing. The ones named `*.integration.test.ts` run the real
handler modules against DynamoDB Local, because what they check is what a
condition does — whether a compare-and-swap actually refuses a stale write,
whether a child counter keeps a non-empty directory alive — and a mock is free
to get exactly that wrong.

```sh
pnpm ddb:start          # docker, in-memory, shared database
pnpm test:integration
pnpm ddb:stop
```

**`-sharedDb` is not optional.** DynamoDB Local keeps a separate database per
access key and region by default, so without it the tables a test creates are
invisible to the handler that reads them, and every call fails with
"Cannot do operations on a non-existent table".

The tables are declared in [amplify/testing/tables.ts](amplify/testing/tables.ts),
which restates the key schemas and indexes from the data schema. It is a
duplicate, and the risk is real: move an index in one and not the other, and
these tests pass against a shape production does not have.

`pnpm test` skips them, so a machine without Docker still runs everything else.

**How long a test may take.** `pnpm test:integration` runs under
[vitest.integration.config.ts](vitest.integration.config.ts), which gives a test
sixty seconds and a hook a hundred and twenty, against vitest's own five and ten.
These tests talk to a database over a socket, and every file running at that
moment shares its one instance. Five seconds is a budget for a pure function;
under it the suite passed on an idle machine and failed on a busy one, with
nothing wrong in the code either time. The hooks get more again because each
file's `beforeAll` creates every table, one at a time, before its first test.
**A test that needs longer than sixty seconds says so itself** — the `120_000`
and longer written beside some of them — and one that does not, carries no
timeout at all. The one exception runs the other way: the three `30_000` in
[lately.integration.test.ts](amplify/functions/objects/lately.integration.test.ts)
are shorter than the default, not longer. They are the thirty seconds the objects
Lambda has for a whole invocation, which is what those tests are about, so they
were left as that number rather than folded into the default.

**The number of workers is not pinned.** vitest's default is
`availableParallelism - 1`, and what that number does to these tests was
measured: the slowest test carrying no timeout of its own took **713 ms with 4
workers, 2065 ms with 9** (the default on a ten-core machine) **and 5081 ms with
16** — past the old five-second budget, which is exactly how the suite used to
fail. It rises with every worker added, because every worker is waiting on the
same database. GitHub's `ubuntu-latest` runners have 4 vCPUs, so CI runs 3
workers, inside the safest of those. **Raising it is the dangerous direction**:
more workers do not make one database answer faster, they make each request
wait longer for it.

## CI

[.github/workflows/check.yml](.github/workflows/check.yml) runs on every push to
`main` and on every pull request, as four jobs:

- `unit` — `pnpm test`
- `lint` — `pnpm lint`
- `build` — `pnpm build`
- `integration` — `pnpm ddb:start`, a wait until DynamoDB Local answers, then
  `pnpm test:integration`, and `pnpm ddb:stop` whatever happened

**Those four names are the required checks.** Branch protection refers to them
by name, so renaming a job removes it from what a merge waits for, without
anything failing to say so. Every job takes its Node version from
[.nvmrc](.nvmrc) and installs with `--frozen-lockfile`.

Two things about `integration` look optional and are not. **The database is
started as a step rather than a `services:` container**, because the image does
not pass `-sharedDb` by itself and GitHub documents no way for `services:` to
hand a container arguments — not something to count on for the one flag every
test depends on. **And the job waits for the database to answer before testing**,
because a suite that finds nothing listening skips rather than fails: a run that
started a second too early would report every integration test skipped, and go
green having checked nothing. The wait gives up after sixty seconds.

`lint` and `build` copy [.github/ci/outputs.json](.github/ci/outputs.json) to
`amplify_outputs.json` first, because the app imports that file and no checkout
has one. Its values are placeholders. It carries only the properties the code
reads by name, so if a change starts reading another, `lint` fails with
`Property '…' does not exist` — add that property there.

## A sandbox

```sh
pnpm sandbox
```

`ampx sandbox` deploys a personal stack into your account, then watches for changes and redeploys
them. It writes `amplify_outputs.json`, which is deployment output and is never committed — it
belongs to your deployment, not to the repository.

The first sandbox in an account and region also bootstraps CDK there, which adds several minutes to
that one run.

Remove it with:

```sh
pnpm sandbox:delete
```

That deletes the stack and everything in it, including the workspace's data.

## When a sandbox stack is stuck

A stack whose **first** create failed sits in `CREATE_FAILED` and cannot be updated — the next run
reports `NoStack: CloudFormationStack object does not hold a stack`, which reads like a CDK bug and
is not one. Delete it and deploy again:

```sh
pnpm sandbox:delete
```

The reason the create failed is in CloudFormation, not in the CLI output. The parent stack names the
nested stack that failed, and that nested stack's events carry the actual message:

```sh
aws cloudformation describe-stack-events --stack-name <nested-stack-arn> \
  --query 'StackEvents[?ResourceStatus==`CREATE_FAILED`].{Logical:LogicalResourceId,Reason:ResourceStatusReason}'
```

## Passkeys, and the domain they are bound to

The user pool carries `webAuthnRelyingPartyId`, which **must be the domain the app is served from** —
a passkey registered under one domain is not offered under another. It comes from
`ALAYASHIKI_WEBAUTHN_RP_ID` and defaults to `localhost`, which is what a sandbox driven by
`pnpm dev` needs. A real deployment sets it to its own domain, as a deploy-time argument rather
than a tracked value.

Two consequences worth knowing before changing it:

- Passkeys need the **Essentials tier**, which is priced above Lite.
- These settings are reported by `aws cognito-idp get-user-pool-mfa-config`, **not** by
  `describe-user-pool`, which returns null for them whether or not they are set.
- Cognito will not accept them as an **update** to an existing pool — CloudFormation fails with
  `User pool attributes cannot be changed after a user pool has been created`, and the sandbox has
  to be recreated. A fresh deployment is unaffected. **This holds for a real deployment too**, where
  recreating the pool means losing every account, which is why `SETUP` settles the relying party
  before the first deploy rather than after.
- Changing it leaves the stack and the pool disagreeing. Deploying a new relying party against an
  existing sandbox failed as above **and the pool's live WebAuthn configuration changed anyway** —
  `get-user-pool-mfa-config` reported the new value while CloudFormation reported failure. Read the
  pool, not the template, when you need to know what is in force.

## Exercising the bootstrap

The claim and the approval gate are the parts unit tests cannot reach. Run the sandbox, start the
app against it, and register in the browser:

```sh
pnpm sandbox   # writes amplify_outputs.json, which the app reads at build time
pnpm dev
```

The first registration should sign straight in and come back as `admin`; a second address should be
told it is waiting for approval, and stay unable to sign in. Approving it is the CLI command in
[SETUP.md](SETUP.md) until the admin screen exists.

**The claim is once per deployment.** A completed bootstrap matches neither branch of the claim
condition, so the second registration cannot become an admin no matter what happens to the first.
To get a fresh one, delete the sandbox and deploy again.

What the triggers did is in CloudWatch Logs — they log a JSON line per outcome
(`bootstrap.claim.reserved`, `bootstrap.claim.declined`, `bootstrap.completed`,
`membership.created`).

## Why the Cognito triggers do not touch DynamoDB

Three references would otherwise close a loop that CloudFormation rejects with
`CloudformationStackCircularDependencyError`:

1. **data → auth.** The AppSync API authorizes against the user pool, so the data stack references
   the auth stack. This one is not optional; it is what `defaultAuthorizationMode: 'userPool'`
   means.
2. **auth → the trigger.** The user pool references the Lambda it invokes.
3. **the trigger → data.** A `grantReadWriteData` or a table name passed with `addEnvironment`
   is a reference to a data-stack resource.

The third is the only one that can go, and moving the function between stacks does not remove it —
placing an auth trigger in the data stack simply makes the cycle `auth ↔ data` directly.

So the triggers hold no references to data at all. They call custom mutations
(`claimBootstrap`, `completeBootstrap`, `createApprovedMember`), and the endpoint reaches them
through **SSM at runtime**, which is Amplify's mechanism precisely because it is not a
CloudFormation reference. `getAmplifyDataClientConfig(process.env)` reads it and the data client
signs with the function's own IAM role. The grant is schema-level — `allow.resource(...)` cannot be
expressed on a custom operation — and the three mutations carry no rule of their own, so those two
functions are the only callers.

Behind the mutations, [amplify/functions/bootstrap/](amplify/functions/bootstrap/) does the actual
`TransactWriteItems`. It lives in the data stack with the tables, where grants and table names are
same-stack references. Any future function that writes tables belongs there too, and any function
the user pool invokes belongs in the auth stack without data references.

This is also what the design asks for on its own terms: writes go through the data API, and a
trigger is a client of it in the same way the MCP handler will be.

## Changing the schema, and what it costs

Pull, install, and the running sandbox redeploys:

```sh
git pull
pnpm install
```

**Some schema changes replace a table and take its data with them.** DynamoDB cannot alter a key
schema in place, so changing a model's `.identifier([...])`, renaming a model, or changing the type
of a key field destroys and recreates the table. Adding or removing a secondary index is applied in
place, but one index change is processed at a time and a large backfill takes a while. While the
first slice is still being built, treat sandbox data as disposable and recreate it after any change
to a key's shape.

Two rules are worth keeping in mind while editing
[amplify/data/resource.ts](amplify/data/resource.ts):

- **Every model disables every generated operation.** A generated mutation writes a row directly and
  bypasses the transaction that keeps facets, tags and history in agreement. A generated query
  cannot consult `Member.status`, so it would keep answering a banned member's pre-ban token.
- **The schema needs at least one custom query.** With every generated operation disabled, a
  schema carrying only mutations has no `Query` root, and AppSync rejects it with
  `There is no top level schema object defined`. `getViewer` is that query, and it would exist
  anyway — every authenticated path needs the caller's `Member` row.
- **Every index owns its own key fields.** A sparse index drops an item only when *that index's* keys
  are absent, so two indexes cannot share one key field and behave.

## Rolling out the blob relations

`ObjectBlob` holds one row per stretch of S3 bytes an object has ever named, and everything that
deletes reads it. It arrived after bytes had already been written, so the rows have to catch up
before anything is allowed to act on their absence. The order below is not a suggestion — each step
is what makes the next one safe.

1. **Deploy the writers that reserve before they write.** Every path that puts bytes —
   `initiateUpload`, `completeUpload`, `putFile`, `storeBody` — writes a row naming the key first,
   so from here on nothing new goes unnamed.
2. **Wait, and this is the step nobody wants to take.** Two clocks have to run out: the longest a
   Lambda started under the old code can still be running, and the reservation window the last old
   `initiateUpload` handed out (`RESERVATION_MS`, an hour) plus the life of the presigned PUT it
   returned. **Skipping it is what makes the backfill worthless.** The scan finishes, the flag goes
   up, and an old writer still running at that moment puts bytes nothing names — behind a flag that
   now says everything is named. The gap does not close by itself, because nothing afterwards ever
   looks again.
3. **Run the backfill by hand.** `backfill-blobs` carries no schedule, for exactly this reason: it
   has to happen at a point somebody can name. It walks the revisions and the artifacts and writes
   the missing rows, rebuilds `TagStat` and `TagPair` from the tag rows that are actually there, and
   then re-scans. Only a re-scan finding nothing unnamed writes the `complete` flag. It keeps its
   place, so invoke it again until it answers `complete: true`:

   ```sh
   aws lambda invoke --function-name <the function Amplify deployed for backfill-blobs> /dev/stdout
   ```

   If it ever answers with `missing` above zero, the flag will never go up: something the writing
   passes should have covered was not. Delete the `BackfillState` rows and run it from the start
   rather than pressing on.

   **The same invocation carries a second repair, with a flag of its own.** `FindingCurrent` holds
   one row per `(anchor, type, subject)` a finding is current under, and `record_finding` reads it
   to decide what a new finding retires — strongly consistent, off the base table's own partitions,
   because the search it replaces answered from one eventually consistent page per anchor and lost a
   predecessor the moment fifty newer findings about something else sat on top of it. The findings
   written before this existed have no rows, so a pass walks the objects and writes them. Its flag
   is **`complete-finding-current`**, not `complete`: this deployment may have raised `complete`
   years ago, and a run that finds that flag up does nothing at all. The top-level `complete: true`
   is the conjunction of all three — the due-date migration below is the third — so "invoke it
   until it says complete" is still the whole instruction; `blobs`, `findings` and `dates` beside
   it say which repair is still going.

   **The vocabulary passes are also the repair for the drift that came before them.** Counts were
   maintained best-effort by every write, so they are short wherever one of those failed, and a row
   that fell to zero was never removed. Deletion no longer works that way — it records what it owes
   in the same transaction and a worker carries it out — but nothing retroactively corrects what
   drifted while it did. These passes are the correction, and they are re-runnable for exactly that
   reason: delete the `BackfillState` rows and invoke it again, which recounts every tag from the
   `ObjectTag` rows that are actually there and drops the rows whose carriers are gone.

   **Check that no cleanup job is open before running them.** They write counts as absolute values,
   and a half-applied `vocabulary` job applies the rest of its decrements afterwards — which would
   take a shared tag below what its objects say. The `CleanupJob` partition answers that question
   strongly consistently, and `reconcile-artifacts` empties it within the hour.
4. **The sweep for ownerless versions opens itself, a day later.** `reconcile-artifacts` reads the
   flag on every run, and acts on it only once the flag has stood for the same grace period it
   applies to bytes. The backfill verifies against the base table and raises the flag the moment
   that agrees, while the rows it wrote seconds earlier may not be in the index the sweep asks —
   and those rows name exactly the keys nothing else does. With the flag settled, a `committed/`
   version more than a day old with no `Artifact` row and nothing in `ObjectBlob` naming its key is
   deleted. Those are the bytes a `putFile` left behind when it wrote them and then died before its
   transaction, and no purge could ever have collected them: a purge starts from an object, and
   these belong to none.
5. **Then purge, which is gated twice.** The request reads this flag: `purgeObject` refuses until
   the backfill has finished *and* settled for the same grace period the sweep waits out, because a
   file stored before `ObjectBlob` existed names no bytes and a purge of it would report success
   while leaving every version in the bucket. The second gate is `PURGE_ENABLED` in
   [amplify/shared/constants.ts](amplify/shared/constants.ts), and **it is `true`**: the worker
   landed with it. A request now makes the content unreachable and writes down a job, and the hourly
   `reconcile` carries that job through its four phases — the vocabulary correction, every S3
   version and delete marker of every key the object ever named, the redaction of every revision,
   and a re-scan afterwards that has to come back empty before the relation is dropped and the job
   closed. A deployment that has not reached step 3, or that has reason to distrust the worker,
   turns that constant back to `false` rather than removing the code; without a worker a request
   commits and there is no second half — the content is unreachable, the job never closes, the bytes
   stay, and that object's tags stay withheld from the vocabulary. The two refusals say which of
   them answered, in the message and in the log's `reason` (`not-enabled`, `backfill-unsettled`).

   **Where a person asks for one.** On the file, at `/files`: open it, and whoever placed it — or an
   admin — is offered *Destroy the content…* beneath its history, behind a confirmation that says
   what goes and what stays. There is no other route and there is not meant to be one. `purgeObject`
   reads `identity.sub` and takes no `actorId` argument, so an IAM-signed call carries nobody and is
   refused; purge appears in no MCP tool list.

   **Which refusal you are looking at.** Five are distinguishable, the screen gives each its own
   words rather than one message five times, and **none of them destroys anything** — each is refused before the transaction or by
   it as a whole, so a refusal is a request that did not happen rather than a purge that half did:

   - `purge is not enabled in this deployment` — the constant above is `false`. Deploy a worker and
     turn it back on. Logged as `reason: not-enabled`.
   - `purge cannot run until the ObjectBlob backfill has finished and settled` — step 3 has not
     finished here, or it finished less than `SWEEP_GRACE_MS` ago. Invoke `backfill-blobs` until it
     answers `complete: true`, then leave it a day. Logged as `reason: backfill-unsettled`.
   - `this file changed while the purge was being prepared` — somebody wrote to the file between the
     read and the transaction, and the request holds itself to the version it read the tags from.
     Asking again is the whole fix.
   - `a purge is for whoever placed this file, or for an administrator` — neither axis matched.
     Logged as `reason: not-creator-or-admin`, beside `no-subject` for an agent's call and
     `not-a-member` for an account that is not active.
   - `purge is held by a workspace transfer: <kind> <transferId> (phase <phase>)` — an export or an
     import holds the `Workspace` row (`transferKind`, `transferId`, `transferSince`,
     `transferPhase`), because its archive under `exports/` or `imports/` is a copy of the content
     that no purge would reach. The hold is a condition in the purge's own transaction — on the
     `treeVersion` update for a live file, on a `ConditionCheck` for a tombstone, first in both — so
     it cannot be passed by a hold taken a moment after the purge looked. Asking again does not help:
     for an export, invoke its `delete` for that `transferId`, which removes the archive and releases
     the hold; for an import, let it run to completion, which does the same. When the tree also
     moved, this is the one reported, because it is the one that lasts. Logged as
     `reason: transfer-held` with the `transferId`, kind and phase.

   The first two and the last are the deployment's answer and are the same for every file; the two
   between are about this file and this caller. Reading them as one message is how a workspace concludes it cannot
   purge anything when what actually happened was that one person could not purge one file.

**What a caller sees that they did not before.** Three refusals are new, and each says what to do:

- `an anchor has to name where the work is: repo: url: project: — topic:x does not`. `record_finding`
  has promised those three namespaces in its own error message since it was written and never
  checked them; they are what `FindingCurrent` is partitioned by, so a finding anchored anywhere
  else would carry no row for that anchor and would be neither found nor retired.
- `at most 5 anchors: 7 distinct ones were given`. The cap `find_context` has always read under,
  now applied to writing too — retirement costs one exact read and one row per anchor. Anchors are
  deduplicated first, so a repetition costs nobody a place.
- `a finding may be current under at most 5 anchor and type pairs`. This bounds **growth**, not
  size: a note that is already past it — the old rules had no cap, and two `type:` tags reach the
  same place — can still be edited, retagged and, above all, shrunk. Only a write that would leave
  it claiming more than it claims now is refused.

**A finding too large to index is left alone, and says so.** A note the old rules allowed — twenty
anchors and four durable types — would be eighty index rows, and indexing it would make its own
delete a hundred and ten actions and its retirement a hundred and eleven, against DynamoDB's hard
hundred. Every way out would then be a write of that size, the trim included. So the pass refuses to
index it, logs `backfill.finding_blocked` with the object and the count, and the re-scan logs
`backfill.finding_blocks_flag` and **will not raise the flag while one exists**. That is what keeps
those notes workable: the flag being down keeps `record_finding` on the search, which can still
retire them, and their own writes stay cheap because there are no rows to maintain. Trim them to
five pairs, delete the `BackfillState` rows, and run it again.

**`record_finding` is gated the same way, and fails soft rather than refusing.** Until
`complete-finding-current` has stood for `SWEEP_GRACE_MS`, a retirement is decided the way it was
before — the fifty-row search — because an exact read of a table that has no rows yet would retire
nothing at all, silently and confidently. Afterwards it is decided by intersecting the index
partitions. The rows themselves are written from the moment this code is deployed, by the same
transaction that writes the tags, which is what makes the order of the two halves safe.

Steps 3, 4 and 5 are gated on the flag rather than on a deploy, so shipping the sweep before running
the backfill changes nothing until the backfill says so. Step 5 is gated on the flag *and* on the
constant, and the constant is the only one of the two a person moves. The wait in step 2 is the only
part that cannot be enforced by code, which is why it is written down here.

## Making every due date a day

A due date used to be an instant. `new Date("2026-09-02")` is midnight UTC, so the task screen stored
`2026-09-02T00:00:00.000Z` — which in Tokyo never showed and in California read as **September 1st**.
It is a `YYYY-MM-DD` now, checked for the shape *and* for the day existing, at every door that can
write one: `createObject`, `updateObject` and `clarifyTask`, which is `create_object` and
`clarify_task` from MCP and the task screen from the browser.

The order is the same shape as the one above, and shorter, because nothing here acts on an absence.

1. **Deploy first.** From then on the three doors refuse anything that is not a day, so nothing new
   arrives in the old form. Both forms read and sort correctly while the table holds a mixture:
   `statusDueSk` puts the date in front and the two spellings differ only after the ten characters
   that decide which day it is, so a listing read half way through the migration is still in date
   order. **A save also converts the date it carries through** — most saves are given no date at
   all and put back whatever they read, so a writer that read a row before the migration and
   commits after it would otherwise store the instant again, with the flag already up and nothing
   saying so. `storedDueAt` asks `readLegacyDueAt`, the same question the migration asks, at the
   one place a facet is built; what it will not decide it writes back untouched, so those rows stay
   counted.
2. **Then run the backfill**, which is the same Lambda and the same instruction — invoke it until it
   answers `complete: true`. Its own answer is `dates` beside `blobs` and `findings`, and its flag is
   **`complete-due-dates`**. It converts the date and the sort key in one conditional write per row,
   yields to any row a live writer has moved under it, and writes nothing at all the second time.

**What it will not convert is the point of it.** Only exact midnight UTC becomes a day, because that
is the form the web UI wrote and its day is not in question. The description said "ISO 8601", so
`2026-09-02T23:00:00-08:00` could be stored too — normalised that is the 3rd, read as a wall-clock day
it is the 2nd, and nothing recorded which was meant. Guessing would move somebody's deadline by a day
without saying so. So every other value is **counted, not dropped and not rewritten**, and each is
named in the log with what is wrong with it:

- `backfill.due_date_unconvertible` with `form: offset` — an instant carrying an offset.
- `form: non-midnight` — an instant at some other time of day.
- `form: impossible` — the right shape and not a day, such as `2026-02-30`.
- `form: unreadable` — never a date at all.
- `form: unreadable-key` — a `statusDueSk` that does not even end in the object's own id, so there is
  no date in it to replace. **The key is never split on `#`**: `dueAt` was unvalidated, so the value
  in front may contain one, and what follows it is recognised from the right instead.

**`statusDueSk` has had two shapes, and the migration reads both.** From the first commit until
`b29c06c` (2026-08-30) it was `{dueAt}#{objectId}`; that commit added `{createdAt}` and the capture
position in the middle and left the rows already written alone — *"Existing rows keep the old key
until next written."* A row untouched since then still carries two elements. The longer shape is
tried first, and a converted row keeps the number of elements it had: both order by the date in
front, which is the only thing the index is read for.

The re-scan that decides the flag logs its own event, `backfill.due_date_unmigrated`, with a `fault`
rather than a `form`. Four of those faults are the `form:` values above, still there after a pass;
two are only ever its own:

- `fault: key-disagrees` — the date in the key is not the date in `dueAt`. Nothing writes that today;
  a row this refuses to convert and refuses to re-key keeps it.
- `fault: midnight` — a value that *could* have been converted and was not, which means the pass
  stopped before it on the key. Unlike the others it does not name something undecidable, so it is
  the one to look at first: a row counted for it is a bug or a key nobody could read, not somebody's
  ambiguous deadline.

**One of those left is enough to keep the flag down**, and that is deliberate: the flag says every due
date in this workspace is a day. Read the log, decide what each one meant, edit those tasks, then
delete the `BackfillState` rows and run it again.

## Where the design lives

The [Wiki](https://github.com/heavymoons/alayashiki/wiki) is authoritative, and
[Requirements](https://github.com/heavymoons/alayashiki/wiki/Requirements) wins where pages
disagree. Implementation work is tracked in
[#1](https://github.com/heavymoons/alayashiki/issues/1), whose checklist is the working definition
of done for the first slice.

Documentation in this repository is written in English and paired with a `.ja.md` counterpart. A
change to one is incomplete until the other says the same thing.

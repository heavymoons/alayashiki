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
pnpm build    # next build: the web UI as Amplify Hosting serves it, rendered on the server
```

`pnpm test` and `pnpm lint` need nothing from AWS. They cover the pure parts — index key shapes,
normalization, the inline-storage boundary — and the backend definition's types.

`pnpm build` is `next build`, and what it makes is a server build in `.next`, which
[amplify.yml](amplify.yml) hands to Amplify Hosting to run — not a set of static files. It and
`pnpm lint` read `amplify_outputs.json`: a sandbox writes one, and without one copy
[.github/ci/outputs.json](.github/ci/outputs.json) into place as [CI](#ci) does. What the server
side of the web UI may do is in the [README](README.md#layout): read who is asking, with their own
token, and nothing more.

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
`main` and on every pull request, as five jobs:

- `unit` — `pnpm test`
- `lint` — `pnpm lint`
- `build` — `pnpm build`
- `audit` — `pnpm audit:critical`, and the full count printed whatever that
  decided. The script is named `audit:critical` rather than `audit` because
  `pnpm audit` is a built-in command and would shadow a script of that name
- `integration` — `pnpm ddb:start`, a wait until DynamoDB Local answers, then
  `pnpm test:integration`, and `pnpm ddb:stop` whatever happened

**Those names are the required checks.** Branch protection refers to them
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

## What `pnpm audit` says, and what is done about it

`pnpm audit` on this repository reports a standing count, and the count is not a
count of ways in. Nearly every finding is in the dependency graph of
`@aws-amplify/backend-cli` — the code generators, the schema importer, the CDK
toolkit — which runs on a developer's machine or in an Amplify build, and never
in a deployed Lambda or in anything the browser loads.

**The gate is `critical`, and the repository keeps that at zero.** A job that
failed on high and moderate would have been red from the day it was added and
stayed red, because some of those have no published fix at all; a check that is
always red is a check nobody reads. So the CI job fails on critical and prints
the rest. A new critical means something happened.

### What is held, and why

Everything below is reached only through `@aws-amplify/backend-cli` or
`@aws-amplify/backend` — `ampx` and its code generation — and every one of them
is fed input this repository authors: our own GraphQL schema, our own
configuration. None of it parses anything a member or a visitor can supply.

| package | installed | advisory needs | why it is held |
| --- | --- | --- | --- |
| `braces` | 3.0.3 | — | **No fix exists.** 3.0.3 is the latest release and the advisory covers it. Reached through `micromatch` → `fast-glob` under the CDK toolkit. |
| `immutable` | 3.7.6 | 3.8.4 | A minor bump to a transitive dependency of `@ardatan/relay-compiler`, inside Amplify's model generator. The jump is not verifiable without a deploy, and the generator reads our schema. |
| `lodash` | 4.17.23 | 4.18.0 | Same chain, through `@graphql-codegen/plugin-helpers`. 4.18 is the first minor after years of 4.17, and the advisory is about `_.template` compiling a hostile string. |
| `mysql2` | 3.9.9 | 3.22.0 | Amplify's SQL schema importer, for projects whose data source is a MySQL or Postgres database. This one has none, so the code never runs — and the advisory is about what a MySQL server can do to its client. |
| `csv-parse` | 5.6.0 | 7.0.2 | The same importer. The fix is two major versions away. |
| `@graphql-tools/utils` | one copy at 12.0.0 | 12.0.1 | Six copies are installed across four major lines; the vulnerable one is reached through `appsync-modelgen-plugin`. |

The judgement in each row is the same: a version bump on the deploy toolchain is
a change **nothing here tests** — CI does not run `ampx`, and neither does any
test — against an advisory that is not reachable. Taking it would be trading a
deploy nobody can verify for a risk that is not present.

`handlebars` was the exception and is pinned by an override in
[package.json](package.json): the fix was a patch inside the same minor, and it
cleared both of the criticals.

### When this needs looking at again

Run `pnpm audit` and compare against the table. A finding **not** in it is new,
and the first question about a new one is which of the two worlds it is in: the
deployed functions and the browser bundle, or `ampx` and the test runner. `pnpm
why <package>` answers that, and the answer decides whether it is urgent or
whether it belongs in the table.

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

## Seeing the CloudFormation without deploying it

Infrastructure that is only read at deploy time — a lifecycle rule, a retention period, an alarm —
can be checked without an account, by synthesising the template locally and looking at it:

```sh
CDK_OUTDIR=/tmp/synth \
CDK_CONTEXT_JSON='{"amplify-backend-namespace":"alayashiki","amplify-backend-name":"main","amplify-backend-type":"branch"}' \
npx tsx amplify/backend.ts
```

CDK synthesises on exit because `CDK_OUTDIR` is set, and the templates land in that directory.

**`amplify-backend-type` decides what you are looking at, and `branch` is the one that matters.** A
`sandbox` synth renders removal policies and auto-delete handlers that a real deployment does not,
so a rule about what survives a stack deletion checked against a sandbox template is checked
against the wrong template.

It is a render, not a deploy: it says what CloudFormation would be asked for, and nothing about
whether the account would grant it.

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

## The MCP surface

An agent reaches alayashiki through [amplify/functions/mcp/](amplify/functions/mcp/), and since
#127 it is offered the page tools and nothing else: `read_page`, `write_page`, `comment_on_page`,
`set_page_status`, `set_comment_status`, `delete_page`, `page_history`, `list_pages`,
`pages_linking`, `list_keywords` and `get_updates`. Each is one GraphQL field in
[page-resolvers.ts](amplify/functions/objects/page-resolvers.ts), sent as a hand-written document
from [tools.ts](amplify/functions/mcp/tools.ts) and registered in `MCP_DOCUMENTS` under that field's
name. `seedPages` is a field and not a tool: `initialize` calls it.

- **The object resolvers are still there**, and only the web UI calls them. Nothing in MCP reads the
  object tables any more, and the object fields no longer assemble a `lately` block — the web UI is
  never sent one.
- **`lately` rides on five fields**, `PAGE_FIELDS_CARRYING_LATELY` in
  [decisions.ts](amplify/shared/decisions.ts): the four page writes an agent makes while working,
  and `pagesLinking`. `tools.test.ts` walks `MCP_DOCUMENTS` and holds that list and the documents
  that select the block together.
- **`initialize`** calls `seedPages` first and goes on whatever it answers (`mcp.seed_failed` in
  the log), then reads the identity, the open issues and `Home` side by side. The instructions are
  the identity, the open issues, the rules from [guidance.ts](amplify/shared/guidance.ts), and
  `Home`'s body behind a line saying members wrote it, in that order and inside
  `MAX_INSTRUCTIONS_BYTES`. A read that fails costs its own section, which says so in one line.
- **Member-written strings printed as one line** — issue titles in the instructions, titles and
  snippets in the hook — go through `oneLine` in [content.ts](amplify/shared/content.ts), and the
  hook carries a copy of it because it is installed on its own (#113). Titles themselves are one
  line: `titleProblem` refuses control characters, for the live writers and for an import alike.

`amplify/functions/mcp/pages.integration.test.ts` drives every tool from a JSON-RPC request to
DynamoDB Local and back, through a stand-in for AppSync that keeps only what each document selected.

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

**The tables carry no deletion protection, and the bucket outlives the app.** The two are set
differently on purpose. `defineStorage` is given `keepOnDelete`, so deleting the app leaves the file
bytes and any archive under `exports/` behind — the archive being the one thing that reads back into
a new deployment. Protection on the tables would turn the replacement above into a failed deploy
rather than lost rows, which is worth something; it would also make the teardown this repository
documents — delete the app in the console — stop half way with a stack nobody can remove, and there
is no reliable way here to apply it to a branch and not to a sandbox, where `pnpm sandbox:delete`
needs the tables to go. So it is left off, and belongs with point-in-time recovery
([#67](https://github.com/heavymoons/alayashiki/issues/67)), which is what would make a protected
table restorable rather than merely undeletable.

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
   aws lambda invoke --function-name <the function Amplify deployed for backfill-blobs> --cli-read-timeout 0 /dev/stdout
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
write one: `createObject`, `updateObject` and `clarifyTask`, which were `create_object` and
`clarify_task` from MCP until the tools moved onto pages, and are the task screen from the browser.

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

## Taking a workspace out, and bringing it back

A personal workspace can be written out into its own bucket, carried away as ordinary files, and read
back into a deployment that has nothing in it. `export-workspace` and `import-workspace` are the two
halves, and neither carries a schedule, for the reason `backfill-blobs` has none: each one puts a
**transfer hold** on the `Workspace` row for as long as its archive is in the bucket, and a hold is a
decision somebody makes at a moment they can name.

Both are invoked by hand, and both are invoked **until they answer `complete: true`**. A run works to
a budget under Lambda's fifteen minutes, stops at the next unit — a page, or part of a long one —
when it is spent, and answers
`complete: false` with the step it stopped in; invoking it again carries on from there. A suspended
run is not an error and leaves nothing to clean up.

**Which function to invoke.** Amplify gives each function a physical name of its own, so the names in
this repository are what to look *for* rather than what to type — the same `<the function Amplify
deployed for …>` the backfill above is invoked by:

```sh
aws lambda list-functions --query 'Functions[].FunctionName' --output text \
  | tr '\t' '\n' | grep -iE 'export|import'
```

Every invocation below passes `--cli-binary-format raw-in-base64-out`, because AWS CLI v2 reads
`--payload` as base64 without it.

**And `--cli-read-timeout 0`, because these are invoked synchronously and the CLI stops reading
after sixty seconds by default.** Both of these run to a thirteen-minute budget, and an import's
first invocation spends the first minute of it waiting on its own, so the default gives up while
the function is still working. What it gives up on is the answer, not the work: the function runs
to its own end whatever the client does. That matters most on the first export, whose answer
carries the `exportId` every later invocation needs — if it is lost, invoking `{"mode":"export"}`
again refuses and names the export now holding the workspace, and that name is the id.

### Writing a workspace out

```sh
aws lambda invoke --function-name <the function Amplify deployed for export-workspace> \
  --cli-read-timeout 0 \
  --cli-binary-format raw-in-base64-out --payload '{"mode":"export"}' /dev/stdout
```

That takes the hold and mints an `exportId`, which is in the reply. **Every invocation after the
first carries that id**, because a payload without one means *begin a new export* and would be
refused by the hold the first one is still holding:

```sh
aws lambda invoke --function-name <the function Amplify deployed for export-workspace> \
  --cli-read-timeout 0 \
  --cli-binary-format raw-in-base64-out \
  --payload '{"mode":"export","exportId":"<exportId>"}' /dev/stdout
```

until the reply reads `"complete": true` with `"phase": "exported"`. The manifest is written last of
all, and its presence is what says the archive is whole. Then take it home and check it:

```sh
aws s3 sync s3://<bucket>/exports/<exportId>/ ./backup/
pnpm export:verify ./backup
```

**`export:verify` needs no AWS credentials and makes no network call.** It is `verifyArchive` in
[amplify/shared/export-format.ts](amplify/shared/export-format.ts) run over files on a disk — the
same function the import runs before it writes a single row, which is the whole point of it: a copy
that passes here is a copy an import will accept. It reads every file the manifest lists and checks
its size and its SHA-256, then checks what the files mean: each page's revisions form one chain from
its current revision, its keywords are the ones its current body declares, every comment resolved by
a revision names one the page carries, its comment counts are its comments, and its latest status
change agrees with its status; the name rows are exactly the ones the pages call for; the `Sequence`
rows are ones the format knows and the issue counter is not below any issue number; and the
manifest's counts are what it actually found. The `progress.json` that a sync brings along is the
export's own place-keeping, is listed in no manifest, and is read by neither side.

**What an archive is.** Format version 2 carries pages and nothing of the model before them
(#124): one file per page under `pages/` — the page, its whole revision chain with the bodies, its
whole thread with events and hidden comments, and when it started linking each keyword — then
`names.json` (the `PageName` rows), `sequence.json` (every `Sequence` row: the issue counter, gaps
and all, and `seeds`, which says the seed pages were put in place), `workspace.json`, `audit.json`
and Markdown under `markdown/` for a person to read. **A version-1 archive — objects, tasks and files
— cannot be imported** into a deployment that keeps pages: there is no way from that model to this
one. Take one with the old exporter before upgrading if you want to keep it as files.

**Writes are not stopped while an export reads, and it does not need them to be.** Each page is read
as one state: the page row, then its revisions, comments and keyword rows, then the page row again.
Every write to a page counts itself on the row (`writeCount`), so a page that was written to in
between is read again from the start; one written to during five readings running fails the export
with "writes keep landing", and it is run again later. A page created, renamed or deleted after it was
passed shows up as names that disagree with the pages, and that fails the export too. Either way the
archive it had begun is never finished as if it were sound: invoke `delete` and export again.

**Two things are refused, each before anything has been taken or written.**

- **The purpose has to be `personal`.** An archive is one person's copy of a workspace, taken home,
  and a shared workspace's content is not one member's to carry out.
- **No purge may be open.** The hold is taken *before* the open cleanup jobs are read, and a purge's
  own transaction is conditioned on that hold being absent, so whichever commits first the other sees
  it: a purge that got in first is an open job this read finds, and one that comes after is refused.
  An archive of something a purge is halfway through destroying would be the one copy that purge
  never reaches.

### Taking the archive out of the bucket

The hold stays up after `exported`, and while it is up no purge can run. Releasing it is a mode of
its own, invoked the same way until it answers `complete: true`:

```sh
aws lambda invoke --function-name <the function Amplify deployed for export-workspace> \
  --cli-read-timeout 0 \
  --cli-binary-format raw-in-base64-out \
  --payload '{"mode":"delete","exportId":"<exportId>"}' /dev/stdout
```

**`aws s3 rm` does not do this.** The bucket has versioning on — a presigned PUT can be replayed
while its window is open, so a key alone does not identify bytes — and a plain delete leaves every
byte of the archive as a noncurrent version under a delete marker. A purge afterwards would destroy
every copy of a file's content except the one sitting in that archive, and would report success.
`delete` lists versions *and* delete markers and removes each by its version id, and only a listing
that comes back empty releases the hold. It is restartable at every point, because the phase on the
hold is what says where it had got to and not the archive.

**That an archive in the bucket keeps purge out is the price of the design, not an oversight.** There
is no way to write a copy of the workspace into the bucket and still promise that a purge destroys
every copy, so the promise is the one that is kept: while `exports/` or `imports/` holds an archive,
`purgeObject` refuses with `transfer-held` and says which transfer and which phase. The operating
rule that falls out of it is short — **once the archive is on your disk and verifies, delete it from
the bucket.** An archive left there is a workspace that cannot destroy anything.

### Reading an archive back in

An import restores the ids the archive carries, so it can only run into a deployment that has nothing
of its own. Make a new one the way [SETUP.md](SETUP.md) says, sign up as its first person — which is
what makes you its owner and its only member — and put nothing in it. **Import before the seed pages
are put in place (`seedPages`)**: a seeded deployment holds pages and a `seeds` row, so it is not
empty and the import is refused. The archive carries the source's own `seeds` row when its seeding
had finished, and then seeding afterwards creates nothing — a seed page the source had deleted or
renamed stays that way. Without one, seeding afterwards creates only the seed pages whose titles are
missing. Then:

```sh
aws s3 sync ./backup/ s3://<bucket>/imports/<importId>/
aws lambda invoke --function-name <the function Amplify deployed for import-workspace> \
  --cli-read-timeout 0 \
  --cli-binary-format raw-in-base64-out --payload '{"importId":"<importId>"}' /dev/stdout
```

The `importId` is yours to choose: it is the name of the prefix you copied the archive to, made of
letters, digits and hyphens, because it is spliced into the prefix this reads from and later empties.
Invoke it until it answers `complete: true`, at which point the archive has been taken out of the
bucket and the workspace is no longer held.

Nothing needs running afterwards. The keyword tallies (`KeywordStat`) are not in the archive — they
are counts, not facts — and the import rebuilds them itself from the posting rows it wrote and the
document titles.

**Two refusals, both asked twice.** An import needs **exactly one active member** — every actor in
the archive is rewritten to it, so there has to be one to be — and **an empty deployment**: no row in
any of the seven page tables, and nothing in `Object` but the root directory while the old tables are
still there. The ids come from the archive. Both are asked before the hold is taken, so that a
refusal leaves nothing behind, and both are asked again after it, because between the first asking
and the hold somebody could have signed up or written a page. A refusal on the second asking hands
the hold back and **leaves the archive where it is**: refusing to start is not a reason to delete
somebody's backup.

Before any of that, the archive itself is verified — by the same `verifyArchive` that
`pnpm export:verify` runs — and its `formatVersion` has to be 2; version 1 is refused with the reason.
Both of those are asked before the hold is taken, so a refusal for either leaves the deployment
untouched.

**There is no abort.** An export is abandoned with `delete`; an import has no equivalent, because
releasing a hold is not what would make a half-restored deployment safe. If one cannot be finished,
the way out is to delete the deployment and make another. Nothing touches the archive until the last
step, so it can be imported again into the new one.

### While an import is running

Ordinary writes are refused for as long as an import holds the workspace, with a message naming the
import and what to invoke — page writes, and drawing an issue number, and seeding's `seeds` row,
each of which asks before it writes. That is not caution, it is the completion condition: a page
written while the import ran is in no archive, and the import would then delete the archive, release
the hold and report a workspace restored that holds something nobody exported.

**So the first thing an import does after taking the hold is wait.** A page write asks whether an
import holds the workspace before it sends its transaction, rather than inside it, and a request that
asked a moment before the hold existed is still on its way. Nothing the import checks afterwards,
however late, can see a write that has not landed. What bounds it is the writer's own life: every
function that writes pages is given `WRITE_REQUEST_TIMEOUT_SECONDS` and no more, so `IMPORT_SETTLE_MS` — twice that, for clock
skew and for a request already on the wire when its Lambda was killed — is how long "no writer can
still be running" takes to become a fact rather than a hope. Only then is the deployment asked whether
it is empty, and never the other way round. The wait runs from the moment the hold was taken, so an
invocation that ran out of budget inside it does not begin it again; the reply says the minute to come
back at.

Waited or not, **the last question is asked of the deployment rather than inferred from it**: before
the archive is deleted, the import looks for pages, names, counters or tallies the archive does not
carry — or a restored page somebody has written to since — names what it finds, and stops with its
hold and its archive intact.

### What moves, and what does not

| | |
| --- | --- |
| **Carried** | Every page, deleted ones included, with its whole revision history and bodies; every comment and event, hidden ones included; when each page started linking each keyword; the name rows; the issue counter and whether seeding finished; the audit record; what the workspace calls itself — label, purpose, project scope |
| **Rebuilt** | Every index key; a page's snippet, size, cached keywords and comment counts; the posting list (`PageKeyword`), from each page's current revision; the keyword tallies (`KeywordStat`) — all by the import itself |
| **Not carried** | The model before the wiki (`Object` and its facets, their revisions and bytes); members and the record of who belonged; API keys; the bootstrap; the workspace's `ref`, `treeVersion` and admin count; open cleanup jobs and every other piece of operating state |

**The archive is a logical form rather than the rows as DynamoDB holds them**, which is the whole of
the second line. No index key is written into it: `wsUpdatedSk`, `typeStatusPk`, `keywordPk` and the
rest are built again from the same key builders the writers use, so a storage migration is absorbed
by the exporter rather than by every archive ever made. Comment counts are counted from the comments
the import writes rather than copied — the archive carries the source's numbers only so the verifier
can check them against its comments.

**And the third line is what keeps a restored deployment honest.** It has its own user pool and its
one member, so there is nobody for the archive's members to be. Its `ref`, its `treeVersion` and its
admin count are its own and are not touched: this is not the deployment the archive came from and
must not claim to be.

**API keys do not come across either.** Issue them again after the import.

**Known properties of a restored workspace.** None of these is a bug to be fixed later; each is what
the archive can honestly say.

- **Every actor becomes the owner.** Whoever created or last edited a page, wrote a revision or a
  comment, or hid or showed one again, and whoever an audit event names, become this deployment's one
  member. The original ids stay in the manifest, with whatever the export could say about each — role,
  status, display name, email — and that is where they stay: there is nowhere in a new user pool for
  them to resolve to.
- **A page whose keyword rows had not caught up is caught up.** The posting list is rebuilt from each
  page's current revision, and a keyword the source had not indexed yet is given the current revision's
  time, which is what the catch-up itself would have given it.
- **A tally is ordered by the links that are still there.** The live tally remembers when a keyword
  was last linked even after that link was removed; a rebuilt one has only the links there are, so it
  takes the latest of those.

**What makes a restart safe is not the place either side keeps.** The export's `progress.json` is
saved against its own ETag, so two invocations of one export cannot both carry on writing, but what
says an archive is whole is the manifest, written last. The import keeps its place under a name of its
own, `import-progress.json`, for the plainest of reasons: a sync brings the export's `progress.json`
along, and under the same name the import would read the export's place as its own. Losing it costs a
walk from the start rather than the import — every step is judged by reading what is actually in the
deployment, strongly, and going on only when it is identical to what this import would have written.
Anything else stops the run rather than writing over it.

## Where the design lives

The [Wiki](https://github.com/heavymoons/alayashiki/wiki) is authoritative, and
[Requirements](https://github.com/heavymoons/alayashiki/wiki/Requirements) wins where pages
disagree. Implementation work is tracked in
[#1](https://github.com/heavymoons/alayashiki/issues/1), whose checklist is the working definition
of done for the first slice.

Documentation in this repository is written in English and paired with a `.ja.md` counterpart. A
change to one is incomplete until the other says the same thing.

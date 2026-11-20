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
side of the web UI may do is in the [layout below](#layout-and-where-access-is-decided): read who is asking, with their own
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

**At most four workers.** vitest's default is `availableParallelism - 1`, and
what that number does to these tests was measured: the slowest test carrying
no timeout of its own took **713 ms with 4 workers, 2065 ms with 9** (the
default on a ten-core machine) **and 5081 ms with 16** — past the old
five-second budget, which is exactly how the suite used to fail. It rises with
every worker added, because every worker is waiting on the same database. So
the config caps it at `min(4, availableParallelism - 1)` (#194). In full runs
on a ten-core machine, nine ran out of a test's minute in three runs of four
and of a hook's two minutes in two; four, in six runs, ran out of no hook's and
of one test's. GitHub's `ubuntu-latest` runners have 4 vCPUs, so CI runs 3
workers, as before.
**Raising it is the dangerous direction**: more workers do not make one
database answer faster, they make each request wait longer for it.

**Creating tables stops everyone, and the cap does not change that.** While
DynamoDB Local creates a table it answers requests to every other table slowly:
measured on an otherwise idle instance, a `GetItem` went from under a
millisecond to 105 ms at the median and 754 ms at worst for the 3.8 s one
file's `createTables` takes, while `DeleteTable` cost nothing and the number of
tables already there made no difference. A full run creates around a hundred
sets, so some file is creating tables for most of it. A test of a deadline
therefore holds its slow step up for far longer than it allows the answer —
fifteen seconds against ten — so that what it proves is that the deadline
decided, with room for the rest of the call to wait. Other tests with a
wall-clock bound of their own can still run out of it in a full run; #194
lists the ones seen. Every run creates its tables afresh, and the number of
tables already there does not change what creating one costs, so a local run
is as cold as CI's. Running the suite again is how to tell a stall from a
fault: a test that fails alone is a fault.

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

## Layout, and where access is decided

```text
amplify/
  auth/          Cognito, and the two triggers that claim and complete the bootstrap
  data/          the schema: fourteen models, their indexes, no generated operations
  shared/        index key builders and deployment constants, shared by every Lambda
src/app/         the web UI, a Next.js app that Amplify Hosting renders on the server
src/middleware.ts  sends a request with no session to the sign-in page
```

**The web server reads who is asking; the data API decides what they may do.** On the server the
web UI does two things, both with the caller's own Cognito token from their cookies: the middleware
checks that there is a session, and the root layout asks the data API who the caller is
(`getViewer`: their member row, role and language). It has no credentials of its own, fetches no
other data and makes no access decision. The browser holds the Cognito tokens in cookies the page
can read (not `httpOnly`), and never AWS credentials.

**What an operation may do is decided in one place: the data API's resolvers.** Every data
operation, from the web UI or from an agent, reaches the same AppSync API, and its resolver reads
the caller's `Member` row and checks that they are active and allowed to do this. The two callers
arrive differently:

- **The web UI** calls AppSync directly from the browser with the person's Cognito token.
- **The MCP endpoint** (`amplify/functions/mcp`, a Lambda Function URL) checks the caller at its
  door first, against DynamoDB: the API key's hash must name a key that is neither revoked nor
  expired, and its member must be active. A request that fails is refused there and reaches nothing
  else. Messages of the protocol itself, such as `ping` and `tools/list`, are answered at that
  door without AppSync. A tool call goes on to AppSync signed with the function's own IAM role,
  naming the key's member as `actorId`.

Whose request it is, the resolvers take from the identity AppSync hands them
(`attributedActor` in `amplify/shared/decisions.ts`). For a Cognito caller it is the token's subject,
and any `actorId` argument is ignored. For an IAM-authorized caller, which has no subject, the
`actorId` argument is taken as given; the resolver does not check which role signed. Which IAM
principals can reach the API at all is decided by IAM: the schema grants the MCP function queries and
mutations, and the two Cognito triggers mutations, which `amplify/backend.ts` narrows with an
explicit deny to the fields each one calls (`amplify/auth/trigger-operations.ts`); any principal in
the same AWS account allowed `appsync:GraphQL` on this API could sign such a call too.
From there the resolver decides as it does for a person.

## The MCP surface

An agent reaches alayashiki through [amplify/functions/mcp/](amplify/functions/mcp/), and since
#127 it is offered the page tools and nothing else: `read_page`, `write_page`, `comment_on_page`,
`set_page_status`, `set_comment_status`, `delete_page`, `page_history`, `list_pages`,
`pages_linking`, `list_keywords` and `get_updates`, and since #163 the two file tools, `upload_file`
and `file_url`, and since #181 `survey_wiki`, a read-only survey of what a reorganisation would be
proposed from — bounded, each indicator with its scope, basis and completeness, no score. Each is one GraphQL field in
[page-resolvers.ts](amplify/functions/objects/page-resolvers.ts), sent as a hand-written document
from [tools.ts](amplify/functions/mcp/tools.ts) and registered in `MCP_DOCUMENTS` under that field's
name. `seedPages` is a field and not a tool: `initialize` calls it.

- **The object resolvers are gone** ([#159](https://github.com/heavymoons/alayashiki/issues/159)).
  The `objects` function answers the page fields and nothing else, and nothing in the API or the
  web UI reads the tables of the model from before the wiki any more.
- **`lately` rides on five fields**, `PAGE_FIELDS_CARRYING_LATELY` in
  [decisions.ts](amplify/shared/decisions.ts): the four page writes an agent makes while working,
  and `pagesLinking`. `tools.test.ts` walks `MCP_DOCUMENTS` and holds that list and the documents
  that select the block together.
- **`initialize`** calls `seedPages` first and goes on whatever it answers (`mcp.seed_failed` in
  the log), then reads the identity, the open issues, the shared skills, the two survey steps the
  offer to reorganise rests on (#187), and whether `Home` is there, side by side.
  The instructions are the short form of everything (#216): the identity, each line in
  [guidance.ts](amplify/shared/guidance.ts) in its short form — what the server does and what that
  asks, and nothing about how to use a workspace, which is Home's (#221) — how many issues are
  open, the shared skills when there are any, the offer when there is one, and last as much of Home as fits, saying what of it is not shown (#218), inside
  `MAX_INITIALIZE_UNITS` UTF-16 units — under the 4,096 Claude Code keeps. The lines in full and
  the whole identity are `about_workspace`; Home is `read_page`. A read that fails costs one line,
  which says so.
- **Member-written strings printed as one line** — labels and skill titles in the instructions, titles and
  snippets in the hook — go through `oneLine` in [content.ts](amplify/shared/content.ts), and the
  hook carries a copy of it because it is installed on its own (#113). Titles themselves are one
  line: `titleProblem` refuses control characters, for the live writers and for an import alike.

`amplify/functions/mcp/pages.integration.test.ts` drives every tool from a JSON-RPC request to
DynamoDB Local and back, through a stand-in for AppSync that keeps only what each document selected.

## Page files

A page can carry files (#163): a screenshot, a log, a PDF, up to 25 MiB each. The row is
`PageFile` (keyed by `workspaceId` and `fileId`, listed per page by `byPage`), and the bytes are in
the bucket under `files/{fileId}` — the id and nothing else, so the objects function's grant is
that one prefix. [shared/files.ts](amplify/shared/files.ts) holds the rules for a name, a type and a
size; [functions/shared/files.ts](amplify/functions/shared/files.ts) holds the row and the URLs.

- **Uploading is two calls and a `PUT`.** `requestFileUpload` (the `upload_file` tool) checks the
  member, the page (`gone:` if deleted), the import hold (`importing:`) and the name, type and size
  (`invalid:`), writes a `pending` row, and answers with a presigned `PUT` good for 15 minutes and
  the headers to send with it. `Content-Type`, `Content-Length` and `If-None-Match: *` are in the
  signature, so other bytes, another size or a second upload over the first are refused by S3
  itself. `fileUrl` (`file_url`) then looks at the object: missing is `notFound:`, another size is
  `invalid:` and leaves the row pending, the declared size moves it to `ready` and answers with a
  presigned `GET` good for five minutes, served as an attachment under the stored name.
- **A URL is never stored and never logged.** Not in a row, not in a log line — the logs carry the
  file id and sizes. Every URL is made after the member check, for the request that asked.
- **A missing key answers 403, not 404.** The objects function holds `s3:PutObject` and
  `s3:GetObject` on `files/*` and nothing on the bucket, so `HeadObject` cannot tell "not there" from
  "not allowed"; both read as "not uploaded yet", and the status is logged (`file.not_uploaded`).
- **A body links a file as `[label](alayashiki-file:<fileId>)`.** The screen draws it as a button
  that asks for a URL when pressed; nothing is indexed for it. `/page` lists a page's files, and
  uploads from the browser straight to the bucket (`connect-src` already allows
  `https://*.amazonaws.com`).
- **Nothing deletes a file yet**, and no lifecycle rule reaches `files/`, so the bytes stay until
  somebody removes them by hand. Deleting a page keeps its files' rows and bytes; `fileUrl` refuses
  them as `gone:`.
- **An archive carries files** (#165), each with its bytes, so a `[label](alayashiki-file:…)` in an
  imported page names the same file there. A `pending` file whose bytes were never uploaded is not
  carried — there is nothing to carry — and is named in `files-not-carried.json`. A `ready` file
  whose bytes have gone stops the export unless it is told to finish without it; see
  [Taking a workspace out, and bringing it back](#taking-a-workspace-out-and-bringing-it-back).

`amplify/functions/objects/files.integration.test.ts` drives the round trip against DynamoDB Local
and the fake bucket; `amplify/functions/shared/files.test.ts` reads the signed URLs offline.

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

**Removing a model deletes its table, rows and all**, on a branch as in a sandbox: a model's table is
a `Custom::AmplifyDynamoDBTable` whose removal policy is `DESTROY` when it has no deletion protection.
That is how the thirteen tables of the model from before the wiki went
([#159](https://github.com/heavymoons/alayashiki/issues/159)) — after their data had been moved,
and in a change of its own, so that the template diff of that change could be read as exactly
those thirteen tables and nothing else.

**The tables carry no deletion protection, and the bucket outlives the app.** The two are set
differently on purpose. `defineStorage` is given `keepOnDelete`, so deleting the app leaves the file
bytes and any archive under `exports/` behind — the archive being the one thing that reads back into
a new deployment. Protection on the tables would turn the replacement above into a failed deploy
rather than lost rows, which is worth something; it would also make the teardown this repository
documents — delete the app in the console — stop half way with a stack nobody can remove, and there
is no reliable way here to apply it to a branch and not to a sandbox, where `pnpm sandbox:delete`
needs the tables to go. So it is left off.

**Every table has point-in-time recovery** ([#85](https://github.com/heavymoons/alayashiki/issues/85)):
`backend.ts` turns it on for every table the schema declares, so a model added later is covered
too, and the table manager applies it in place — no key or index changes, nothing is replaced. It
is what a wrong write or a wrong delete is undone with. It is billed on the size of the tables,
which for one person is cents a month. It does not replace the export: it lives in the same
account, and goes with the tables when the app or the sandbox is deleted.

**How far back depends on when it was turned on.** A table can be restored to a second within its
own window: from when recovery was enabled on it — or 35 days ago, once it has been on that long —
to a few minutes ago. Right after the deploy that turns it on there is nothing earlier to go back
to. Read each table's window before planning anything:

```sh
aws dynamodb describe-continuous-backups --table-name <the table Amplify deployed for the model> \
  --query 'ContinuousBackupsDescription.PointInTimeRecoveryDescription.[PointInTimeRecoveryStatus,EarliestRestorableDateTime,LatestRestorableDateTime]'
```

**It covers the tables, and only the tables.** The bytes of page files are in the bucket under
`files/`, which PITR does not reach; the bucket's versioning is what keeps earlier versions of
those, and nothing deletes them today.

**A restore makes a new table beside the old one**; it does not roll the live table back.

```sh
aws dynamodb restore-table-to-point-in-time \
  --source-table-name <the table Amplify deployed for the model> \
  --target-table-name <a new name> --restore-date-time <when>
```

**Recovering from it is a plan across tables, not rows copied back one by one.** The tables answer
to each other: a `Page` row names its current revision in `PageRevision` and counts its comments in
`Comment`; `PageName` points a title at a page; `PageKeyword` and `KeywordStat` index what the
current revisions link; `Sequence` holds the issue counter above every number given out; a
`PageFile` row needs its bytes under `files/`. A row written back on its own can leave a page
naming a revision that is not there, a title pointing at the wrong page, or a counter that hands out
a number twice. So:

1. Decide the moment to recover to, and check it is inside the window of **every** table involved.
2. Restore each of those tables to that same moment, as new tables.
3. Compare them with the live ones and work out what changed — which pages, which names, which
   counter values, which files (and whether their bytes are still in the bucket).
4. Put it right through the app where you can — `write_page` with the content from the restored
   revision, re-creating a deleted page under its name — so the server keeps the tables consistent.
   Write rows directly only where there is no such path, and then every related row together.
5. Delete the restored tables when you are done, since they are billed like any other.

The app keeps reading the tables Amplify deployed; nothing points at a restored one.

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

**What a member who is not an admin may do with `Member` rows is two things, and both are
deliberate** ([#157](https://github.com/heavymoons/alayashiki/issues/157)). `setMyDisplayName`
(the preferences function, beside `setMyLocale`) writes the caller's own `displayName`, keyed by
their Cognito subject and conditioned on an active membership; trimmed, one line, at most 64
characters and 128 bytes, and empty removes it. `listMemberNames` (the viewer function, beside
`getViewer`) answers any active member with every member's `memberId` and `displayName` — banned
members included, because what they wrote is still in the history — and a `ProjectionExpression`
keeps the address, the role and the status unread. It reads the whole partition in one answer
rather than handing out a cursor: a sealed cursor needs the workspace's ref, which is a write to
`Workspace` that the viewer has no other reason to be granted. Neither needed a new IAM permission
— the viewer already held `grantReadData` on `Member`, which includes `Query`, and preferences
already held `UpdateItem`. Everything else about other members stays with `listMembers`, which is
an admin's. The names are for the web screens: MCP still gives agents the id.

## Taking a workspace out, and bringing it back

A personal workspace can be written out into its own bucket, carried away as ordinary files, and read
back into a deployment that has nothing in it. `export-workspace` and `import-workspace` are the two
halves, and neither carries a schedule: each one puts a **transfer hold** on the `Workspace` row for
as long as its archive is in the bucket, and a hold is a decision somebody makes at a moment they can
name.

Both are invoked by hand, and both are invoked **until they answer `complete: true`**. A run works to
a budget under Lambda's fifteen minutes, stops at the next unit — a page, or part of a long one —
when it is spent, and answers
`complete: false` with the step it stopped in; invoking it again carries on from there. A suspended
run is not an error and leaves nothing to clean up.

**Which function to invoke.** Amplify gives each function a physical name of its own, so the names in
this repository are what to look *for* rather than what to type, which is what `<the function Amplify
deployed for …>` stands for below:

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

It exits `0` for an archive that is sound and complete, `1` for one with anything wrong (every
problem is listed), `2` when it is not given a directory, and **`3` for one that is sound and
incomplete**: its export was told to finish without some `ready` files (below), and it prints
`INCOMPLETE` and each of them. `pnpm export:verify ./backup --accept-missing` accepts such an archive
and exits `0`. Files that were never uploaded are listed as information and never change the code.

**`export:verify` needs no AWS credentials and makes no network call.** It is `verifyArchive` in
[amplify/shared/export-format.ts](amplify/shared/export-format.ts) run over files on a disk — the
same function the import runs before it writes a single row, which is the whole point of it: a copy
that passes here is a copy an import will accept. It reads every file the manifest lists and checks
its size and its SHA-256, then checks what the files mean: each page's revisions form one chain from
its current revision, its keywords are the ones its current body declares, every comment resolved by
a revision names one the page carries, its comment counts are its comments, and its latest status
change agrees with its status; the name rows are exactly the ones the pages call for; the `Sequence`
rows are ones the format knows and the issue counter is not below any issue number; every row of
`files.json` is a file a writer could have made, on a page the archive carries, appearing once, with
its bytes listed at the size it declares — and nothing under `files/` that no row names; every row
of `files-not-carried.json` names a file that is not also carried, has no bytes listed, and is on a
page the archive carries, with a reason that goes with its status; and the manifest's counts are
what it actually found. The bytes of every file are hashed like everything
else, so this is the check that says a copy's files are whole. The `progress.json` that a sync brings along is the
export's own place-keeping, is listed in no manifest, and is read by neither side.

**What an archive is.** Format version 3 carries pages and the files on them, and nothing of the
model before them (#124, #165): one file per page under `pages/` — the page, its whole revision
chain with the bodies, its whole thread with events and hidden comments, and when it started linking
each keyword — then `files.json` (the `PageFile` rows, in `fileId` order) with each file's bytes
under `files/{fileId}`, `files-not-carried.json` (the rows the export found no usable bytes for, and
why), `names.json` (the `PageName` rows), `sequence.json` (every `Sequence` row:
the issue counter, gaps and all, and `seeds`, which says the seed pages were put in place),
`workspace.json`, `audit.json` and Markdown under `markdown/` for a person to read. **Version 2 —
pages without files — is still read**, as an archive with no files, so an archive taken before #165
imports as it did. **The export writes version 3, or version 4 for a workspace whose seeding is
unfinished** (#174): version 4 is version 3 with `workspace.json`'s `seedLocale`, the language that
seeding is being written in. A reader from before #174 would ignore that field and could finish
the seeding in the other language, so it is given a version that reader refuses; every other
archive stays version 3 and imports there as before. The verifier holds the two together: version 4
has `seedLocale` and no `seeds` row, and no earlier version has `seedLocale`. **A version-1 archive — objects, tasks and
files — cannot be imported** into a deployment that keeps pages: there is no way from that model to
this one. Take one with the old exporter before upgrading if you want to keep it as files.

**Which files are carried.** Every `PageFile` row is looked at, after the pages, one at a time. A
`ready` file is carried with its bytes, read from `files/{fileId}`, hashed and written into the
archive. A `pending` file whose bytes are there at the declared size — an upload nobody asked
`fileUrl` about — is carried too, and in the archive it is `ready`; the source row is left as it was.
Every carried file is `ready` after an import, and its `readyAt` is the source's — absent for one
that was still `pending` there. A file on a page created after the export read the pages fails the
export, as names that disagree with the pages do: export again.

Every other row is not carried, and is named in `files-not-carried.json` as
`{ fileId, pageId, name, sizeBytes, status, reason, foundBytes? }`:

- **A `pending` file with no bytes** — an upload requested and never sent — has reason
  `never-uploaded`, and one whose bytes are of another size `size-mismatch`. It was never a usable
  file, so it is information and stops nothing.
- **A `ready` file whose bytes are gone** (`missing`) **or of another size** (`size-mismatch`, with
  `foundBytes`) was a usable file, and an archive without it would look like a complete backup and not
  be one. **By default the export does not finish.** Once every row has been looked at it fails with
  `export failed: N file(s) marked ready have no usable bytes in the bucket`, naming each one — its
  id, name, size, page and page title, and why — and logs one `export.file_missing` line per file.
  The hold and the export's place are kept and there is no manifest, so invoking it again says the
  same. From there, either put the bytes back, `delete` the export and export again; or finish this
  one with the gap recorded:

  ```sh
  aws lambda invoke --function-name <the function Amplify deployed for export-workspace> \
    --cli-read-timeout 0 \
    --cli-binary-format raw-in-base64-out \
    --payload '{"mode":"export","exportId":"<exportId>","acceptMissingFiles":true}' /dev/stdout
  ```

  `acceptMissingFiles` can also be given when the export is started, and once given it is kept for
  the rest of that export.

The manifest counts them: `counts.filesNotCarried` is every row of `files-not-carried.json`, and
`counts.filesMissing` the `ready` ones among them — zero unless `acceptMissingFiles` was given. The
finished export's reply lists them as `filesNotCarried`, and `export:verify` calls an archive with a
`filesMissing` above zero **incomplete** (exit `3`).

**Writes are not stopped while an export reads, and it does not need them to be.** Each page is read
as one state: the page row, then its revisions, comments and keyword rows, then the page row again.
Every write to a page counts itself on the row (`writeCount`), so a page that was written to in
between is read again from the start; one written to during five readings running fails the export
with "writes keep landing", and it is run again later. A page created, renamed or deleted after it was
passed shows up as names that disagree with the pages, and that fails the export too. Either way the
archive it had begun is never finished as if it were sound: invoke `delete` and export again.

**One thing is refused before anything has been taken or written: the purpose has to be
`personal`.** An archive is one person's copy of a workspace, taken home, and a shared workspace's
content is not one member's to carry out. (An export also used to be refused while a purge of the
model from before the wiki was open; that purge is gone, #159.)

### Taking the archive out of the bucket

The hold stays up after `exported`. Releasing it is a mode of its own, invoked the same way until it
answers `complete: true`:

```sh
aws lambda invoke --function-name <the function Amplify deployed for export-workspace> \
  --cli-read-timeout 0 \
  --cli-binary-format raw-in-base64-out \
  --payload '{"mode":"delete","exportId":"<exportId>"}' /dev/stdout
```

**`aws s3 rm` does not do this.** The bucket has versioning on — a presigned PUT can be replayed
while its window is open, so a key alone does not identify bytes — and a plain delete leaves every
byte of the archive as a noncurrent version under a delete marker, where nothing would ever look
for it — and a purge of pages, when there is one (#86), would destroy every copy but that one.
`delete` lists versions *and* delete markers and removes each by its version id, and only a listing
that comes back empty releases the hold. It is restartable at every point, because the phase on the
hold is what says where it had got to and not the archive.

**Once the archive is on your disk and verifies, delete it from the bucket.** An archive left there is
a copy of the workspace nobody is looking after, and it keeps the workspace held.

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
any of the seven page tables or in `PageFile`. The ids come from the archive. Both are asked before the hold is taken, so that a
refusal leaves nothing behind, and both are asked again after it, because between the first asking
and the hold somebody could have signed up or written a page. A refusal on the second asking hands
the hold back and **leaves the archive where it is**: refusing to start is not a reason to delete
somebody's backup.

Before any of that, the archive itself is verified — by the same `verifyArchive` that
`pnpm export:verify` runs — and its `formatVersion` has to be 2 or 3; version 1 is refused with the
reason, and anything else as unknown. Both of those are asked before the hold is taken, so a refusal
for either leaves the deployment untouched.

**One difference from `export:verify`: a file's bytes are not hashed there.** Hashing every file's
bytes — up to 25 MiB each — could take one invocation past fifteen minutes, so before the hold each
file's bytes are only held to being present at the size the manifest says. That is found by listing
`imports/<importId>/files/` (`ListObjectsV2`, a page of sizes at a time) rather than asking about each
file, and **the check is resumable**: its place — the continuation token, and what it has found — is
kept in `imports/<importId>/import-preflight.json` after every page, together with the manifest's
SHA-256, and an invocation that runs out of time answers
`{"complete": false, "phase": "checking", "step": "checking", "filesChecked": …, "filesToCheck": …}`
with **nothing held and nothing written** to the deployment. Invoke again and it carries on from the
token. The hold is taken only once the check is over. A file that is not there, or not at its size,
is refused by name — `files/<fileId> ("<name>" on page <pageId>): listed in the manifest but not in
the archive` — still before the hold; put the archive right and invoke again, and the check begins
again from the top. So does replacing the archive part-way: a manifest with another SHA-256 is
another archive. The place file is beside the archive and the cleanup takes it out with the rest.
Each file's bytes are then read and checked against the
manifest's SHA-256 in the `files` step, after the `Sequence` rows and before the audit record, just
before they are written; bytes that do not match stop the import there with "not the ones the archive
was made with", with nothing of that file written and the hold kept — put the archive back as it was
exported and invoke again. So the full check is still made twice: by `pnpm export:verify` before you
upload, and by the import at the moment of writing. A file's bytes go to `files/{fileId}` with their
SHA-256 and `If-None-Match: *`, and only then its row, as `ready` and written by the owner; bytes
already at that key are taken as this import's only when their size and hash are the archive's, and
anything else there stops the import rather than being overwritten.

**An archive that records files it does not carry is imported as it is.** Nothing is written for
any of them — there are no bytes to write — and every reply after the hold lists them as
`filesNotCarried`, with one `import.file_not_carried` log line each when the import starts and when
it finishes restoring; a `ready` one among them is a file the person accepted losing when they
exported.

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
the archive is deleted, the import looks for pages, names, counters, tallies or file rows the archive
does not carry — or a restored page somebody has written to since — names what it finds, and stops
with its hold and its archive intact.

### What moves, and what does not

| | |
| --- | --- |
| **Carried** | Every page, deleted ones included, with its whole revision history and bodies; every comment and event, hidden ones included; when each page started linking each keyword; every file on a page whose bytes are in the bucket, with those bytes, deleted pages' included; the name rows; the issue counter, whether seeding finished, and the language it is in (`seedLocale`, #174); the audit record; what the workspace calls itself — label, purpose, project scope |
| **Rebuilt** | Every index key; a page's snippet, size, cached keywords and comment counts; the posting list (`PageKeyword`), from each page's current revision; the keyword tallies (`KeywordStat`) — all by the import itself |
| **Not carried** | A file whose bytes were never uploaded, and a `ready` one whose bytes were gone when the export was told to finish without it (both named in `files-not-carried.json`); the model before the wiki, whose tables are gone (#159); members and the record of who belonged; API keys; the bootstrap; the workspace's `ref`, `treeVersion` and admin count; every other piece of operating state |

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
  comment, hid or showed one again, or added a file, and whoever an audit event names, become this deployment's one
  member. The original ids stay in the manifest, with whatever the export could say about each — role,
  status, display name, email — and that is where they stay: there is nowhere in a new user pool for
  them to resolve to.
- **A page whose keyword rows had not caught up is caught up.** The posting list is rebuilt from each
  page's current revision, and a keyword the source had not indexed yet is given the current revision's
  time, which is what the catch-up itself would have given it.
- **Every file is ready.** A file that was still `pending` where it came from, with its bytes there,
  arrives `ready`, without a `readyAt`.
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

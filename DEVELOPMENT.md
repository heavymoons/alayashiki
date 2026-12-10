# Development

**English** · [日本語](DEVELOPMENT.ja.md)

This guide is for working on alayashiki itself. To *run* alayashiki rather than change it, see
[SETUP.md](SETUP.md).

> These steps have not yet been run end to end against a live AWS account. Please report anything
> that breaks.

## What you need

- Node 22 or newer, and pnpm.
- AWS credentials the CLI can use: `aws sts get-caller-identity` should succeed. The sandbox deploys
  into whichever account and region those credentials resolve to.
- `jq`, for the commands below.

## How dependencies are resolved

- **esbuild is a direct devDependency.** Amplify bundles each function by running
  `pnpm exec -- esbuild`, and pnpm's isolated `node_modules` does not link the binaries of
  transitive dependencies. Without it, the deploy fails at `FailedToBundleAsset` with
  `Command "esbuild" not found`.
- **`pnpm.onlyBuiltDependencies` allows esbuild's build script**, which installs its platform
  binary. pnpm blocks package build scripts by default, so this entry is required. It remains an
  allowlist, so no other package runs a postinstall script by accident.
- **`pnpm.overrides` pins esbuild to `^0.28.1`**, newer than the versions transitive dependencies
  ask for. Older versions are affected by GHSA-gv7w-rqvm-qjhr and GHSA-g7r4-m6w7-qqqr.
- Security overrides also keep vulnerable versions of immutable, lodash, and mysql2 on patched
  releases within the same major version. Vite is a direct dev dependency to select a patched peer.
- **`.npmrc` sets `auto-install-peers=true`**, so peer dependency ranges are resolved instead of
  producing warnings.

AWS SDK versions matter more here than in a typical app: Amplify's bundler inlines `@aws-sdk/*`
into the Lambda artifact instead of using the runtime's copy, so the declared version is the one
that ships. Functions pin `runtime: 22`.

## The loop

```sh
pnpm install
pnpm test     # unit tests
pnpm lint     # eslint and tsc --noEmit
pnpm build    # next build: the web UI as Amplify Hosting serves it, rendered on the server
```

`pnpm test` and `pnpm lint` need nothing from AWS. They cover the pure logic (index key shapes,
normalization, the inline-storage boundary) and the types of the backend definition.

`pnpm build` runs `next build`, which produces a server build in `.next`, not a set of static
files; [amplify.yml](amplify.yml) hands it to Amplify Hosting to run. Both `pnpm build` and
`pnpm lint` read `amplify_outputs.json`. A sandbox writes this file; without one, copy
[.github/ci/outputs.json](.github/ci/outputs.json) into place, as [CI](#ci) does. The
[layout section below](#layout-and-where-access-is-decided) describes what the server side of the
web UI may do: identify the caller, using the caller's own token, and nothing more.

## Tests that need a database

Most tests need nothing. Tests named `*.integration.test.ts` run the real handler modules against
DynamoDB Local, because they check what a condition actually does — whether a compare-and-swap
really rejects a stale write, whether a document title stays unique — and that is exactly what a
mock can get wrong.

```sh
pnpm ddb:start          # docker, in-memory, shared database
pnpm test:integration
pnpm ddb:stop
```

**`-sharedDb` is required.** By default DynamoDB Local keeps a separate database per access key and
region. Without the flag, tables created by a test are invisible to the handler that reads them,
and every call fails with "Cannot do operations on a non-existent table".

The tables are declared in [amplify/testing/tables.ts](amplify/testing/tables.ts), which repeats the
key schemas and indexes from the data schema. This duplication is a real risk: if an index changes
in one place and not the other, these tests pass against a shape that production does not have.

`pnpm test` skips them, so a machine without Docker can still run everything else.

**How long a test may take.** `pnpm test:integration` runs under
[vitest.integration.config.ts](vitest.integration.config.ts), which allows sixty seconds per test
and a hundred and twenty per hook, instead of vitest's defaults of five and ten. These tests talk to
a database over a socket, and every test file running at the time shares that single instance. Five
seconds is a budget for a pure function: with it, the suite passed on an idle machine and failed on
a busy one, though the code was fine both times. Hooks get even longer because each file's
`beforeAll` creates every table, one at a time, before its first test. **A test that needs more
than sixty seconds sets its own timeout** — the `120_000` and larger values next to some of them —
and every other test sets none. The one exception goes the other way: the three `30_000` values in
[lately.integration.test.ts](amplify/functions/objects/lately.integration.test.ts) are shorter than
the default, not longer. They are the thirty seconds the objects Lambda has for an entire
invocation, which is what those tests are about, so they were kept as that number rather than
folded into the default.

**One worker.** Integration test files run serially because they share one DynamoDB Local
instance, and creating tables delays requests from other files (#194). Tests that exercise
concurrent operations still do so within their own file.

## CI

[.github/workflows/check.yml](.github/workflows/check.yml) runs on pull requests as five jobs. For documentation-only changes, the four heavier jobs skip their work:

- `unit` — `pnpm test`
- `lint` — `pnpm lint`
- `build` — `pnpm build`
- `audit` — `pnpm audit:critical`, then the full count, printed regardless of the result. The script
  is named `audit:critical` rather than `audit` because `pnpm audit` is a built-in command and
  would shadow a script of that name
- `integration` — `pnpm ddb:start`, a wait until DynamoDB Local responds, then
  `pnpm test:integration`, and `pnpm ddb:stop` regardless of the outcome

**These job names are the required checks.** Branch protection refers to them by name, so renaming
a job silently removes it from the checks a merge waits for. Every job takes its Node version from
[.nvmrc](.nvmrc) and installs with `--frozen-lockfile`.

Two parts of `integration` look optional but are not. **The database is started as a step rather
than a `services:` container**, because the image does not pass `-sharedDb` on its own, and GitHub
documents no way to pass arguments to a `services:` container — not something to rely on for the
one flag every test depends on. **The job also waits for the database to respond before testing**,
because when nothing is listening the suite skips rather than fails: a run that started a second
too early would report every integration test as skipped and pass without checking anything. The
wait gives up after sixty seconds.

`lint` and `build` first copy [.github/ci/outputs.json](.github/ci/outputs.json) to
`amplify_outputs.json`, because the app imports that file and a fresh checkout does not have one.
Its values are placeholders. It contains only the properties the code reads by name, so if a
change starts reading another one, `lint` fails with `Property '…' does not exist`; add that
property to the file.

## Publishing a release

Start with `v0.1.0`. For each new public release, update `package.json` to the next version
in the release PR. Use a patch release for compatible fixes and a minor release while on `0.x`
for features or incompatible changes. After CI passes, publish a matching GitHub tag and release
from the merged commit, such as `v0.1.1` for `"version": "0.1.1"`. Leave published tags where
they are.

The MCP server reports the version from `package.json`. Commits and repeated deploys do not advance
the release number. In release notes, call out any changes to MCP tools, stored data, or backups
that require action when [upgrading](SETUP.md#upgrading).

## What `pnpm audit` says, and what is done about it

`pnpm audit` reports a standing number of findings on this repository, and that number is not a
count of attack paths. Nearly every finding is in the dependency graph of `@aws-amplify/backend-cli` —
the code generators, the schema importer, the CDK toolkit — which runs on a developer's machine or
in an Amplify build, never in a deployed Lambda or in anything the browser loads.

**The gate is `critical`, and the repository keeps critical findings at zero.** A job that failed
on high and moderate findings would have been red from the day it was added and would have stayed
red, because some of them have no published fix; a check that is always red is a check nobody
reads. So the CI job fails on critical findings and prints the rest. A new critical finding means
something has changed.

### What is held, and why

Everything below is reached only through `@aws-amplify/backend-cli` or `@aws-amplify/backend`
(`ampx` and its code generation), and all of it processes input written in this repository: our
own GraphQL schema and our own configuration. None of it parses anything a member or a visitor can
supply.

| package | installed | advisory needs | why it is held |
| --- | --- | --- | --- |
| `braces` | 3.0.3 | — | **No fix exists.** 3.0.3 is the latest release and the advisory covers it. Reached through `micromatch` → `fast-glob` under the CDK toolkit. |
| `immutable` | 3.7.6 | 3.8.4 | A minor bump to a transitive dependency of `@ardatan/relay-compiler`, inside Amplify's model generator. The upgrade cannot be verified without a deploy, and the generator reads our own schema. |
| `lodash` | 4.17.23 | 4.18.0 | Same chain, through `@graphql-codegen/plugin-helpers`. 4.18 is the first minor release after years of 4.17, and the advisory is about `_.template` compiling a hostile string. |
| `mysql2` | 3.9.9 | 3.22.0 | Amplify's SQL schema importer, for projects whose data source is a MySQL or Postgres database. This project has none, so the code never runs — and the advisory is about what a MySQL server can do to its client. |
| `csv-parse` | 5.6.0 | 7.0.2 | The same importer. The fix is two major versions away. |
| `@graphql-tools/utils` | one copy at 12.0.0 | 12.0.1 | Six copies are installed across four major versions; the vulnerable one is reached through `appsync-modelgen-plugin`. |

Every row comes down to the same judgement: a version bump in the deploy toolchain is a change
**that nothing here tests** — neither CI nor any test runs `ampx` — made against an advisory that
cannot be reached. Taking it would trade a deploy nobody can verify for protection against a risk
that is not present.

`handlebars` was the exception and is pinned by an override in [package.json](package.json): the
fix was a patch within the same minor version, and it cleared both critical findings.

### When this needs looking at again

Run `pnpm audit` and compare the results with the table. A finding **not** in the table is new, and
the first question about it is which side it is on: the deployed functions and the browser bundle,
or `ampx` and the test runner. `pnpm why <package>` answers that, and the answer decides whether it
is urgent or belongs in the table.

## A sandbox

```sh
pnpm sandbox
```

`ampx sandbox` deploys a personal stack into your account, then watches for changes and redeploys
them. It writes `amplify_outputs.json`, which is deployment output and is never committed: it
belongs to your deployment, not to the repository.

The first sandbox in an account and region also bootstraps CDK there, which adds several minutes to
that first run.

Remove it with:

```sh
pnpm sandbox:delete
```

This deletes the stack and everything in it, including the workspace's data.

## Seeing the CloudFormation without deploying it

Infrastructure that is read only at deploy time — a lifecycle rule, a retention period, an alarm —
can be checked without an AWS account by synthesizing the template locally and inspecting it:

```sh
CDK_OUTDIR=/tmp/synth \
CDK_CONTEXT_JSON='{"amplify-backend-namespace":"alayashiki","amplify-backend-name":"main","amplify-backend-type":"branch"}' \
npx tsx amplify/backend.ts
```

Because `CDK_OUTDIR` is set, CDK synthesizes on exit and writes the templates to that directory.

**`amplify-backend-type` determines which template you get, and `branch` is the one that matters.**
A `sandbox` synth includes removal policies and auto-delete handlers that a real deployment does not
have, so checking what survives a stack deletion against a sandbox template means checking the
wrong template.

This only renders the template; it does not deploy anything. It shows what CloudFormation would be
asked to create, not whether the account would allow it.

## When a sandbox stack is stuck

A stack whose **first** create failed stays in `CREATE_FAILED` and cannot be updated. The next run
reports `NoStack: CloudFormationStack object does not hold a stack`, which looks like a CDK bug but
is not one. Delete the stack and deploy again:

```sh
pnpm sandbox:delete
```

The reason for the failure is in CloudFormation, not in the CLI output. The parent stack names the
nested stack that failed, and that nested stack's events contain the actual message:

```sh
aws cloudformation describe-stack-events --stack-name <nested-stack-arn> \
  --query 'StackEvents[?ResourceStatus==`CREATE_FAILED`].{Logical:LogicalResourceId,Reason:ResourceStatusReason}'
```

## Passkeys, and the domain they are bound to

The user pool has `webAuthnRelyingPartyId`, which **must be the domain the app is served from**: a
passkey registered under one domain is not offered under another. The value comes from
`ALAYASHIKI_WEBAUTHN_RP_ID` and defaults to `localhost`, which is what a sandbox used with
`pnpm dev` needs. A real deployment sets it to its own domain as a deploy-time argument, not as a
value tracked in the repository.

Worth knowing before you change it:

- Passkeys require the **Essentials tier**, which costs more than Lite.
- These settings are returned by `aws cognito-idp get-user-pool-mfa-config`, **not** by
  `describe-user-pool`, which returns null for them whether or not they are set.
- Cognito does not accept them as an **update** to an existing pool: CloudFormation fails with
  `User pool attributes cannot be changed after a user pool has been created`, and the sandbox has
  to be recreated. A fresh deployment is unaffected. **This applies to a real deployment too**,
  where recreating the pool means losing every account; that is why `SETUP` has the relying party
  decided before the first deploy rather than after.
- Changing it leaves the stack and the pool out of sync. When a new relying party was deployed to an
  existing sandbox, the deploy failed as described above, **yet the pool's live WebAuthn
  configuration changed anyway**: `get-user-pool-mfa-config` reported the new value while
  CloudFormation reported a failure. To find out which setting is in effect, read the pool, not the
  template.

## Exercising sign-up and approval

Unit tests cannot reach Cognito's mail, the claim or the approval. Start the sandbox, run the app
against it, and register in the browser:

```sh
pnpm sandbox   # writes amplify_outputs.json, which the app reads at build time
pnpm dev
```

Registering mails a code; until it is entered, signing in fails with `UserNotConfirmedException`.
The first address confirmed should sign in and come back as `admin`. A second one should sign in
too, with no membership, and be told it is waiting for approval. Approve it at `/admin/members`, as
[SETUP.md](SETUP.md#admitting-someone-else) describes. To start over, delete the sandbox and deploy
again.

## How the first administrator and approval are decided

No Cognito trigger takes part. For a signed-in person with no `Member` row, the front page calls
`claimWorkspace`: if no workspace exists yet and their address is verified, it creates the workspace
and their `Member` row as `admin`, conditionally, so only one caller can win; otherwise it answers
that they already are a member, or that they must wait. On a new deployment the administrator is
whoever confirms their address and signs in first, not whoever registered first. A reservation left
by the sign-up of earlier versions is taken over only by the person who held it, or by anyone once it
has lapsed.

`listPendingSignUps` lists Cognito users whose `UserStatus` is `CONFIRMED` and who are not members.
`approveMember` takes the username and the address the administrator saw, reads the user from
Cognito at approval time, refuses unless it is `CONFIRMED`, `email_verified` is true and the address
is unchanged, and then creates the `Member` row.

Deciding this in the API rather than in a trigger also keeps a cycle out of the stacks: a user-pool
trigger that wrote tables would make auth reference data while data already references auth, which
CloudFormation rejects with `CloudformationStackCircularDependencyError`.

## Layout, and where access is decided

```text
amplify/
  auth/          Cognito: the user pool, which mails sign-up codes
  data/          the schema: fifteen models, their indexes, no generated operations
  shared/        index key builders and deployment constants, shared by every Lambda
src/app/         the web UI, a Next.js app that Amplify Hosting renders on the server
src/middleware.ts  sends a request with no session to the sign-in page
```

**The web server identifies the caller; the data API decides what they may do.** On the server, the
web UI does two things, both with the caller's own Cognito token from their cookies: the middleware
checks that a session exists, and the root layout asks the data API who the caller is
(`getViewer`: their member row, role and language). The server has no credentials of its own,
fetches no other data and makes no access decisions. The browser keeps the Cognito tokens in
cookies the page can read (not `httpOnly`), and never holds AWS credentials.

**What an operation may do is decided in one place: the data API's resolvers.** Every data
operation, whether from the web UI or from an agent, reaches the same AppSync API, and its resolver
reads the caller's `Member` row and checks that the caller is active and allowed to perform it. The
two kinds of caller arrive differently:

- **The web UI** calls AppSync directly from the browser with the person's Cognito token.
- **The MCP endpoint** (`amplify/functions/mcp`, a Lambda Function URL) first checks the caller
  itself, against DynamoDB: the API key's hash must match a key that is neither revoked nor
  expired, and the key's member must be active. A request that fails this check is rejected there
  and goes no further. Protocol messages such as `ping` and `tools/list` are answered at the
  endpoint without calling AppSync. A tool call goes on to AppSync, signed with the function's own
  IAM role and naming the key's member as `actorId`.

Resolvers determine whose request it is from the identity AppSync passes them (`attributedActor` in
`amplify/shared/decisions.ts`). For a Cognito caller, it is the token's subject, and any `actorId`
argument is ignored. For an IAM-authorized caller, which has no subject, the `actorId` argument is
accepted as given; the resolver does not check which role signed the request. IAM decides which IAM
principals can reach the API at all: the schema grants the MCP function queries and mutations, and
`backend.ts` denies its role every field but the ones its documents send (`MCP_OPERATIONS` in
`amplify/functions/mcp/operations.ts`, held to the documents by a test), so fields it never sends,
such as `describeWorkspace`, are out of its reach (#140). Its table access is narrowed the same way:
`GetItem` on `ApiKey`, and `UpdateItem` there only on `lastUsedAt`, `rateWindow` and `rateCount`. This
narrows the role rather than making it harmless: whoever holds it can still call its fields as any
member, read `ApiKey` rows by key and read `Member`. Any principal in the same AWS account
that its administrators allow `appsync:GraphQL` on this API could also sign such a call; like direct
access to the tables, that is outside what the app can enforce.
From that point, the resolver decides exactly as it does for a person.

## The MCP surface

An agent reaches alayashiki through [amplify/functions/mcp/](amplify/functions/mcp/). Since #127 it
has been offered only the page tools: `read_page`, `write_page`, `comment_on_page`,
`set_page_status`, `set_comment_status`, `delete_page`, `page_history`, `list_pages`,
`pages_linking`, `list_keywords` and `get_updates`. #163 added the two file tools, `upload_file` and
`file_url`, and #181 added `survey_wiki`, a read-only survey of the wiki that a reorganization
proposal is based on: it is bounded, reports each indicator with its scope, basis and completeness,
and gives no score. #231 added `redact_page_history`, an administrator's redaction of past revisions
and comments, then `purge_file`, an administrator's purge of one file's bytes (see Page files
below), and `purge_page`, an administrator's purge of a deleted page (below); they are the three
tools whose resolvers are also handed the authenticated key's hash, so their transactions can check
the key is still valid. Each tool is one GraphQL field in
[page-resolvers.ts](amplify/functions/objects/page-resolvers.ts), sent as a hand-written document
from [tools.ts](amplify/functions/mcp/tools.ts) and registered in `MCP_DOCUMENTS` under that field's
name. `seedPages` is a field but not a tool: `initialize` calls it.

**Issue lists by keyword** (#336). `list_pages` with `open_issues` or `closed_issues` takes
`keyword`, normalised as `pages_linking` takes it, and `includeDescendants`, which adds the keywords
that begin with it and `/`. `listIssuesLinking` in
[page-reads.ts](amplify/functions/shared/page-reads.ts) pages the same `byTypeStatus` partition as
the unfiltered list, in its order, and keeps rows by their `keywords` attribute: no table Scan, no
body read and no new index. A page of answers can be short or empty and still carry a cursor, and
the cursor is sealed with the status, keyword and `includeDescendants` it was issued for; any other
combination, the unfiltered list included, is refused. The Pages screen carries the filter in the
address (`keyword`, `includeDescendants=1`) between the two issue lists. Its main keywords come from
the web-only `countOpenIssueKeywords` field, which reads that partition's `keywords` alone, a batch
at a time, leaving issue references (`#12`) out; the screen adds the batches up to the last one
before showing the six most linked. The keywords filtered by lately are kept in the browser's
`localStorage`, ten at most.

**When a page was last active** (#266). `Page.lastActiveAt` is set by a create, by an edit that
writes a revision (whatever else it changes with it), and by `markPageUseful` — the
`mark_page_useful` tool and the page screen's *Mark useful* button. A status change, a comment, a
hide or restore, a redaction, a purge and any read leave it alone. `markPageUseful` is one
conditional update of the page row, held only to the page being live: `lastActiveAt`, its key
`typeActiveSk` and `writeCount`; it moves neither `currentRevisionId`, `updatedAt`, the change feed
nor the status. A mark and an edit at nearly the same moment are last-writer-wins: a few
milliseconds either way in the order is accepted rather than guarded against. The `active` list of
`list_pages` (the Pages screen's default tab) reads the index `byTypeActive` — partition
`typeStatusPk`, sort `typeActiveSk`, active documents newest first — and `recent`, `ancient` and the
feed keep ordering by `updatedAt`. A delete removes `typeActiveSk` with the other listing keys.
Pages written before #266 have no key, so the reconcile sweep's third pass (`fillActiveOrder`)
reads `byTypeStatus` for rows without one and gives each `lastActiveAt = updatedAt`, conditioned on
the page still being live and keyless. It keeps its place on the `Workspace` row
(`activeOrderPlace`: the partition and the key it read to), so each hourly run goes on from the last
one however large the workspace; a walk that gave any page its key, or failed on one, is followed by
another from the top, and only a walk that finds every partition done sets `activeOrderFilledAt`
and removes the place. Until then `active` reads `byTypeStatus` (newest change first) so no page is
dropped, and a cursor always continues on the index that issued it. An archive carries
`lastActiveAt` as an optional page field without a new format version; an import uses it, or
`updatedAt`, and writes `typeActiveSk` for every live page.

**Ticking a task on the page screen** (#276). The body on `/page` is the only one whose task boxes
(`- [ ] …`, `- [x] …`) can be pressed: `Markdown` draws them pressable only when given
`onToggleTask`, which the edit preview, the history and comments do not pass. A press is an edit of
the content alone — `saveTaskToggle` in [task-toggle.ts](src/lib/task-toggle.ts) flips that one
marker (found by the offset of its `[` in the body) and sends `editArguments` with
`expectedRevisionId` set to the revision on screen, no summary — so it writes a revision and moves
`lastActiveAt` like any edit. While it is out every box is held; on success the page is read again;
on a conflict nothing is written, the page is read again and a notice says to tick it again if it is
still wanted; any other failure leaves the page as shown and says why. A kept edit draft of the page
is not touched; opening it later meets the newer revision as a conflict.

**A deleted page's purge** (#231, `purgePage` in
[page-purge.ts](amplify/functions/shared/page-purge.ts), the `purge_page` tool) refuses a live page
(`invalid:`), and marks a deleted one in one transaction: the caller checks redaction holds, no
transfer hold on `Workspace`, the page moved to `purging` with its `title` emptied and
`normalizedTitle` removed (it is `byTitle`'s sort key), `updatedAt` moved strictly forward,
`historyRedactedAt` and `filesPurgedAt` set, a document's normalised title added to the string set
`purgeKeywords`, and an audit row. From then `readPage` and `pageHistory` refuse it as `gone:`.
Then, each batch one transaction holding the page `purging` and adding to `writeCount`: revisions
not yet redacted are emptied as a redaction empties them, **with the keyword names their bodies
declared (and a document's titles) added to `purgeKeywords` in the same transaction**; comments are
emptied and hidden; and each file is purged as `purge_file` does (`purgeFileOfPurgingPage`, without
the hold check or an audit row of its own). Before any tally is decided the page's own `PageKeyword`
rows must be gone (`convergeKeywords`, after their names are recorded). The waiting names are
settled in resumable rounds whose state is on the page row (`settleKeywords`): `purgeKeywords` moves
into `purgeSettling` (R1); each name's `KeywordStat` row is deleted on the condition that it counts
no link and names no document, in a transaction that also holds the round's deletes not yet marked
done (R2, then `purgeDeletesDone`); only then a consistent Scan of the whole `PageKeyword` table,
resumed from `purgeScanCursor` page by page, finds the names another page links — kept, their row
made again if the delete took it, counted in `purgeKeywordsKept`, and their linking pages (at most
25) added to `purgeLinkedFrom` (R3); and the rest are decided from their rows (R4): gone, titled by
a document (kept), or counting a link no page has — a tally the recount has not settled, put back
into `purgeKeywords` for a later round. A later `ADD` from another page's tally recreates a deleted
row with that page's words; `settleKeywordStat` and the recount are conditioned on `version` (and
the recount on the row existing), so neither recreates one. A name only a revision redacted before
the purge linked is never known to it — a redaction keeps no record of what it removed — and its row
stays, counting nothing. There is no progress table: what is left is read from the rows, so a call
that stops — on `PAGE_PURGE_BUDGET_MS`, a crash, or an unsettled tally — leaves the page `purging`
and answers `conflict:`, and the same call goes on. Only when no revision or comment is left
unredacted, every file is purged, no `PageKeyword` row is left, `purgeKeywords` is empty and no round
is in progress is the page moved to `purged`. A refusal reaching the MCP function is logged by its code alone (`mcp/refusals.ts`), and
the reconcile sweep logs a keyword by `keywordHash`, so future logs do not carry titles or keyword
names.

- **The object resolvers have been removed** ([#159](https://github.com/heavymoons/alayashiki/issues/159)).
  The `objects` function answers only the page fields, and nothing in the API or the web UI reads
  the tables of the pre-wiki model any more.
- **`lately` is returned by five fields**, `PAGE_FIELDS_CARRYING_LATELY` in
  [decisions.ts](amplify/shared/decisions.ts): the four page writes an agent makes while working,
  and `pagesLinking`. `tools.test.ts` walks `MCP_DOCUMENTS` and checks that this list matches the
  documents that select the block.
- **`initialize`** first calls `seedPages` and continues whatever the result (`mcp.seed_failed` in
  the log), then reads together the identity, the open issues, the shared skills, the two survey
  steps that the offer to reorganize depends on (#187), and whether `Home` exists.
  The instructions are a short form of all of this (#216): the identity; each line in
  [guidance.ts](amplify/shared/guidance.ts) in its short form — what the server does and what that
  asks of agents, but nothing about how to use a workspace, which belongs in Home (#221); the
  number of open issues; the shared skills, if any; the offer, if there is one; and finally as much
  of Home as fits, saying what is not shown (#218). All of it fits within `MAX_INITIALIZE_UNITS`
  UTF-16 units, under the 4,096 that Claude Code keeps. The full lines and the whole identity are
  available from `about_workspace`, and Home from `read_page`. A read that fails costs one line,
  which says so.
- **Member-written strings printed on one line** — labels and skill titles in the instructions,
  titles and snippets in the hook — pass through `oneLine` in [content.ts](amplify/shared/content.ts);
  the hook has its own copy because it is installed separately (#113). Titles themselves are single
  lines: `titleProblem` rejects control characters, both for live writes and for imports.

`amplify/functions/mcp/pages.integration.test.ts` drives every tool from a JSON-RPC request through
to DynamoDB Local and back, via a stand-in for AppSync that keeps only what each document selected.

## Page files

A page can have files attached (#163): a screenshot, a log, a PDF, up to 25 MiB each. The row is
`PageFile` (keyed by `workspaceId` and `fileId`, listed per page through `byPage`), and the bytes
are stored in the bucket under `files/{fileId}` — the id alone, so the objects function needs a
grant on that one prefix only. [shared/files.ts](amplify/shared/files.ts) holds the rules for
names, types and sizes; [functions/shared/files.ts](amplify/functions/shared/files.ts) handles the
row and the URLs.

- **Uploading takes two calls and a `PUT`.** `requestFileUpload` (the `upload_file` tool) checks the
  member, the page (`gone:` if deleted), the import hold (`importing:`), and the name, type and size
  (`invalid:`), writes a `pending` row, and returns a presigned `PUT` URL valid for 15 minutes,
  along with the headers to send. `Content-Type`, `Content-Length` and `If-None-Match: *` are part
  of the signature, so S3 itself rejects different bytes, a different size, or a second upload over
  the first. `fileUrl` (`file_url`) then checks the object: if it is missing, the answer is
  `notFound:`; if its size differs, the answer is `invalid:` and the row stays pending; if it has
  the declared size, the row moves to `ready` and the answer is a presigned `GET` URL valid for five
  minutes, served as an attachment under the stored name.
- **URLs are never stored or logged.** Not in a row, not in a log line; logs record the file id and
  sizes. Every URL is generated after the member check, for the request that asked for it.
- **A missing key returns 403, not 404.** The objects function has `s3:PutObject` and
  `s3:GetObject` on `files/*` and no `ListBucket`, so `HeadObject` cannot distinguish "not there"
  from "not allowed". Both are treated as "not uploaded yet", and the status is logged
  (`file.not_uploaded`). For the purge it also has `s3:GetObjectVersion` and
  `s3:DeleteObjectVersion` on `files/*`, and `s3:ListBucketVersions` on the bucket limited by
  `s3:prefix` to `files/*` — never `s3:DeleteObject`.
- **A page body links a file as `[label](alayashiki-file:<fileId>)`.** The page view renders it as
  a button that requests a URL when clicked; nothing is indexed for it. `/page` lists a page's files
  and uploads from the browser directly to the bucket (`connect-src` already allows
  `https://*.amazonaws.com`).
- **`![alt](alayashiki-file:<fileId>)` shows a file as a picture** (#268), for PNG, JPEG, GIF and
  WebP by the stored type, never SVG; anything else, and any failure, falls back to the file's
  button. The screen asks `fileUrl`, fetches the bytes without credentials and draws them from a
  `blob:` URL, so no signed URL is put in the body or the DOM (`FileImage` in
  [file-view.tsx](src/lib/file-view.tsx)). Files dropped or pasted into either editor go in at the
  caret as `alayashiki-file:local-<id>` placeholders and are uploaded only on save
  ([editor-files.ts](src/lib/editor-files.ts)), so leaving creates nothing. A save whose uploads
  partly fail writes nothing, but the files that did upload are already on the page. A new page is
  created first with every placeholder taken out — no version the server keeps names a file only
  the tab holds — while the body as written becomes the page's draft; it is then saved again with
  the ids once every file has landed. If that fails, or the tab is reloaded meanwhile, its edit screen
  takes over the draft and the remaining files. The draft is kept like any other (below): if the
  storage refuses it, the new-page draft is kept instead and the screen says the draft is not kept.
  A tab closed outright keeps the text but not the files, leaving a page with no broken link and
  the files that landed listed on it, to be linked again by hand. A file whose bytes went up but could not be
  confirmed is linked anyway and named after the save, as the page's own upload does. A placeholder
  with no file behind it (a reload or a restored draft: dropped files do not outlive the page) blocks Save until it is linked to one
  of the page's files (the same name is suggested), unlinked, or dropped again; one already saved is
  shown as "not attached", never as a link.
- **An unsaved edit is kept in the browser as it is typed** (#271, the draft section of
  [edit.ts](src/lib/edit.ts)), and offered back — restore or discard — when the edit or new-page
  screen opens again, after back and forward, a reload, or a tab closed and opened again. It is in
  `localStorage` under `alayashiki:draft:v2:<memberId>:…`: the workspace is the origin, and the
  member is the Cognito subject, never an email or a token; it holds only the fields, the summary,
  the comments to hide and the version it was written over, so restoring over a newer version is
  the field-by-field conflict a refused save is. Where `localStorage` cannot be reached, the tab's
  `sessionStorage` is used, which outlives a reload only. A draft stays in the browser until it is
  saved or discarded — nothing drops it for its age, and signing out does not remove it; the screen
  says so with the offer. When a draft cannot be kept, the notice says the storage may be full and
  lists the member's other drafts here (title, or "New document/issue: …", and when it was last
  kept), each with its own Discard; discarding one tries keeping this one again (`listDrafts`).
  A draft a tab kept in `sessionStorage` before this names no member, and a tab outlives a sign-out,
  so it is neither shown nor carried over: the screen only says the tab holds one whose account
  cannot be confirmed. "It's mine — show it" offers it like any other, and restoring writes it
  under this member's key, dropping the session copy only once that is written; "Discard it" drops
  only the session copy (`claimSessionDraft`). It is left alongside the member's own draft for the
  page, and acting on one never touches the other: while the page has a draft of its own under that
  key, this tab's included, or changes not yet kept, restoring the old one is refused and both stay
  until the person saves or discards the newer. Two tabs on one page do not
  overwrite each other: when another tab writes the draft (the `storage` event), this one stops
  keeping its own and says so, with a button to keep this tab's instead (`use-draft-tabs.tsx`). A tab
  drops only drafts it wrote itself, or the one it showed and the person discarded; a new page created
  with files moves the draft to the page's key only over nothing or its own, and leaves a new-page
  draft another tab keeps.
  Dropped files are not kept with a draft — Web Storage holds strings, and keeping attachments in
  IndexedDB would be a second file store — so the offer says when the draft links files that must
  be dropped again, and Save stays blocked until each is resolved.
- **Only an administrator's purge of one file removes bytes** (#231, `purgePageFile`, the
  `purge_file` tool), and no lifecycle rule covers `files/`. Deleting a page keeps its files' rows
  and bytes; `fileUrl` refuses them with `gone:`. A purge first marks the row in one transaction —
  the caller an active administrator and, through MCP, the key still valid (the checks redaction
  holds), no transfer hold on `Workspace`, the row moved to `purging` with a nonce and an empty name,
  and an audit row. Then it puts an empty placeholder carrying the nonce as `x-amz-meta-alayashiki-purge`
  (`If-None-Match: *`, or `If-Match` on the ETag it saw), deletes every other version and delete marker
  of the key by version id from `ListObjectVersions`, checks that only the placeholder is left, and
  moves the row to `purged`. Every step can run again, so a call that stops leaves the row `purging`
  (not served, skipped by exports) and the same call resumes it; a resume checks the caller again but
  not the transfer hold. The hold is checked at the mark because an export or import takes it on the
  same row before reading, and keeps it until its archive is gone. A bucket policy denies every
  `PutObject` under `files/` that carries neither `If-None-Match` nor `If-Match`
  ([backend.ts](amplify/backend.ts), held by `objects/grants.test.ts`). A deleted page's purge
  purges each of its files the same way (above).
- **An archive carries files** (#165), each with its bytes, so a `[label](alayashiki-file:…)` link
  in an imported page points to the same file in the new deployment. A `pending` file whose bytes
  were never uploaded is not carried, since there is nothing to carry, and is listed in
  `files-not-carried.json`. A `ready` file whose bytes are gone stops the export unless the export
  is told to finish without it; see
  [Taking a workspace out, and bringing it back](#taking-a-workspace-out-and-bringing-it-back).

`amplify/functions/objects/files.integration.test.ts` runs the round trip against DynamoDB Local and
a fake bucket; `amplify/functions/shared/files.test.ts` checks the signed URLs offline.

## Changing the schema, and what it costs

Pull and install, and the running sandbox redeploys:

```sh
git pull
pnpm install
```

**Some schema changes replace a table, and its data goes with it.** DynamoDB cannot change a key
schema in place, so changing a model's `.identifier([...])`, renaming a model, or changing the type
of a key field deletes and recreates the table. Adding or removing a secondary index is applied in
place, but only one index change is processed at a time, and a large backfill takes a while. While
the first slice is still being built, treat sandbox data as disposable and recreate it after any
change to a key's shape.

**Removing a model deletes its table, including all its rows**, on a branch as well as in a sandbox:
a model's table is a `Custom::AmplifyDynamoDBTable` whose removal policy is `DESTROY` when it has no
deletion protection. That is how the thirteen tables of the pre-wiki model were removed
([#159](https://github.com/heavymoons/alayashiki/issues/159)) — after their data had been moved, and
in a separate change, so that its template diff could be read as exactly those thirteen tables and
nothing else.

**The tables have no deletion protection, but the bucket outlives the app.** They are set
differently on purpose. `defineStorage` is given `keepOnDelete`, so deleting the app leaves behind
the file bytes and any archive under `exports/` — and an archive is the only thing that can be read
back into a new deployment. Deletion protection on the tables would turn the table replacement
described above into a failed deploy instead of lost rows, which has some value. But it would also
make the teardown this repository documents (deleting the app in the console) stop halfway, leaving
a stack nobody can remove, and there is no reliable way here to apply it to a branch but not to a
sandbox, where `pnpm sandbox:delete` needs to delete the tables. So it is left off.

**Every table has point-in-time recovery (PITR)** ([#85](https://github.com/heavymoons/alayashiki/issues/85)):
`backend.ts` enables it for every table the schema declares, so models added later are covered
too, and the table manager applies it in place: no key or index changes, and nothing is replaced.
It is how an incorrect write or delete is undone. It is billed by table size, which for one person
costs cents a month. It does not replace exports: it lives in the same account and is deleted along
with the tables when the app or the sandbox is deleted. It also keeps what a redaction (#231) took
out, until the window passes it: a restore to a time before the redaction brings the text back.

**How far back you can go depends on when it was enabled.** Each table can be restored to any second
within its own window: from when recovery was enabled on it (or 35 days ago, once it has been on
that long) until a few minutes ago. Right after the deploy that enables it, there is nothing earlier
to restore. Check each table's window before planning anything:

```sh
aws dynamodb describe-continuous-backups --table-name <the table Amplify deployed for the model> \
  --query 'ContinuousBackupsDescription.PointInTimeRecoveryDescription.[PointInTimeRecoveryStatus,EarliestRestorableDateTime,LatestRestorableDateTime]'
```

**It covers the tables, and only the tables.** Page file bytes are in the bucket under `files/`,
which PITR does not cover; the bucket's versioning keeps earlier versions of those, and nothing
currently deletes them.

**A restore creates a new table next to the old one**; it does not roll back the live table.

```sh
aws dynamodb restore-table-to-point-in-time \
  --source-table-name <the table Amplify deployed for the model> \
  --target-table-name <a new name> --restore-date-time <when>
```

**Recovering from a restore means keeping every related table consistent, not copying rows back one by one.** The
tables depend on each other: a `Page` row names its current revision in `PageRevision` and counts
its comments in `Comment`; `PageName` maps a title to a page; `PageKeyword` and `KeywordStat` index
the links in current revisions; `Sequence` holds the issue counter, which is above every number
already issued; a `PageFile` row needs its bytes under `files/`. Writing back a single row can leave
a page pointing to a missing revision, a title pointing to the wrong page, or a counter that issues
the same number twice. So:

1. Choose the point in time to recover to, and check that it falls within the window of **every**
   table involved.
2. Restore each of those tables to that same point in time, as new tables.
3. Compare them with the live tables and work out what changed: which pages, which names, which
   counter values, which files (and whether their bytes are still in the bucket).
4. Fix what you can through the app — `write_page` with the content of the restored revision, or
   re-creating a deleted page under its name — so the server keeps the tables consistent. Write rows
   directly only where no such path exists, and then write all related rows together.
5. Delete the restored tables when you are done; they are billed like any other table.

The app keeps reading the tables Amplify deployed; nothing points to a restored table.

Three rules are worth keeping in mind when editing
[amplify/data/resource.ts](amplify/data/resource.ts):

- **Every model disables every generated operation.** A generated mutation writes a row directly and
  bypasses the transaction that keeps facets, tags and history consistent. A generated query cannot
  check `Member.status`, so it would keep accepting a banned member's token issued before the ban.
- **The schema needs at least one custom query.** With every generated operation disabled, a schema
  with only mutations has no `Query` root, and AppSync rejects it with
  `There is no top level schema object defined`. `getViewer` is that query, and it would exist
  anyway, since every authenticated path needs the caller's `Member` row.
- **Every index has its own key fields.** A sparse index omits an item only when *that index's* keys
  are absent, so two indexes cannot share a key field and still behave correctly.

**A member who is not an admin can do two things with `Member` rows, and both are intentional**
([#157](https://github.com/heavymoons/alayashiki/issues/157)). `setMyDisplayName` (in the
preferences function, next to `setMyLocale`) writes the caller's own `displayName`, keyed by their
Cognito subject and conditional on an active membership. The name is trimmed and must be one line
of at most 64 characters and 128 bytes; an empty value removes it. `listMemberNames` (in the viewer
function, next to `getViewer`) returns every member's `memberId` and `displayName` to any active
member — banned members included, because what they wrote remains in the history — and a
`ProjectionExpression` ensures the email address, role and status are never read. It returns the
whole partition in one response instead of issuing a cursor: a sealed cursor needs the workspace's
ref, which means a write to `Workspace` that the viewer has no other reason to be granted. Neither
needed a new IAM permission: the viewer already had `grantReadData` on `Member`, which includes
`Query`, and preferences already had `UpdateItem`. Everything else about other members stays in
`listMembers`, which is admin-only. The names are for the web screens; MCP still gives agents the
id.

## Taking a workspace out, and bringing it back

A personal workspace can be exported to its own bucket, downloaded as ordinary files, and imported
into a deployment that contains nothing. `export-workspace` and `import-workspace` are the two
halves, and neither runs on a schedule: each places a **transfer hold** on the `Workspace` row for
as long as its archive is in the bucket, and placing a hold is a decision a person makes at a
moment they choose.

Both are invoked manually, and both must be invoked repeatedly **until they return
`complete: true`**. Each run works within a budget below Lambda's fifteen-minute limit; when the
budget is spent, it stops at the next unit (a page, or part of a long one) and returns
`complete: false` with the step where it stopped. Invoking it again continues from there. A
suspended run is not an error and leaves nothing to clean up.

**Which function to invoke.** Amplify gives each function its own physical name, so the names in
this repository are what to search *for*, not what to type. Below, `<the function Amplify deployed
for …>` stands for that physical name:

```sh
aws lambda list-functions --query 'Functions[].FunctionName' --output text \
  | tr '\t' '\n' | grep -iE 'export|import'
```

Every invocation below passes `--cli-binary-format raw-in-base64-out`, because without it AWS CLI v2
reads `--payload` as base64.

**They also pass `--cli-read-timeout 0`, because these functions are invoked synchronously and by
default the CLI stops waiting for a response after sixty seconds.** Both run with a thirteen-minute
budget, and an import's first invocation spends its first minute just waiting, so with the default
the CLI gives up while the function is still working. Only the response is lost, not the work: the
function runs to completion whatever the client does. This matters most for the first export,
whose response contains the `exportId` that every later invocation needs. If it is lost, invoking
`{"mode":"export"}` again is refused with a message naming the export that currently holds the
workspace, and that name is the id.

### Writing a workspace out

```sh
aws lambda invoke --function-name <the function Amplify deployed for export-workspace> \
  --cli-read-timeout 0 \
  --cli-binary-format raw-in-base64-out --payload '{"mode":"export"}' /dev/stdout
```

This takes the hold and creates an `exportId`, which is in the response. **Every invocation after
the first must pass that id**, because a payload without one means *start a new export*, and would
be refused by the hold the first export still has:

```sh
aws lambda invoke --function-name <the function Amplify deployed for export-workspace> \
  --cli-read-timeout 0 \
  --cli-binary-format raw-in-base64-out \
  --payload '{"mode":"export","exportId":"<exportId>"}' /dev/stdout
```

Repeat until the response shows `"complete": true` with `"phase": "exported"`. The manifest is
written last, and its presence is what shows the archive is complete. Then download the archive and
verify it:

```sh
aws s3 sync s3://<bucket>/exports/<exportId>/ ./backup/
pnpm export:verify ./backup
```

The command exits with `0` for an archive that is sound and complete, `1` for one with any problem
(every problem is listed), `2` when no directory is given, and **`3` for one that is sound but
incomplete**: its export was told to finish without some `ready` files (see below), and the command
prints `INCOMPLETE` and lists each of them. `pnpm export:verify ./backup --accept-missing` accepts
such an archive and exits with `0`. Files that were never uploaded are listed for information only
and never change the exit code.

**`export:verify` needs no AWS credentials and makes no network calls.** It runs `verifyArchive`
from [amplify/shared/export-format.ts](amplify/shared/export-format.ts) over files on disk — the
same function the import runs before writing a single row, which is the point: a copy that passes
here is one the import will accept. It reads every file the manifest lists and checks its size and
SHA-256, then checks what the files mean:

- each page's revisions form a single chain from its current revision; its keywords are the ones
  its current body links to; every comment resolved by a revision names a revision the page has;
  its comment counts match its comments; and its latest status change agrees with its status;
- the name rows are exactly the ones the pages call for;
- the `Sequence` rows are ones the format knows, and the issue counter is not below any issue
  number;
- every row of `files.json` is a file a writer could have created, on a page in the archive,
  appearing once, with its bytes listed at the size it declares — and everything under `files/` has
  a row;
- every row of `files-not-carried.json` names a file that is not also carried, has no bytes listed,
  is on a page in the archive, and has a reason consistent with its status;
- the manifest's counts match what was actually found.

The bytes of every file are hashed like everything else, so this check is what confirms that a
copy's files are intact. The `progress.json` that a sync brings along is the export's own progress
record; it is not listed in any manifest, and neither the verifier nor the import reads it.

**What an archive is.** Format version 3 contains pages and their files, and nothing from the
pre-wiki model (#124, #165): one file per page under `pages/` (the page, its full revision chain
with bodies, its full thread including events and hidden comments, and when it started linking each
keyword); then `files.json` (the `PageFile` rows, in `fileId` order) with each file's bytes under
`files/{fileId}`; `files-not-carried.json` (the rows for which the export found no usable bytes,
and why); `names.json` (the `PageName` rows); `sequence.json` (every `Sequence` row: the issue
counter, gaps included, and `seeds`, which records that the seed pages were created);
`workspace.json`; `audit.json`; and Markdown under `markdown/` for people to read. **Version 2
(pages without files) can still be read**, as an archive with no files, so an archive taken before
#165 imports as before. **The export writes version 3, or version 4 for a workspace whose seeding
is unfinished** (#174):

- Version 4 is version 3 plus `seedLocale` in `workspace.json`: the language the seeding is being
  written in.
- A reader from before #174 would ignore that field and could finish the seeding in the other
  language, so the archive is given a version that such a reader refuses. Every other archive stays
  at version 3 and imports as before.
- The verifier checks the two together: version 4 has `seedLocale` and no `seeds` row, and no
  earlier version has `seedLocale`.

**An archive that holds a redaction is version 5** (#231), whatever the seeding. A redacted past
revision is carried with `redactedAt`, `redactedByActorId` and an empty title and body, and a
redacted comment as an inactive comment with an empty body. A version-4 reader would import those as
an edit that blanked the page and a comment hidden with nothing in it, so the version is one it
refuses. An archive with nothing redacted is written as before. The verifier refuses a redaction in
an archive below version 5, and one on a current revision or with its text still there. An archive
taken before a redaction still holds the text, and redacting does not change it.

**A purged page is carried in version 5 with `purgedAt`** (#231): an export writes a page whose
`purgeState` is set — `purging` or `purged` — blanked whatever its rows still hold: an empty title,
every revision and comment redacted (by the row's redaction, or as of `purgeStartedAt` by
`purgedByActorId` where the purge has not reached it), no keywords, `purgedAt` (or `purgeStartedAt`
while still purging), and none of its files. The verifier allows such a page an empty title and a
redacted current revision, requires it to be deleted and wholly redacted, and refuses `purgedAt`
below version 5. An import writes it `purged` with no `normalizedTitle`; it declares no keyword and
has no `t:` name, so it contributes nothing to `KeywordStat`. An archive taken before the purge
still holds everything, and importing it brings everything back.

**A version-1 archive (objects, tasks and files) cannot be imported** into a deployment that uses
pages: there is no path from that model to this one. If you want to keep one as files, take it with
the old exporter before upgrading.

**Which files are carried.** After the pages, every `PageFile` row is examined, one at a time. A
`ready` file is carried with its bytes, which are read from `files/{fileId}`, hashed and written
into the archive. A `pending` file whose bytes are present at the declared size (an upload nobody
has called `fileUrl` for) is carried too, and is `ready` in the archive; the source row is left
unchanged. After an import, every carried file is `ready`, and its `readyAt` is the source's
(absent for one that was still `pending` there). A file on a page created after the export read the
pages makes the export fail, just as names that disagree with the pages do: run the export again.

Every other row is not carried, and is listed in `files-not-carried.json` as
`{ fileId, pageId, name, sizeBytes, status, reason, foundBytes? }`:

- **A `pending` file with no bytes** (an upload that was requested but never sent) has the reason
  `never-uploaded`, and one whose bytes have a different size has `size-mismatch`. It was never a
  usable file, so it is recorded for information and stops nothing.
- **A `ready` file whose bytes are gone** (`missing`) **or have a different size** (`size-mismatch`,
  with `foundBytes`) was a usable file, and an archive without it would look like a complete backup
  without being one. **By default, the export does not finish.** Once every row has been examined,
  it fails with `export failed: N file(s) marked ready have no usable bytes in the bucket`, listing
  each file (its id, name, size, page, page title, and the reason), and logs one
  `export.file_missing` line per file. The hold and the export's progress are kept and no manifest
  is written, so invoking it again gives the same result. From there, either restore the bytes,
  `delete` the export and export again; or finish this export with the gap recorded:

  ```sh
  aws lambda invoke --function-name <the function Amplify deployed for export-workspace> \
    --cli-read-timeout 0 \
    --cli-binary-format raw-in-base64-out \
    --payload '{"mode":"export","exportId":"<exportId>","acceptMissingFiles":true}' /dev/stdout
  ```

  `acceptMissingFiles` can also be passed when starting the export, and once passed it applies for
  the rest of that export.

The manifest counts these: `counts.filesNotCarried` is the number of rows in
`files-not-carried.json`, and `counts.filesMissing` the number of `ready` ones among them, which is
zero unless `acceptMissingFiles` was given. The finished export's response lists them as
`filesNotCarried`, and `export:verify` reports an archive with `filesMissing` above zero as
**incomplete** (exit code `3`).

**Writes are not blocked while an export reads, and they do not need to be.** Each page is read as
one consistent state: the page row, then its revisions, comments and keyword rows, then the page row
again. Every write to a page increments a counter on the row (`writeCount`), so a page written to in
between is read again from the start. If a page is written to during five consecutive readings, the
export fails with "writes keep landing" and should be run again later. A page created, renamed or
deleted after the export passed it shows up as names that disagree with the pages, which also fails
the export. In either case, the partial archive is never finished as if it were sound: invoke
`delete` and export again.

**One condition is checked before anything is held or written: the workspace's purpose must be
`personal`.** An archive is one person's own copy of a workspace, and a shared workspace's content
is not one member's to take out. (An export used to be refused also while a purge of the pre-wiki
model was open; that purge has been removed, #159.)

### Taking the archive out of the bucket

The hold remains after `exported`. Releasing it is a separate mode, invoked the same way until it
returns `complete: true`:

```sh
aws lambda invoke --function-name <the function Amplify deployed for export-workspace> \
  --cli-read-timeout 0 \
  --cli-binary-format raw-in-base64-out \
  --payload '{"mode":"delete","exportId":"<exportId>"}' /dev/stdout
```

**`aws s3 rm` is not a substitute.** The bucket has versioning enabled (a presigned PUT can be
replayed while it is still valid, so a key alone does not identify the bytes), and a plain delete
leaves every byte of the archive as a noncurrent version under a delete marker, where nobody would
ever look for it. A purge of a page or a file (#231) would then destroy every copy except that one. `delete` lists both versions *and* delete markers and removes each by its version id, and
releases the hold only when the listing comes back empty. It can be restarted at any point, because
the phase recorded on the hold, not the archive, tracks how far it got.

**Once the archive is on your disk and passes verification, delete it from the bucket.** An archive
left there is a copy of the workspace that nobody is looking after, and it keeps the workspace on
hold.

### Reading an archive back in

An import restores the ids in the archive, so it can only run into a deployment that has no data of
its own. Create a new deployment as described in [SETUP.md](SETUP.md), sign up as its first person
— which makes you its owner and its only member — and add nothing to it. **Import before the seed
pages are created (`seedPages`)**: a seeded deployment has pages and a `seeds` row, so it is not
empty and the import is refused. If the source had finished seeding, the archive carries the
source's own `seeds` row, and seeding afterwards creates nothing, so a seed page the source had
deleted or renamed stays that way. Without that row, seeding afterwards creates only the seed pages
whose titles are missing. Then:

```sh
aws s3 sync ./backup/ s3://<bucket>/imports/<importId>/
aws lambda invoke --function-name <the function Amplify deployed for import-workspace> \
  --cli-read-timeout 0 \
  --cli-binary-format raw-in-base64-out --payload '{"importId":"<importId>"}' /dev/stdout
```

You choose the `importId`: it is the name of the prefix you copied the archive to, made of letters,
digits and hyphens, because it is inserted into the prefix the import reads from and later empties.
Invoke the function until it returns `complete: true`; at that point the archive has been removed
from the bucket and the workspace is no longer on hold.

Nothing needs to be run afterwards. The keyword tallies (`KeywordStat`) are not in the archive,
since they are counts derived from other rows; the import rebuilds them itself from the posting rows it
wrote and the document titles.

**Two conditions, each checked twice.** An import requires **exactly one active member** — every
actor in the archive is rewritten to that member, so there must be one — and **an empty
deployment**: no row in any of the seven page tables or in `PageFile`, because the ids come from
the archive. Both are checked before the hold is taken, so that a refusal leaves nothing behind, and
both are checked again afterwards, because someone could have signed up or written a page between
the first check and the hold. If the second check fails, the import releases the hold and **leaves
the archive in place**: failing to start is no reason to delete someone's backup.

Before any of that, the archive itself is verified, by the same `verifyArchive` that
`pnpm export:verify` runs, and its `formatVersion` must be 2, 3, 4 or 5; version 1 is refused with the
reason, and any other version as unknown. Both checks happen before the hold is taken, so either
refusal leaves the deployment untouched.

**One difference from `export:verify`: file bytes are not hashed at this stage.** Hashing every
file (up to 25 MiB each) could push one invocation past fifteen minutes, so before the hold the
import only checks that each file's bytes are present at the size the manifest states. It does this
by listing `imports/<importId>/files/` (`ListObjectsV2`, one page of sizes at a time) rather than
asking about each file, and **the check can be resumed**: its progress (the continuation token and
what it has found so far) is saved to `imports/<importId>/import-preflight.json` after every page,
together with the manifest's SHA-256. An invocation that runs out of time returns
`{"complete": false, "phase": "checking", "step": "checking", "filesChecked": …, "filesToCheck": …}`
with **nothing held and nothing written** to the deployment; invoke again and it continues from the
token. The hold is taken only after the check finishes. A file that is missing, or not at its size,
is refused by name — `files/<fileId> ("<name>" on page <pageId>): listed in the manifest but not in
the archive` — still before the hold. Fix the archive and invoke again, and the check starts over
from the beginning. The same happens if the archive is replaced partway through: a manifest with a
different SHA-256 is a different archive. The progress file sits next to the archive, and the
cleanup removes it with everything else.

Each file's bytes are then read and checked against the manifest's SHA-256 in the `files` step,
after the `Sequence` rows and before the audit record, just before they are written. Bytes that do
not match stop the import there with "not the ones the archive was made with"; nothing of that file
is written, and the hold is kept. Put the archive back as it was exported and invoke again. So the
full check is still made twice: by `pnpm export:verify` before you upload, and by the import at the
moment of writing. A file's bytes are written to `files/{fileId}` with their SHA-256 and
`If-None-Match: *`, and only then is its row written, as `ready` and written by the owner. Bytes
already at that key are accepted as this import's only if their size and hash match the archive;
anything else there stops the import instead of being overwritten.

**An archive that records files it does not carry is imported as it is.** Nothing is written for
those files, as there are no bytes to write. Every response after the hold lists them as
`filesNotCarried`, and one `import.file_not_carried` log line is written for each when the import
starts and when it finishes restoring. A `ready` file among them is one the person accepted losing
when they exported.

**There is no abort.** An export can be abandoned with `delete`; an import has no equivalent,
because releasing a hold would not make a half-restored deployment safe. If an import cannot be
finished, the way out is to delete the deployment and create another. Nothing touches the archive
until the last step, so it can be imported again into the new deployment.

### While an import is running

While an import holds the workspace, ordinary writes are refused with a message naming the import
and what to invoke. This covers page writes, drawing an issue number, and seeding's `seeds` row,
each of which checks before it writes. This is not just caution; it is the completion condition: a
page written during the import is in no archive, and the import would then delete the archive,
release the hold, and report a restored workspace containing something nobody exported.

**So the first thing an import does after taking the hold is wait.** A page write checks whether an
import holds the workspace before sending its transaction, not inside it, so a request that checked
a moment before the hold existed may still be in flight. No check by the import, however late, can
see a write that has not landed yet. What bounds this is how long a writer can run: every function
that writes pages is given `WRITE_REQUEST_TIMEOUT_SECONDS` and no more, so waiting
`IMPORT_SETTLE_MS` — twice that, to allow for clock skew and for a request already in transit when
its Lambda was killed — turns "no writer can still be running" from a hope into a fact. Only then
does the import check whether the deployment is empty, never the other way round. The wait is
counted from when the hold was taken, so an invocation that ran out of budget during it does not
restart it; the response says what minute to come back.

Whether or not it waited, **the final check looks at the deployment itself rather than inferring
its state**: before deleting the archive, the import looks for pages, names, counters, tallies or
file rows that the archive does not carry, or a restored page someone has written to since; if it
finds any, it names them and stops, keeping its hold and its archive.

### What moves, and what does not

| | |
| --- | --- |
| **Carried** | Every page, deleted ones included, with its whole revision history and bodies; every comment and event, hidden ones included; redacted revisions and comments as who and when, without their text (#231); when each page started linking each keyword; every file on a page whose bytes are in the bucket, with those bytes, including those of deleted pages; the name rows; the issue counter, whether seeding finished, and the language it is in (`seedLocale`, #174); the audit record; the workspace's description — label, purpose, project scope |
| **Rebuilt** | Every index key; a page's snippet, size, cached keywords and comment counts; the posting list (`PageKeyword`), from each page's current revision; the keyword tallies (`KeywordStat`) — all by the import itself |
| **Not carried** | A file whose bytes were never uploaded, and a `ready` one whose bytes were gone when the export was told to finish without it (both listed in `files-not-carried.json`); the pre-wiki model, whose tables are gone (#159); members and the record of who belonged; each member's bookmarks (#307); API keys; webhook destinations and their signing secrets (#323); the bootstrap; the workspace's `ref`, `treeVersion` and admin count; every other piece of operating state |

**The archive is a logical format, not the rows as DynamoDB stores them**, which explains the whole
of the second row. No index keys are written to it: `wsUpdatedSk`, `typeStatusPk`, `keywordPk` and
the rest are rebuilt with the same key builders the writers use, so a storage migration is absorbed
by the exporter instead of by every archive ever made. Comment counts are counted from the comments
the import writes instead of being copied; the archive carries the source's numbers only so the
verifier can check them against its comments.

**The third row keeps a restored deployment from claiming to be the source.** It has its own user
pool and its single member, so there is nobody for the archive's members to map to. Its `ref`, `treeVersion` and
admin count are its own and are left unchanged: it is not the deployment the archive came from and
must not claim to be.

**API keys are not carried either.** Issue new ones after the import.

**Known properties of a restored workspace.** None of these is a bug to be fixed later; each follows
from what the archive can record.

- **Every actor becomes the owner.** Whoever created or last edited a page, wrote a revision or a
  comment, hid a comment or showed it again, or added a file, and whoever an audit event names,
  becomes this deployment's single member. The original ids remain in the manifest, along with
  whatever the export could say about each (role, status, display name, email), and that is where
  they stay: a new user pool has nothing for them to resolve to.
- **A page whose keyword rows had not caught up is caught up.** The posting list is rebuilt from
  each page's current revision, and a keyword the source had not yet indexed is given the current
  revision's time, which is what the catch-up itself would have given it.
- **Every file is ready.** A file that was still `pending` in the source, with its bytes present,
  arrives as `ready`, without a `readyAt`.
- **A tally is ordered by the links that still exist.** The live tally remembers when a keyword was
  last linked even after that link was removed; a rebuilt tally has only the current links, so it
  uses the latest of those.

**What makes a restart safe is not the progress record either side keeps.** The export's
`progress.json` is saved against its own ETag, so two invocations of one export cannot both keep
writing, but what shows that an archive is complete is the manifest, written last. The import keeps
its progress under its own name, `import-progress.json`, for a simple reason: a sync brings the
export's `progress.json` along, and under the same name the import would read the export's progress
as its own. Losing it costs a walk from the start, not the import: every step is judged by reading
what is actually in the deployment, with strongly consistent reads, and continuing only when it is
identical to what this import would have written. Anything else stops the run instead of
overwriting it.

## Where the design lives

The repository is the source of truth for documentation; the current design is in
[docs/design.md](docs/design.md). The [Wiki](https://github.com/heavymoons/alayashiki/wiki) points to
these documents. Work is tracked in [Issues](https://github.com/heavymoons/alayashiki/issues).

The English version of each document is the primary source, with a Japanese `.ja.md` version beside
it. A change to one is not complete until the other says the same thing.

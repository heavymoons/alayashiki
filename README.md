# alayashiki

阿頼耶識 — your serverless backend for AI agents.

alayashiki is a workspace an owner deploys into their own AWS account: a wiki of documents and
issues, with comments and their history, that both a web UI and an AI agent read and write, the
agent over remote MCP. Nothing about it
is public — every page is behind login, and the workspace's only boundary is membership.

## Documentation

Design lives in the [Wiki](https://github.com/heavymoons/alayashiki/wiki) — start with
[Requirements](https://github.com/heavymoons/alayashiki/wiki/Requirements)
([日本語](https://github.com/heavymoons/alayashiki/wiki/Requirements.ja)), which is authoritative
where pages disagree. Work in progress is tracked in
[Issues](https://github.com/heavymoons/alayashiki/issues).

**Documentation shipped in this repository is written in English and paired with a `.ja.md`
counterpart**, the same convention the Wiki uses. Both are kept in step: a change to one is
incomplete until the other says the same thing. This file's counterpart is [README.ja.md](README.ja.md).

## Status

Deployed and in use. The workspace is a wiki
([#117](https://github.com/heavymoons/alayashiki/issues/117)): pages that are documents or issues,
linked by `[[keyword]]`, each with its revisions and a thread of comments; the sign-up bootstrap;
the web UI; and the MCP surface an agent connects to. The notes, tasks and file tree that came
before it are gone from the web UI and the API
([#159](https://github.com/heavymoons/alayashiki/issues/159)); their tables are still in the
schema until their data has been moved.

**How to run it is decided** ([#2](https://github.com/heavymoons/alayashiki/issues/2)): a copy of
this repository in an account of your own, with Amplify pointed at it. There is no installer and
none is planned — [SETUP.md](SETUP.md) is the whole of it.

## Layout

```text
amplify/
  auth/          Cognito, and the two triggers that claim and complete the bootstrap
  data/          the schema: twenty-seven models, their indexes, no generated operations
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

## Development

Running it in your own AWS account is [SETUP.md](SETUP.md); pointing an agent at it is
[docs/connecting-agents.md](docs/connecting-agents.md); working on alayashiki itself is
[DEVELOPMENT.md](DEVELOPMENT.md).

```sh
pnpm install
pnpm test              # unit tests
pnpm test:integration  # handlers against DynamoDB Local
pnpm lint              # eslint and tsc --noEmit
pnpm build             # next build: the server-rendered web UI Amplify Hosting deploys
pnpm sandbox           # an Amplify sandbox in your own AWS account
```

`pnpm test:integration` needs Docker and a running `pnpm ddb:start`; how, and why, is in
[DEVELOPMENT.md](DEVELOPMENT.md#tests-that-need-a-database).

`amplify_outputs.json` is deployment output and is never tracked, along with everything else
specific to one owner. That is what keeps an upgrade a fast-forward.

# alayashiki

阿頼耶識 — your serverless backend for AI agents.

alayashiki is a workspace an owner deploys into their own AWS account: notes, tasks and a file
tree that both a web UI and an AI agent read and write, the agent over remote MCP. Nothing about it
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

Deployed and in use. The first vertical slice ([#1](https://github.com/heavymoons/alayashiki/issues/1))
is built: the schema and its indexes, the sign-up bootstrap, the web UI, and the MCP surface an
agent connects to. Notes; tasks with the loop that closes them; a file tree with uploads, a fixed
retention for what is temporary, and an audited purge that really destroys what should never have
been stored; findings that retire the version they replace.

**How to run it is decided** ([#2](https://github.com/heavymoons/alayashiki/issues/2)): a copy of
this repository in an account of your own, with Amplify pointed at it. There is no installer and
none is planned — [SETUP.md](SETUP.md) is the whole of it.

## Layout

```text
amplify/
  auth/          Cognito, and the two triggers that claim and complete the bootstrap
  data/          the schema: twenty models, their indexes, no generated operations
  shared/        index key builders and deployment constants, shared by every Lambda
src/app/         the web UI, a static export — the browser holds a Cognito token, never AWS credentials
```

## Development

Running it in your own AWS account is [SETUP.md](SETUP.md); pointing an agent at it is
[docs/connecting-agents.md](docs/connecting-agents.md); working on alayashiki itself is
[DEVELOPMENT.md](DEVELOPMENT.md).

```sh
pnpm install
pnpm test              # unit tests
pnpm test:integration  # handlers against DynamoDB Local
pnpm lint              # eslint and tsc --noEmit
pnpm build             # static export
pnpm sandbox           # an Amplify sandbox in your own AWS account
```

`pnpm test:integration` needs Docker and a running `pnpm ddb:start`; how, and why, is in
[DEVELOPMENT.md](DEVELOPMENT.md#tests-that-need-a-database).

`amplify_outputs.json` is deployment output and is never tracked, along with everything else
specific to one owner. That is what keeps an upgrade a fast-forward.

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

The first vertical slice ([#1](https://github.com/heavymoons/alayashiki/issues/1)) is under
construction. Its data model decisions were approved in
[#3](https://github.com/heavymoons/alayashiki/issues/3); the distribution method
([#2](https://github.com/heavymoons/alayashiki/issues/2)) is still open and blocks only the deploy
scripts.

Built so far: the Amplify Gen 2 backend definition — the full first-slice schema with its
identifiers and secondary indexes, and the sign-up triggers that bootstrap the workspace.

## Layout

```text
amplify/
  auth/          Cognito, and the two triggers that claim and complete the bootstrap
  data/          the first slice schema: eleven models, their indexes, no generated operations
  shared/        index key builders and deployment constants, shared by every Lambda
src/app/         the web UI, a static export — the browser holds a Cognito token, never AWS credentials
```

## Development

Running it in your own AWS account is [SETUP.md](SETUP.md); pointing an agent at it is
[docs/connecting-agents.md](docs/connecting-agents.md); working on alayashiki itself is
[DEVELOPMENT.md](DEVELOPMENT.md).

```sh
pnpm install
pnpm test     # unit tests
pnpm lint     # eslint and tsc --noEmit
pnpm build    # static export
pnpm sandbox  # an Amplify sandbox in your own AWS account
```

`amplify_outputs.json` is deployment output and is never tracked, along with everything else
specific to one owner. That is what keeps an upgrade a fast-forward.

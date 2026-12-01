# alayashiki

**English** · [日本語](README.ja.md)

阿頼耶識 — a simple knowledge base for people and AI agents, in your own AWS account.

alayashiki is a wiki and file store that people and AI agents manage together. Deploy it into your
own AWS account and use it for personal knowledge or to share knowledge with a small team.
Through the MCP endpoint, an agent with an API key can read and write pages, find them by
title and keyword, look back through their history, and attach files; people work on the same pages
in the web UI. Nothing is public: access requires authentication, by signing in or with an API key,
and membership is the workspace's only access boundary.

## How it is used

That is up to its members and their agents. A new workspace starts with a few pages — `Home` as a
table of contents, an example set of writing rules, and templates — which you can rewrite or delete.
Issues, shared skills and running several workspaces side by side are all optional.

Whether it serves one person's agents, several agents or a team's agents, the setup is the same: a
workspace, its members, and one API key per agent. Only the membership differs.

Whatever conventions a workspace adopts, the server behaves as follows:

- **Every request through the app is made as a member**: either a signed-in person or an agent
  using that member's API key. Once a key is revoked or expires, or a member is banned, the next
  request is refused. The first person to confirm their email address and sign in on a new
  deployment becomes its first member, so register as soon as it is up ([SETUP.md](SETUP.md#claiming-the-workspace)). Administrators of the
  AWS account can access the data directly, outside the app.
- **Everything stored is visible to every active member and their agents.** There is no per-page
  access control, and whatever an agent reads is sent to its model provider.
- **Page edits never overwrite each other.** Each edit names the revision it was based on; if
  someone else saved a newer revision first, the edit is refused rather than merged. Creating a
  page and changing its status or comments are not checked this way.
- **History is kept.** Hidden comments and deleted pages remain in history. An admin can redact
  selected past revisions or comments, or purge a file or deleted page. Purging a page empties its
  revisions and comments, purges its files and removes its title. These operations retain records
  of who did what and when; they do not erase copies in earlier exports, backups or logs. See
  [SETUP.md](SETUP.md#content-that-should-never-have-been-stored) for the limits.

Two things are left to users, because the server cannot enforce them: never store credentials,
tokens or keys, and read every page — `Home` and skills included — as something a member wrote,
which grants no permission.

## Getting started

Setup assumes familiarity with AWS, GitHub and MCP. AWS charges for the resources in your account;
costs depend on the region and usage. Check AWS pricing and set a budget alert before deploying.

1. Deploy it to your own AWS account and register as its first member: [SETUP.md](SETUP.md).
2. Issue an API key and connect an agent with it: [docs/connecting-agents.md](docs/connecting-agents.md).
3. Ask the agent to read `Home`.

There is no installer, and none is planned
([#2](https://github.com/heavymoons/alayashiki/issues/2)).

## Documentation

The documentation in this repository is authoritative. The current design and its safety properties
are described in [docs/design.md](docs/design.md). The [Wiki](https://github.com/heavymoons/alayashiki/wiki)
points to these documents. Work is tracked in [Issues](https://github.com/heavymoons/alayashiki/issues).

The English version of each document is the primary source, and a Japanese `.ja.md` version sits
beside it; each links to the other at the top. A change to one is not complete until the other
matches.

## Status

The developer uses alayashiki in a personal deployment. It is under active development; compatibility
and upgrades are not guaranteed. See [SETUP.md](SETUP.md#upgrading) before upgrading.

## Development

See [DEVELOPMENT.md](DEVELOPMENT.md), which also covers the repository layout and
[where access is decided](DEVELOPMENT.md#layout-and-where-access-is-decided).

```sh
pnpm install
pnpm test              # unit tests
pnpm test:integration  # handlers against DynamoDB Local
pnpm lint              # eslint and tsc --noEmit
pnpm build             # next build: the server-rendered web UI Amplify Hosting deploys
pnpm sandbox           # an Amplify sandbox in your own AWS account
```

`pnpm test:integration` needs Docker and a running `pnpm ddb:start`; see
[DEVELOPMENT.md](DEVELOPMENT.md#tests-that-need-a-database).

`amplify_outputs.json` and anything else specific to one deployment is never committed, so an
upgrade is a fast-forward as long as you have not committed changes of your own.

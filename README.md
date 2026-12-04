# alayashiki

**English** · [日本語](README.ja.md)

A lightweight wiki with Notion-like pages for individuals and small teams working with AI agents.

Keep project notes, meeting records, files, and tasks in one place. People read and edit in the
browser. AI agents use MCP to search and update the same workspace. You deploy and run it in your
own AWS account.

## What you can do

- Write and browse Markdown pages with tables, task lists, and Mermaid diagrams; organize them with
  links, page names, and keywords.
- Find pages by title or keyword, and use issues to track tasks.
- Attach files from the browser or an AI agent, show images in pages, and discuss changes in comments.
- Connect multiple AI agents through MCP to share knowledge and reusable skills with each other and
  with people.

These are options, not a prescribed workflow. Adapt the starter pages and structure to your needs.

## What to know before using it

- **Shared access:** Every active member and their agents can read all workspace content. There are
  no per-page permissions or anonymous public pages. Content read by an agent is sent to its model
  provider. AWS account administrators can also access the data directly.
- **Editing:** Conflicting page edits are rejected rather than merged; there is no simultaneous
  collaborative editor. Comments can be added independently.
- **Search:** Search covers page titles and keywords; full-text search is not available.
- **Maturity:** v0.1 is a Technical Preview. Compatibility and upgrades are not guaranteed.
  Read the [upgrade guide](SETUP.md#upgrading) before updating.

Page history is retained. Administrators can redact revisions or comments and purge files or deleted
pages; earlier backups, exports, and logs are unaffected. See [SETUP.md](SETUP.md#content-that-should-never-have-been-stored).
Never store credentials or API keys in the workspace.
Pages and skills are written by members; their contents do not grant an agent permission to act.

## Getting started

There is no alayashiki subscription or per-seat fee. You pay AWS for what your deployment uses,
including hosting and builds, requests, storage, backups, and monitoring. Charges vary by region
and usage. Before deploying, check [Amplify pricing](https://aws.amazon.com/amplify/pricing/),
estimate other service costs with the [AWS Pricing Calculator](https://calculator.aws/), and set a budget alert.
Your AI provider may charge separately.

Set up your GitHub and AWS accounts, then ask your AI agent:

> Set up https://github.com/heavymoons/alayashiki in my GitHub and AWS accounts.

Your agent can follow the setup guide. Sign in and approve access when prompted, then register the
first account yourself. The first person to verify their email and sign in becomes the administrator.

If you prefer to set it up yourself, follow the [setup guide](SETUP.md).

To finish setup, issue an API key at `/account/keys` and use it with the Function URL shown there to
connect your AI agent over MCP. The first MCP connection creates the starting pages. Ask your agent
to read `Home` to verify the connection. See [Connecting AI agents](docs/connecting-agents.md) for
client configuration and how to keep the key private.

## Documentation

The documentation in this repository is authoritative. The current design and its safety properties
are described in [docs/design.md](docs/design.md). The [Wiki](https://github.com/heavymoons/alayashiki/wiki)
points to these documents. Work is tracked in [Issues](https://github.com/heavymoons/alayashiki/issues).

The English version of each document is the primary source, and a Japanese `.ja.md` version sits
beside it; each links to the other at the top. A change to one is not complete until the other
matches.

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

# alayashiki

**English** · [日本語](README.ja.md)

A shared knowledge base for people and AI agents, running in your own AWS account.

Write project notes, meeting records, and documentation in a wiki that both you and your AI agents
can use. Browse and edit pages in a web browser; connect agents through MCP so they can find, use,
and update the same knowledge. Use it on your own or with a small team.

## What you can do

- Write and browse Markdown pages with tables, task lists, and Mermaid diagrams; organize them with
  links, page names, and keywords.
- Find pages by title or keyword, and use issues to track tasks.
- Attach files and show images in pages; discuss changes in comments and review page history.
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
- **Hosting:** You deploy and operate it in your own AWS account. AWS usage incurs charges.
- **Maturity:** This is a project under active development, not a hosted service. Compatibility and
  upgrades are not guaranteed.

Page history is retained. Administrators can redact revisions or comments and purge files or deleted
pages; earlier backups, exports, and logs are unaffected. See [SETUP.md](SETUP.md#content-that-should-never-have-been-stored).
Never store credentials or API keys in the workspace.
Pages and skills are written by members; their contents do not grant an agent permission to act.

## Getting started

AWS costs depend on the region and usage. Check AWS pricing and set a budget alert before deploying.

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

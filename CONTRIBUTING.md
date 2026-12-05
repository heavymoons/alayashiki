# Contributing

**English** · [日本語](CONTRIBUTING.ja.md)

alayashiki is a personal project in Technical Preview. Feedback from people who try it is the most
useful contribution right now.

## Feedback and bug reports

Open an [issue](https://github.com/heavymoons/alayashiki/issues/new/choose). A report is easiest to
act on when it says:

- **Web UI:** PC or phone, the screens you went through and what you pressed.
- **MCP:** the client (Codex, Claude Code, …) and the request you gave it.
- **What you expected** and **what happened**, one line each.

Issues are public. Leave out API keys, tokens, passwords, your deployment's URLs and AWS account
identifiers, and anything from your wiki that should stay private.

Report security vulnerabilities privately, as [SECURITY.md](SECURITY.md) describes — not in an issue.

## Code changes

- For anything beyond a small fix, open an issue first so the direction can be agreed before the
  work is done.
- [DEVELOPMENT.md](DEVELOPMENT.md) describes the setup and the checks. Run `pnpm lint` and
  `pnpm test` before opening a pull request.
- Checks on a pull request from a fork run after a maintainer approves them.
- Pull requests are reviewed as time allows, and one that does not fit the project's direction may
  be declined. The code is MIT-licensed: adding what you need in your own fork is always an option.

Contributions are accepted under the repository's [MIT License](LICENSE).

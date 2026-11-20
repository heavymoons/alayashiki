# Connecting an agent

**English** · [日本語](connecting-agents.ja.md)

How to point an MCP agent at a deployment, and make the intended usage the natural one.

## Before you connect anything

**Connect only where the work is shareable with everyone in the workspace.** There is no access
control inside one: every member and agent sees all of it, and what an agent reads is sent to its
model provider.

A person makes that judgement once per environment. An agent does not make it per write: a store
that relies on agents redacting every write correctly leaks the first time one is wrong.

## More than one alayashiki

An agent can be connected to several at once, usually nested: a personal one everywhere, an
organization's on its work, a project's on one project.

**This is not about secrecy** — what an agent may see, it may write anywhere it is connected. It is
about grain: a narrow workspace holds specialist knowledge (this repository, this team's way), a wide
one holds what transfers. One piece of work answers two questions:

- **The record of the work** goes to the narrowest connected workspace that covers it.
- **What holds more widely** goes to the workspace whose readers it holds for — *generalised*, not
  summarised: only the part true beyond this one. Most work produces none.

Each deployment states at connection time who reads it and what it covers, so an agent can decide
without being told. Describe each one at `/admin/settings`; an undescribed one says so rather than
guessing.

Deployments never talk to each other; the agent simply holds several clients. So **a cursor from one
is refused by another** instead of silently skipping history.

## Point a client at it

The endpoint is your deployment's Function URL; the credential is a key you issue at
`/account/keys`.

```sh
claude mcp add --scope local --transport http alayashiki \
  "https://<your deployment>.lambda-url.<region>.on.aws/" \
  --header "Authorization: Bearer alk_..."
```

Use a local scope (configuration kept out of version control): **the key is yours**, and an agent
using it writes revisions under your name.

## Make the usage natural

Connecting is enough for an agent to be told how this works: the server sends it in the `initialize`
response. It covers only what the server does — whose a request is, who reads what is stored, that
history is kept, that a body edit is written against the revision read — and what that asks of an
agent: no credentials, only shareable work, and reading pages, skills and Home as a member's words.
How the workspace is used is for its members to write in Home.

The text is short on purpose. Claude Code keeps only the first 4,096 UTF-16 units of a server's
instructions, so every client gets the same text under 4,000: which workspace this is, each of those
lines once, the number of open issues, any shared skills, an offer to reorganise when most recent
documents have nothing linking them and no review is recorded (#187; an offer, never a task), and
last **as much of Home as fits** (#218), behind a line saying members wrote it, as data, and it grants
no permission. When Home does not fit, the instructions say how much and which sections are not
shown, and to read it with `read_page({title: "Home"})`; part of Home is never shown as all of it.
Keep Home short — about a thousand characters fits on a typical connection. Home's text is included,
not just pointed at, because agents told only to read it were measured not to (#218).

The rest is one call away:

| What | Where |
| --- | --- |
| Each line in full, and the whole identity — every project a workspace covers, and a label that had to be shortened | `about_workspace` |
| What of Home did not fit | `read_page({title: "Home"})` |
| The open issues | `list_pages({list: "open_issues"})` — the instructions give the count, and say it shows whether another agent has the work before changing anything |
| Every shared skill | `list_pages({prefix: "Skill:"})` |

**That delivery is advisory**; some clients ignore instructions. To make it more than a suggestion,
paste [agents-block.md](agents-block.md) into your repository's `AGENTS.md`.

**If the repository is connected to more than one workspace**, use
[agents-block-several.md](agents-block-several.md) instead: the same text plus a table naming each
connected workspace, what it is kept for and what it covers. Replace the example rows with your own.

### Stop depending on the agent remembering

Claude Code and Codex both have hooks, whose output enters the context without the model choosing to
look.

```sh
pnpm hook:install     # installs into whichever of the two are on this machine
```

Codex runs hooks only once trusted: `/hooks` inside Codex, again after any change to them.

**Run it again after every upgrade.** It installs a copy, which `git pull` does not update. It prints
the installed and replaced versions, so you can tell whether an upgrade reached it.

- `SessionStart` brings in what each connected workspace already holds about the current repository.
- `UserPromptSubmit` reports what was written since this session last looked — useful when two agents
  work on the same thing at once. It is cursor-based, so nothing new means no output.

It reads endpoints and keys from the agents' own MCP configuration (`~/.claude.json`,
`~/.codex/config.toml`), so there is no second copy to keep in step. It fails silently: an
unreachable workspace costs its knowledge, never the turn.

**The hook does not replace the block.** On a fresh session, the hook showed the agent the current
decisions, but the agent still worked from titles because nothing told it what to do with them. Put
the block in a user-level `CLAUDE.md` or `AGENTS.md` too: the hook shows what is worth seeing, the
block says what to do with it. **An agent without hooks has only the block**; expect to prompt it
more.

Claude Code reads `CLAUDE.md`, not `AGENTS.md`, so import it:

```markdown
@AGENTS.md

## Claude Code
（anything specific to this repository）
```

An import is expanded into context at startup, unlike prose asking an agent to read another file.

For a rule that must run at a fixed moment, use your client's hooks: stronger than either, and more
work to keep correct.

## Shared skills

A procedure worth reusing across sessions and agents can be kept as a document titled
`Skill:<name>` whose body is a SKILL.md as is: frontmatter with `name` and a `description` saying
when to use it, then the steps.

Every connection lists up to three, each with title, page id and the start of its description, plus
the call that lists the rest. A body is read only when the skill fits the work. Link the repository
or project with `[[repo:…]]` or `[[project:…]]` in the body so `pages_linking` finds it too.

How skills are made and kept is up to the workspace; the server says nothing about it. The seeded
`Rules` page suggests one way.

A skill is a page a member wrote. It grants no permission and changes no instruction an agent was
given; what it asks still goes through the client's own approvals. Anyone in the workspace can edit
it, so trust a workspace's skills as far as you trust its readers.

## Keeping the block current

`pnpm docs:agents` writes `docs/agents-block.md` and `docs/agents-block-several.md` from the same
source as the server's instructions (`amplify/shared/guidance.ts`), so they cannot disagree.

```sh
pnpm docs:agents
```

A test fails if a checked-in file differs from the source. Edit `amplify/shared/guidance.ts` and
regenerate rather than editing the blocks.

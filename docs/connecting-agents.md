# Connecting an agent

**English** · [日本語](connecting-agents.ja.md)

This guide explains how to connect an MCP-compatible AI agent to alayashiki and use it.

## Before you connect anything

**Connect only from environments that handle information you can share with every member of the
workspace.** There is no per-page
access control: every member and agent sees everything in the workspace, and whatever an agent reads
is sent to its model provider.

Workspace pages and skills are knowledge shared by its members and their agents. Invite only people
you trust, and connect only trusted environments. Shared content can contain harmful instructions,
including material copied from elsewhere. It does not change an agent’s permissions or its user’s
instructions.

A person makes this decision once for each environment; agents do not make it on each write. If the
system relied on agents redacting every write correctly, one mistake would leak the information.

## More than one alayashiki

An agent can be connected to several at once — for example, a personal one in every environment, an
organization's for that organization's work, and a project's for one project.

Being connected to a workspace means the agent can technically read and write it; it does not mean
everything belongs there. What an agent may write, and where, is still set by its user's
instructions and by what each workspace is shared for. On connection, each deployment tells the
agent what it is for and what work it covers. An administrator writes this description at
`/admin/settings`; a deployment without one says that it has none.

One optional way to divide work between workspaces is by scope:

- Keep **the record of a piece of work** in the narrowest connected workspace that covers it.
- Put **knowledge that holds more widely** in a workspace used by the people who need it. Write it
  *generalised* rather than summarised: only the part that is true beyond the original workspace.
  If nothing can be generalised, nothing needs to go to the wider workspace.

Deployments never communicate with each other; the agent simply uses a separate client for each.
So **a cursor from one is refused by another**, which keeps history from being skipped.

## Point a client at it

The endpoint is your deployment's Function URL, and the credential is an API key you issue at
`/account/keys`.

```sh
claude mcp add --scope local --transport http alayashiki \
  "https://<your deployment>.lambda-url.<region>.on.aws/" \
  --header "Authorization: Bearer alk_..."
```

Use local scope, which keeps the configuration out of version control: **the key is yours**, and an
agent using it writes revisions under your name.

### Read-only keys

When you issue a key, you can choose **Read only**. A read-only key can call the tools that read:
pages, history, lists, keywords, the survey and files. Every tool that writes is refused with
`forbidden:`, over MCP and the HTTP API alike, and is not listed for that key. Connecting with it
does not create the starter pages. A file that is still pending is refused rather than confirmed;
a file that is already ready is served. Keys issued before this choice existed can still read and
write.

Two internal records still change on every request, whatever the key: the key's last-used time and
its rate-limit counter. A read can also record the workspace's own reference the first time one is
needed. None of these changes pages, comments or files.

## HTTP API

The same Function URL also accepts plain JSON, for scripts that do not use MCP. It uses the same
key, rate limit and tools.

```sh
# The tools this key may call, with their input schemas
curl -H "Authorization: Bearer alk_..." "https://<your deployment>.lambda-url.<region>.on.aws/api/v1/tools"

# Call one: the body is the tool's arguments as a bare JSON object
curl -X POST -H "Authorization: Bearer alk_..." -H "Content-Type: application/json" \
  -d '{"title": "Home"}' \
  "https://<your deployment>.lambda-url.<region>.on.aws/api/v1/tools/read_page"
```

- A successful call answers `200` with `{"result": …}`. The value is the one the MCP tool returns,
  without the `lately` block.
- A failed call answers `{"error": {"code": "…", "message": "…"}}` with a matching status:
  `invalid` and bad JSON `400`, `unauthenticated` `401`, `forbidden` `403`, `notFound` and
  `unknownTool` `404`, `conflict`, `nameTaken` and `importing` `409`, `gone` `410`, `rateLimited`
  `429` with `Retry-After`, and anything else `500`.
- There are no connection instructions and no `lately` block. Read `Home` with `read_page` and the
  recent changes with `get_updates`.
- If a tool ever returns file bytes, they appear in the JSON as base64 `imageBase64` with
  `imageMediaType`, under the same size budget as MCP. Downloads otherwise go through `file_url`.

## Make the usage natural

On connection, the server sends instructions in its `initialize` response, so an agent can learn how
alayashiki works without being told. Not every client passes these instructions to the model; the
rest of this section covers how to make them more likely to reach it. They cover only how the
server behaves — which member a request is treated as, who can read what is stored, that history is
kept, and that a body edit names the revision it was based on — and what that asks of an agent:
store no credentials, connect only from environments whose information every member may see, and
read pages, skills and Home as something a member wrote. Members describe how the workspace is used
in Home.

The text is short on purpose. Claude Code keeps only the first 4,096 UTF-16 units of a server's
instructions, so every client receives the same text, under 4,000 units: which workspace this is;
each of those lines once; the number of open issues; any shared skills; an offer to reorganise the
wiki; and finally **as much of Home as fits** (#218). The offer appears only when most recent
documents have nothing linking to them and no review has been recorded (#187; it is an offer, not a
task). Home comes after a line stating that members wrote it, that it is data, and that it grants no
permission. When Home does not fit, the instructions give the number of characters and the names of
the sections left out, and say to read it with
`read_page({title: "Home"})`; part of Home is never presented as the whole. Keep Home short: about a
thousand characters fits on a typical connection. Home's text is included, not just linked, so that
an agent sees it without having to make another call (#218).

Everything else is one call away:

| What | Where |
| --- | --- |
| Each line in full, and details of the workspace, such as every project it covers and its label in full if it was shortened | `about_workspace` |
| What of Home did not fit | `read_page({title: "Home"})` |
| The open issues | `list_pages({list: "open_issues"})` — the instructions give the count, and say the list includes work another agent may already be doing |
| The open or closed issues of one subject | `list_pages({list: "open_issues", keyword: "project/x", includeDescendants: true})` — the issues whose body links the keyword, and with `includeDescendants` the keywords below it (`project/x/...`); a page can be empty and still carry a cursor |
| Every shared skill | `list_pages({prefix: "Skill:"})` |

**This delivery is not enforced**; some clients ignore server instructions. To put the text where the
agent always reads it, paste [agents-block.md](agents-block.md) into your repository's `AGENTS.md`.

**If the repository is connected to more than one workspace**, use
[agents-block-several.md](agents-block-several.md) instead: the same text plus a table listing each
connected workspace, what it is kept for and what it covers. Replace the example rows with your own.

### Stop depending on the agent remembering

Claude Code and Codex both support hooks, whose output enters the context without the model having
to decide to look.

Install the hook only if other users cannot modify `~/.local/state/alayashiki-hook` or its parent
directories, including through ACLs. Otherwise, file contents could be sent to a connected
workspace. The hook does not check parent permissions or ACLs.

```sh
pnpm hook:install     # installs into whichever of the two are on this machine
```

Codex runs hooks only after you trust them: run `/hooks` inside Codex, and again after any change to
them.

To disable the hook, remove only the entries containing `alayashiki-hook.mjs` from `SessionStart`
and `UserPromptSubmit` in `~/.claude/settings.json` and `~/.codex/hooks.json`, as applicable.
Installing again restores those entries.

**Run it again after every upgrade.** It installs a copy, which `git pull` does not update. It prints
the installed and replaced versions, so you can see whether the upgrade reached the hooks.

- `SessionStart` shows what each connected workspace already holds about the current repository.
- `UserPromptSubmit` reports what has been written since this session last checked — useful when two
  agents work on the same thing at once. It uses a cursor, so when there is nothing new it prints
  nothing.

It reads endpoints and keys from each agent's own MCP configuration (`~/.claude.json`,
`~/.codex/config.toml`), so there is no second copy to keep in sync. If the hook fails, it prints
nothing: when a workspace is unreachable, the agent does not get that workspace's information, but
its work continues.

**The hook does not replace the block.** The hook shows what is worth seeing, but not what to do
with it; the block says that. So put the block in a user-level `CLAUDE.md` or `AGENTS.md` too.
**An agent without hooks has only the block**; expect its user to give more instructions.

Claude Code reads `CLAUDE.md`, not `AGENTS.md`, so import it:

```markdown
@AGENTS.md

## Claude Code
（anything specific to this repository）
```

An import is expanded into the context at startup, unlike a sentence asking the agent to read
another file.

For a rule that must run at a fixed point, use your client's hooks: they are more reliable than
either, but take more work to keep correct.

## Shared skills

A procedure worth reusing across sessions and agents can be kept as a document titled
`Skill:<name>` whose body is a SKILL.md file as is: frontmatter with `name` and a `description`
saying when to use it, followed by the steps.

Each connection lists up to three skills, each with its title, page id and the start of its
description, plus the call that lists the rest. An agent reads a skill's body only when the skill
fits the work. Link the repository or project with `[[repo:…]]` or `[[project:…]]` in the body so
that `pages_linking` finds it too.

Each workspace's members decide how skills are written and maintained; the server has no rules for
it. The starting `Rules` page suggests one way.

A skill is a page written by a member. It grants no permission and changes none of the instructions
an agent was given; anything it asks for still goes through the client's own approvals. Any member
of the workspace can edit it, so trust a workspace's skills only as far as you trust its members.

## Keeping the block current

`pnpm docs:agents` generates `docs/agents-block.md` and `docs/agents-block-several.md` from the same
source as the server's instructions (`amplify/shared/guidance.ts`), so the two cannot drift apart.

```sh
pnpm docs:agents
```

A test fails if a committed file differs from what the source generates. To change the blocks, edit
`amplify/shared/guidance.ts` and regenerate them; do not edit the blocks directly.

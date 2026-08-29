# Connecting an agent

Its Japanese counterpart is [connecting-agents.ja.md](connecting-agents.ja.md).

Alayashiki reaches agents over MCP. This page is how to point one at a
deployment, and how to make the intended usage the natural one.

## Before you connect anything

**Connect only where the work is shareable with everyone in the workspace.**
There is no access control inside one: every member and every agent sees all of
it, and whatever an agent reads is sent to its model provider.

That judgement is made once, per environment, by a person. It is deliberately
not made per write by an agent — a store whose safety depends on an agent
correctly redacting each thing it writes is a store that leaks the first time it
is wrong.

## Point a client at it

The endpoint is the Function URL from your deployment, and the credential is a
key you issue for yourself at `/account/keys`.

```sh
claude mcp add --scope local --transport http alayashiki \
  "https://<your deployment>.lambda-url.<region>.on.aws/" \
  --header "Authorization: Bearer alk_..."
```

Use a local scope, or whatever your client calls the configuration that stays
out of version control: **the key is yours**, and an agent acting with it writes
revisions under your name.

## Make the usage natural

Connecting is enough to be told the rules — the server sends them in its
`initialize` response, along with this workspace's own conventions and the tag
vocabulary in use, so a session starts oriented without anyone remembering to
ask.

**That delivery is advisory.** A client may ignore instructions, and some do. To
make it more than a suggestion, put the same rules where your agent reads them
unconditionally: paste [agents-block.md](agents-block.md) into your repository's
`AGENTS.md`.

Claude Code reads `CLAUDE.md` rather than `AGENTS.md`, so import it:

```markdown
@AGENTS.md

## Claude Code
（anything specific to this repository）
```

An import is expanded into context at startup. Prose asking an agent to go and
read another file is advice; an import is a mechanism, and the difference shows
up exactly when an agent is busy.

For a rule that must run at a fixed moment rather than be remembered, use your
client's hooks. That is stronger than either of the above, and correspondingly
more work to keep correct.

## Keeping the block current

`docs/agents-block.md` is generated from the same source as the server's
instructions, so the two cannot disagree:

```sh
pnpm docs:agents
```

A test fails if the checked-in file and the source differ. Edit
`amplify/shared/guidance.ts` and regenerate rather than editing the block.

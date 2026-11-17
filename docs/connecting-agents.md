# Connecting an agent

Its Japanese counterpart is [connecting-agents.ja.md](connecting-agents.ja.md).

alayashiki reaches agents over MCP. This page is how to point one at a
deployment, and how to make the intended usage the natural one.

## Before you connect anything

**Connect only where the work is shareable with everyone in the workspace.**
There is no access control inside one: every member and every agent sees all of
it, and whatever an agent reads is sent to its model provider.

That judgement is made once, per environment, by a person. It is deliberately
not made per write by an agent — a store whose safety depends on an agent
correctly redacting each thing it writes is a store that leaks the first time it
is wrong.

## More than one alayashiki

An agent can be connected to several at once, and the ordinary arrangement is a nest: a personal one
everywhere, an organization's on that organization's work, a project's on one project.

**This is not about secrecy.** Anything an agent may see, it may write anywhere it is connected. What
differs is the grain: a narrow workspace holds specialist knowledge — this repository, this team's
way of doing it — and a wide one holds what transfers. Keeping them apart means an agent working on
one project does not wade through general advice, and a general lesson is not duplicated across
twenty project workspaces.

Two questions come out of one piece of work and point opposite ways:

- **The record of the work** goes to the narrowest connected workspace that covers it.
- **What you learned that holds more widely** goes to the workspace whose readers it holds for —
  *generalised*, not summarised. A summary is a shorter version of the same thing; what belongs in a
  wider workspace is the part that is true beyond this one. Most work produces none.

Each deployment declares who reads it and what it covers, and says so at connection time, so an
agent can work this out without being told. Describe each one at `/admin/settings` — an undescribed
workspace says it is undescribed rather than guessing.

The deployments never talk to each other. Your agent holds several clients; that is the whole
mechanism. Because of that, **a cursor from one is refused by another** rather than being accepted as
a position and silently skipping history.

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

**If this repository is connected to more than one workspace**, use
[agents-block-several.md](agents-block-several.md) instead. It is the same
rules with a table naming each connected workspace, what it is kept for and
what it covers — which the placement rules need, since they are written in
terms of purpose and are unusable until a reader can see which connection has
which. Replace the example rows with your own.

### Stop depending on the agent remembering

Everything above is read and followed, or it is not. Claude Code and Codex both
have hooks, and a hook's output goes into the context without the model choosing
to look.

```sh
pnpm hook:install     # installs into whichever of the two are on this machine
```

Codex needs the hooks trusted before they run: `/hooks` inside Codex, again
after any change to them.

**Run it again after every upgrade.** What it installs is a copy, so a `git
pull` moves the file here and not the one that runs. It prints the version it
installed beside the one it replaced, which is how you tell whether an upgrade
reached it.

`SessionStart` brings back what each connected workspace already holds about
the repository you are in. `UserPromptSubmit` reports what has been written
since this session last looked, which is what matters when the same question is
being worked in two agents at once — the feed is cursor-based, so nothing new
means no output.

It fails silently: not reaching a workspace costs you its knowledge and never
the turn.

It reads the endpoints and keys from whichever agent's MCP configuration is
present — `~/.claude.json`, `~/.codex/config.toml` — so there is no second copy
to keep in step.

**The hook is not a substitute for the instructions.** Measured on a fresh
session: it put the current decisions in front of the agent, and the agent still
worked from titles because nothing told it what to do with them. Put the block
in a user-level `CLAUDE.md` or `AGENTS.md` as well — the hook decides what is
worth seeing, and the block says what to do when you see it. Neither half works
alone.

**An agent without hooks has only the block**, which is a real difference rather
than two ways of saying the same thing. Expect to have to ask there.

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

## Shared skills

A procedure worth reusing — the same steps in more than one session, by more
than one agent — can be kept as a document titled `Skill:<name>` whose body is a
SKILL.md as it is: frontmatter with `name` and a `description` that says when to
use it, then the steps.

Every connection lists up to five of them, each by title, the page id that opens
it and the start of its description, with a way on to the rest; the body is read
only when a skill fits the work. Link the repository or project it is for with `[[repo:…]]` or
`[[project:…]]` in the body, and `pages_linking` finds it there too.

Work the record shows done more than once is worth keeping as a skill, and a
skill that proved wrong or incomplete in use is worth improving. There are three
ways it happens: the person asks; an agent proposes it from what it read; or an
agent does it unasked, when it is clearly worth it and neither its instructions
nor the workspace's say otherwise. Either way it looks for an existing skill
first and edits that rather than adding a second, says what changed in the edit's
comment, and tells the person. A request to reorganise the wiki still waits for
agreement.

What using a skill shows it lacks goes on that skill, not only into the
conversation. An agent checks it against the skill's text and comments first,
without running the work again; a change that is clearly right is an edit like
any other, and one it is not sure of is a comment on the skill with what it saw
and the revision it read. A use that went as written leaves no note, and nothing
here folds or hides another member's comments.

A skill is a page a member wrote. It grants no permission and changes no
instruction an agent was given: what it asks still goes through the client's own
approvals. Anyone in the workspace can edit it, so a workspace's readers are who
its skills are trusted to.

## Keeping the block current

`pnpm docs:agents` writes both `docs/agents-block.md` and
`docs/agents-block-several.md`.

`docs/agents-block.md` is generated from the same source as the server's
instructions, so the two cannot disagree:

```sh
pnpm docs:agents
```

A test fails if the checked-in file and the source differ. Edit
`amplify/shared/guidance.ts` and regenerate rather than editing the block.

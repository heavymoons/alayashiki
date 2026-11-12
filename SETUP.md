# Setup

Bringing alayashiki up in your own AWS account, as its owner. Its Japanese counterpart is
[SETUP.ja.md](SETUP.ja.md). If you are working *on* alayashiki rather than running it, see
[DEVELOPMENT.md](DEVELOPMENT.md).

## What you need

- An AWS account with billing enabled.
- A GitHub account, for your own private copy of this repository.
- `git` and the GitHub CLI, for steps 1 and 2.

Members need nothing but a browser: they register and sign in on the deployed site.

Everything after step 2 is the Amplify console and a browser. If you would rather install nothing,
AWS CloudShell has both and already holds the credentials you signed in with.

## Deploy

**This is the method, not a placeholder.** A copy of this repository in your own account, and
Amplify pointed at it — that is the whole distribution, decided in
[#2](https://github.com/heavymoons/alayashiki/issues/2). There is no installer and none is planned:
every step below is either something the Amplify console already does better than a script could
(the IAM role, the CDK bootstrap) or a `git` command you can read. What a script would add is one
more thing to trust, and one more thing to break when AWS changes a console flow.

**If you are going to serve this from your own domain, decide the domain now**, before you start.
It has to be set inside the wizard in step 3, and it cannot be changed afterwards — the one step
here that is not reversible. "Serving from your own domain" below is the whole of that decision.

1. **Create an empty private repository** on GitHub — no README, no licence, nothing. It has to be
   one you have admin rights on: the Amplify GitHub App can only be installed on those.

   ```sh
   gh repo create <your-copy> --private        # or use the web UI
   ```

2. **Fill it by cloning this one and pushing.**

   ```sh
   git clone https://github.com/heavymoons/alayashiki.git
   cd alayashiki
   git remote rename origin upstream
   git remote add origin https://github.com/<you>/<your-copy>.git
   git push -u origin main
   ```

   `upstream` is set up here so that upgrading later is `git fetch upstream && git merge
   upstream/main && git push`.

   **Not GitHub's *Use this template*.** That makes a repository with no history, which leaves it
   with no ancestor in common with this one — and then upgrading is not a merge at all, but git
   refusing to combine unrelated histories. Cloning keeps the history, which is what makes every
   upgrade a fast-forward. A fork is no good either: a fork of a public repository cannot be made
   private.

3. **Amplify console → Create new app → GitHub**, and authorise it if you have not before. Pick your
   copy and the branch you want deployed.

   Connecting from the console is what creates the IAM service role and runs the CDK bootstrap for
   you. Doing it any other way means writing those by hand.

   **Do not finish the wizard yet.** Two things belong in it, and finishing it starts the first
   build.

   **a. Check the build settings it shows you.** The repository carries `amplify.yml`, so the console
   should display that rather than ask you to write one. It deploys the backend before building the
   site, which matters: the backend writes `amplify_outputs.json` and the site reads it at build
   time. If the console offers to write its own build spec instead, stop and say so — a site built
   before its backend points at nothing.

   The console also shows the framework it detected. There is nothing to change there.

   **b. Set the environment variables, under Advanced settings.** The first, if you will serve this
   from your own domain:

   ```text
   ALAYASHIKI_WEBAUTHN_RP_ID    alayashiki.example.com
   ```

   That is the domain passkeys are bound to — a bare domain, no scheme and no path, the one you will
   actually serve the site from. Leave it unset if you are staying on the `amplifyapp.com` address
   Amplify gives the branch; the backend works that out on its own.

   **It goes in this wizard.** Finishing it starts a build, that build creates the Cognito user
   pool, and the relying party is fixed from then on.

   The second is where this deployment tells you something has stopped:

   ```text
   ALAYASHIKI_ALARM_EMAIL       you@example.com
   ```

   Leave it unset and the alarms are still created — they go red in the CloudWatch console and
   nothing is mailed. See "Knowing when something has stopped". **This one is not a one-way
   decision** and can be set or changed at any later deploy; it is here because the wizard is where
   you are already typing a variable.

4. **Finish the wizard.** The first build starts, and takes longer than later ones: it bootstraps CDK
   in this account and region.

5. **Open the site** at the address Amplify gives the branch, and register — see "Claiming the
   workspace".

6. **Attach your domain**, if you have one, and wait for it to validate.

7. **Say what the workspace is for** at `/admin/settings`, and check what it reports about passkeys
   before adding one.

8. **Confirm the alarm subscription**, if you set `ALAYASHIKI_ALARM_EMAIL`. AWS mails that address
   a confirmation link once the first deploy creates the topic, and **until somebody opens it the
   subscription is `PendingConfirmation` and no alarm is ever delivered.** The deploy cannot do this
   for you — see "Knowing when something has stopped".

9. **Choose your language at `/account` first** (English or 日本語) if you want the workspace's
   starting pages in Japanese. They are written on the first agent connection, in the language the
   connecting member saved, and in English if they saved none — see "The starting pages, and their
   language".

   **Issue an API key** at `/account/keys`, point an MCP client at the Function URL shown there,
   **and call `read_page({title: "Home"})`.** Connecting is not the test — `tools/list` answers
   without reading a single table, and `initialize` says what it could not read rather than
   failing, so a client that connects tells you the key was accepted and little more. `Home` is
   one of the pages a workspace starts with, written on its first connection, and an answer with
   its body can only have come through the resolvers and the tables.

**Steps 5 and 9 are how you know it worked**, and there is nothing else to check. Registering
exercises Cognito, the sign-up triggers and the first write to DynamoDB; `read_page` answering
exercises the Function URL, the resolvers and the tables behind them. If both happened, the
deployment is good. If the site does not come up at all, the Amplify console's build log says why,
and it is almost always the build spec — see step 3a.

## Claiming the workspace

Open the deployed site and register. **The first account to register becomes this workspace's
administrator, and nobody else is auto-confirmed.** That is a conditional write rather than a check,
so two simultaneous first registrations cannot both win. If a first attempt fails midway the claim
lapses after five minutes and the next registration claims it normally — there is nothing to reset.

Passwords need six characters and nothing else — no required character classes. Six is Cognito's
own floor, not a choice made here. Length is what costs an attacker anything; composition rules
mostly produce one predictable substitution of a short word, written down somewhere.

### Passkeys and the domain they are bound to

A passkey is bound to a domain. On the Amplify default domain there is **nothing to configure**: the
backend works its own out from the build — `main.<appId>.amplifyapp.com` for a branch called `main`.
A local sandbox has no such domain and uses `localhost`, which is what a sandbox wants.

### Serving from your own domain — decide this before the first deploy

Passkeys are bound to a domain, and the domain is fixed when the user pool is created. It cannot be
changed afterwards, so it is settled before the first deploy.

**Decide the relying party first.** It is a domain, with no scheme and no path.

**Use the host the site is served from** — `alayashiki.example.com` — unless *this* deployment will
be served from more than one host under the same name. Then use the registrable parent,
`example.com`: a relying party may be the served host or a registrable suffix of it, never the other
way round, so the parent covers both while the host covers only itself. Widening it later is the
same one-way change as any other.

**Do not reach for the parent just because you run more than one alayashiki under it.** Two
deployments sharing a relying party means the browser offers each one's passkeys at the other, where
they cannot work — they belong to a different user pool. Credentials that are offered and then
refused are a worse failure than credentials that are not offered. Deployments under *different*
parents — `alayashiki.you.example` and `alayashiki.yourcompany.example` — never collide, and this
does not arise.

**Once you have decided, the deploy above already has this in the right order** — the variable goes
into the wizard at step 3b, and the build that step 4 starts is what creates the user pool with it.
Step 7 is where you check what it actually became, and it comes before adding any passkey on
purpose.

**On the Amplify default domain** the backend works the value out from the build, and there is
usually nothing to set. Usually, not always: Amplify's default subdomain comes from the branch's
*display name*, which starts out as the branch name and can be changed, while the build only
publishes the branch name. **So check `/admin/settings` before anybody registers a passkey.** While
there are no accounts, a wrong value costs a redeploy.

**Why a custom domain is not detected automatically:** it is attached after the first deploy,
attaching it does not rebuild the backend, and a branch can carry several — there is no moment at
which following it would be right. And a value that cannot be changed afterwards should be
somebody's decision, made once, not something that moves on its own.

**Add a passkey once you are in.** It is bound to this site's domain, so a copy of it is worth
nothing anywhere else, and signing in stops involving a password at all. Cognito requires a signed-in
session to register one, so the order is: register with a password, add a passkey, then use it.

Registering creates, in one transaction, the workspace and your `Member` row as `admin`.

## Say what this workspace is for

Go to **`/admin/settings`** and describe it. Until you do, agents connecting are told the workspace
has not been described and to treat it as the only one they are on — which is right for exactly as
long as it is the only one.

Three things, saved together:

- **Label** — a name for people. It appears as `alayashiki (your-label)` in an MCP client's own list,
  which is how you tell two connections apart on screen. It may change.
- **Who reads it** — a project, an organization, or you alone. This is not the same question as what
  it covers: a one-person company's organization workspace and a personal one both cover everything,
  and it is the readers that decide where a thing belongs.
- **Projects it covers** — bare names, one per line. Leave it empty to cover all work.

The label and each project name are one line: they are shown to every agent when it connects. Saving
refuses a line break, a tab or another control character anywhere in either, including at the start or
the end of the label; ordinary spaces around the label are trimmed. A value an earlier version stored
is kept as it is — exported and imported unchanged, so an old backup still restores — and is made safe
where it is shown: the label is folded onto one line, and if a project name cannot be shown on one line
exactly as it is, the projects are not shown at all and agents are told to ask a person before deciding
from them, until you save the project names again.

There is also a **ref**, generated once and never changed. That is what cursors and cross-workspace
references are stamped with, so renaming the label breaks nothing.

**A change takes effect on an agent's next connection.** Instructions are handed over when a session
connects and there is no way back into one that already has them.

If you are only ever going to run one alayashiki, describing it still costs a minute and makes the
instructions honest. If you run several, it is what makes them work together — see
[connecting agents](docs/connecting-agents.md).

## The starting pages, and their language

A new workspace starts with six pages that say how it is used: `Home`, the rules, what the server
decides, the two templates, and the guide to growing the contents
([#174](https://github.com/heavymoons/alayashiki/issues/174)). They come in **English** (`Home`,
`Rules`, `What the server decides`, `Template:issue`, `Template:subject`, `Growing the contents`)
and **Japanese** (`Home`, `規約`, `サーバが決めていること`, `Template:issue`, `Template:主題`,
`目次の育て方`).

- **Which one is decided once, when the first agent connects**: the language the connecting
  member saved at `/account`, or English if they saved none. A browser's language is not used —
  an MCP connection has no browser. So choose the language at `/account` before issuing the first
  key, if you want Japanese.
- **It is kept on the `Workspace` row as `seedLocale`**, before the first page is written, and an
  export of a workspace whose seeding is unfinished carries it in `workspace.json` — as archive
  version 4, which a deployment from before this version refuses rather than finishes in the other
  language. If seeding stops halfway, the next connection carries on in
  the same language, whoever it is — the six pages are never a mix of two.
- **Pages already there come first.** A seeding that stopped before the language was kept — any
  from before this version, which were all Japanese, or one imported from an archive that does not
  carry the language — is finished in the set its pages belong to: a title only one set has, or a
  `Home` that links one set's pages.
- **When it cannot tell without guessing, it makes nothing.** Pages from both sets, a kept language
  that disagrees with the pages there or is not `en` or `ja`, or no `Workspace` row: no page is
  made, the log says `seeds.locale_refused` and why, and every later connection says the same until
  a person finishes the pages by hand or sets `seedLocale` on the `Workspace` row to the right
  language.
- **Nothing is ever overwritten.** A page somebody wrote first under one of those titles is kept.
  A workspace that finished seeding before this existed is not asked which language it is in, and
  nothing in it changes. There is no switch to change the language later: the pages are the
  workspace's own once written, and changing them is editing them.
- **Members may read the screens in another language.** Each member's screens follow their own
  choice; the pages stay in the language they were written in. The new-page screen finds the
  document template under either `Template:subject` or `Template:主題`.

### In another language

There is no seed set for other languages. **Ask an agent to translate the pages**, once they are in
place, one page at a time, through `read_page` and `write_page`. Something like:

> Translate the pages `Rules`, `What the server decides`, `Template:issue`, `Template:subject`,
> `Growing the contents` and `Home` into <language>. Read each with `read_page` and write it back
> with `write_page`, passing the `currentRevisionId` you read as `expectedRevisionId`. Keep the
> meaning exactly; do not add, drop or soften a rule. Keep unchanged: anything in backticks or code
> blocks, tool and field names (`read_page`, `expectedRevisionId`, …), the keyword prefixes
> `repo:`, `url:`, `project:`, `topic:`, issue references like `#12`, numbers and sizes, and the
> titles `Home`, `Template:issue` and `Template:subject` (the server and the screens read those by
> title). If you rename any other page, change every `[[link]]` to it in the same pass and leave a
> redirect page under the old title whose body is only `→ [[the new title]]`. In a template,
> translate what is inside the box (the fenced block) but keep the box, and keep the words "copy
> what is in the box below" as they are, with your translation beside them. Put a one-line summary
> of each change in `comment`.

Then check it yourself. **Nothing verifies a translation** — not the server, and not the agent
that made it. `What the server decides` describes what the server does; a sentence there that says
something different is wrong whatever the rules say. `page_history` keeps the original revision of
every page, so a translation can be compared with it, and taken back by writing the old body again.
One detail: the new-page screen takes a template's box only after the words "copy what is in the
box below" (or `下の枠の中を写して`). That is why the request keeps them; without them a new page
starts from the whole template rather than from its box.

## Admitting someone else

Everyone after the first registers the same way and is told their account is waiting. They **cannot
sign in at all** until an admin approves them: they receive no token, so there is no path where a
gap in an authorization rule lets them through. No mail is sent and there is no code to enter —
approval happens inside the workspace.

An admin approves them at **`/admin/members`**, which lists everyone waiting. Approval creates their
`Member` row as `member`, and is recorded in `/admin/audit` with who approved whom and when.

**The address shown in that waiting list is unverified, and the person chose it themselves.**
Anyone can register as a colleague you are about to invite, and because the address becomes the
username, the real colleague then cannot register with it. Before approving, confirm the person's
identity through a channel you already trust — in person, a call, a chat account you know is theirs;
the screen marks the address as unverified and asks you to confirm before it approves. This is a
stopgap: alayashiki does not verify the address (see *Email verification is deliberately off*
below). A real fix, an invitation flow or proof of ownership before approval, is tracked in
[#114](https://github.com/heavymoons/alayashiki/issues/114).

The same page promotes, demotes and bans. The last administrator cannot be demoted or banned — the
count is checked inside the same transaction that changes the role, so two admins cannot demote each
other simultaneously and leave the workspace with none.

**Each member may set a display name at `/account`**, and every other member then sees it on the
pages and the history in place of "member" and the head of their id. It is the one thing about a
member that every other member can read; the address, the role and whether somebody is banned stay
on `/admin/members`. A banned member's name still shows on what they wrote. Agents see ids, as
before.

Membership is the only boundary the system has. Inside a workspace there is no access control:
every member and every agent sees all of the workspace's data, and history is what makes that
acceptable — nothing can be edited away without leaving a revision behind.

## Content that should never have been stored

Nothing can be edited away: a revision is never withdrawn, and a deleted page leaves a tombstone
with its revisions intact. **Pages have no purge yet**
([#86](https://github.com/heavymoons/alayashiki/issues/86)); the purge of files from before the
wiki went with them ([#159](https://github.com/heavymoons/alayashiki/issues/159)).

**A credential that reaches alayashiki is one to rotate, not one to delete.** By the time anybody
notices a pasted key, agents have retrieved it, model providers have received it, and it is sitting
in session transcripts this deployment has never touched. Destroying the copy here would not end
its having been shared.

**Files on a page cannot be deleted yet** (#163). Nothing in the app removes a `PageFile` row or the
bytes under `files/` in the bucket, deleting the page included, and no lifecycle rule reaches that
prefix. A file that must go has to be removed from the bucket by hand, by somebody with access to the
account — and, as with anything here, it has been downloadable by every member and their agents
until then. Download URLs last five minutes and upload URLs fifteen, and neither is ever stored.

**`/admin/audit` still lists every purge that was carried out before**, beside the membership
changes: who asked, when, which object, and the job that carried it out. Nothing deletes a row from
that list, and the function that reads it holds no permission to write one.

## Email verification is deliberately off

Cognito has no auto-verified attributes. If it mailed a confirmation code, anyone who registered
could confirm themselves and walk straight past the approval above.

The cost is real and worth knowing: an approved member's address starts out unverified, and
**password reset does not work for an unverified address**. The front page offers to verify an
address once you are signed in, and that is the way out of it.

An admin can also set a password directly, for somebody already locked out:

```sh
POOL_ID=$(aws cognito-idp list-user-pools --max-results 60 \
  --query "UserPools[?starts_with(Name, 'amplify')].Id" --output text)

aws cognito-idp admin-set-user-password \
  --user-pool-id "$POOL_ID" --username teammate@example.com --password 'An0therPassw0rd!' --permanent
```

## Knowing when something has stopped

Three CloudWatch alarms watch the hourly sweep — `reconcile`, the function that catches up the
keyword rows a page's writer left behind and checks the keyword tallies against those rows. It is
the only thing in this deployment that runs on its own, and the only one whose failure nobody is
sitting in front of.

- **`ReconcileInvocationFailed`** — the function itself failed: a bad deploy, a missing permission,
  an error before the handler ran. Nothing inside the function can report this, because the function
  did not get that far.
- **`ReconcilePassFailed`** — one of the sweep's two passes failed and was contained. The other
  ran, and the failure is in the `reconcile.pass_failed` log line with the pass's name and the
  error. **This is the alarm that matters most**, and it exists because of the thing that makes the
  sweep resilient: a pass that fails no longer ends the invocation, so Lambda reports no error and
  nothing else would ever say so.
- **`ReconcileNotRunning`** — no `reconcile.finished` line in three hours, on a function scheduled
  hourly. The schedule rule disabled, the function throttled to nothing, the trigger lost in a
  deploy. It is the one failure that produces no signal of its own, so it is detected by the absence
  of one.

**Set `ALAYASHIKI_ALARM_EMAIL` and the alarms are mailed to that address.** Without it the alarms
are still created and still go red; there is simply no destination, so nobody is told without
looking. It is one address, and an SNS topic — point it at a group or a forwarding address if more
than one person should see it.

**A deploy does not finish this.** SNS mails a confirmation link to the address and the subscription
stays `PendingConfirmation` until somebody opens it, so a deployment can sit for months with an
alarm it believes it can deliver and cannot. Check it:

```sh
aws sns list-subscriptions --query \
  'Subscriptions[?Protocol==`email`].{Endpoint:Endpoint,Arn:SubscriptionArn}'
```

A `SubscriptionArn` reading `PendingConfirmation` is the link nobody clicked. Changing the address
later is the same thing again: a new variable, a deploy, and a new confirmation to open.

**Logs are kept for a month.** Every function in this deployment, not only the sweep — a log group
with no retention keeps everything for ever, and what that costs grows for as long as the deployment
exists while being nobody's problem on the day it starts. A month is well past the point at which
anybody is still asking about one invocation. It is one constant in
`amplify/shared/logging.ts`, so it is one decision rather than fifteen.

## Upgrading

There is no upgrade command. There does not need to be one:

```sh
git remote add upstream https://github.com/heavymoons/alayashiki.git   # once
git fetch upstream
git merge upstream/main        # or a tag
git push                       # Amplify builds it
pnpm hook:install              # the hook is a copy; this is what updates it
```

**The last line is not optional, and it is not only this machine's.** `pnpm hook:install` copies
the hook into `~/.claude` and `~/.codex/hooks`, a `git pull` reaches neither copy, and those copies
live on the machine of everybody who works here — not only on the one that deploys. It prints the
version it installed beside the one it replaced, so an upgrade that did not take is visible rather
than silent. Running it again is safe: it replaces its own entries rather than adding a second set.

**The hook changed with the move onto pages, and an old copy does not break.** Version 4 asks for
the open issues and the pages linking the repository you are in (`list_pages`, `pages_linking`,
`get_updates`). A copy of version 3 or earlier still asks for `orient`, `find_context` and the old
`get_updates`; the server answers the first two as unknown tools and the third in a shape that
copy does not read, so it prints a line or two of "… could not be read" and lets the session go
on. Run `pnpm hook:install` on every
machine and the line goes away.

**A new seed page reaches only a workspace seeded after it** ([#169](https://github.com/heavymoons/alayashiki/issues/169)).
Seeding puts the starting pages in place once, and never writes into a workspace that has finished
it, nor over a page somebody already has — so an upgrade never rewrites your `Home`. A workspace
started before `目次の育て方` existed (the guide to keeping `Home` a short table of contents and
growing index pages under it) does not get it, nor the `Home` that lists it. To take it up, by hand
or by asking an agent:

1. Create a document titled `目次の育て方` with the body of `amplify/shared/seeds/toc-guide.ts` — or,
   in English, `Growing the contents` with that of `amplify/shared/seeds/en/toc-guide.ts` — and
   change it to suit the workspace if you like.
2. Read `Home`, and add one line pointing at it in whatever list `Home` keeps — writing against the
   revision you read, so a change somebody else made in between is not lost.

Nothing else depends on it. The template change that came with it (`Template:主題` asking for a
source, the date it was checked and whether it was confirmed) is the same: take it up by editing
your own `Template:主題`, or leave it.

### Upgrading to the page model

From the release that moves the MCP tools onto pages (#127), **what was stored in the object model
is no longer reachable from MCP.** The notes, tasks, findings, work logs and files written before it
stay in their tables and on the web screens, but no tool reads them: an agent sees the pages, and
only the pages.

**There is no way to carry the old data across.** Nothing converts a note into a document or a task
into an issue. If something in the old data is still needed, read it and write it again as a page.

**The release after that removes the old screens and operations**
([#159](https://github.com/heavymoons/alayashiki/issues/159)): `/notes`, `/tasks`, `/files`,
`/search` and `/guides` go, and so do the object fields of the API, the `artifacts` and
`backfill-blobs` functions and the sweep's passes over the old bytes and tasks. **Read what you
still need on those screens before you upgrade past it.** The tables stay in the schema, and their
rows stay where they are, until the next release; the bucket and its bytes under `committed/`,
`content/`, `pending/` and `ephemeral/` stay too.

**The release after that deletes the old tables, and it cannot be undone.** Thirteen models leave
the schema — `Object`, `ObjectRevision`, `TaskFacet`, `FileFacet`, `Artifact`, `ObjectBlob`,
`ObjectTag`, `FindingCurrent`, `TagPair`, `TagStat`, `BackfillState`, `SweepCursor` and
`CleanupJob` — and deploying it deletes their tables with every row in them: they carry no deletion
protection and no point-in-time recovery, and no export carries them. **Take out whatever you still
want from them before you deploy it.** The other fourteen tables are not touched, and neither is
the bucket: its bytes under `committed/`, `content/`, `pending/` and `ephemeral/` stay until
somebody who has looked at them removes them.

**Rewrite the old tool names wherever an agent reads them.** A `CLAUDE.md` or an `AGENTS.md` that
says to call `find_context`, `record_finding`, `capture` or any of the other old tools now sends an
agent to a call that answers "unknown tool". The block `pnpm docs:agents` writes is the current
version of those rules; paste it over the old one, and change any hand-written instruction that
names an old tool.

Upgrading is `git pull upstream <tag>` followed by a push, and it is always a fast-forward:
no owner-specific value is ever tracked in the repository, so there is nothing of yours for an
upstream change to collide with. Your configuration lives in deploy-time arguments, in
infrastructure settings, and in the admin UI — never in a tracked file.

**Bootstrap does not run again.** A completed claim matches neither branch of the claim condition,
so an upgrade cannot produce a second admin.

## Removing it

Delete the app in the Amplify console. That takes the backend stack with it, and everything in it —
the workspace, its history, the accounts. **There is no undo**, so take out whatever is worth keeping
before you do it.

**A personal workspace can be written out whole.** `export-workspace` copies it into the bucket —
every page, deleted ones too, with its whole revision history and its whole thread, the names, and the
issue counter — `aws s3 sync` brings that archive to your own disk, and `pnpm export:verify` checks it
there without AWS credentials or a network call. The same archive reads back into a new deployment
with `import-workspace`, which is how a workspace changes account rather than ends. **Import into the
new deployment before its seed pages are put in place** (`seedPages`): a seeded deployment is not
empty, and an import is refused. The files on pages come along, bytes and all, except one whose
bytes were never uploaded. A file whose bytes have gone from the bucket stops the export, naming it,
unless you tell it to finish without (`acceptMissingFiles`) — and then `pnpm export:verify` calls the
archive incomplete and exits `3`. The steps, and what does not come along with it — the members, the API
keys — are in [DEVELOPMENT.md](DEVELOPMENT.md#taking-a-workspace-out-and-bringing-it-back).

**An archive from before the wiki cannot be read back.** Format version 1 carried objects, tasks and
files, and a deployment that keeps pages refuses it by name. If you want that copy, take it with the
exporter you have now, before you upgrade.

**Do it before you delete the app.** The archive is written into the bucket this app owns, so once
the stack is gone there is nothing left to export from.

**The bucket stays.** It is configured to outlive the app, so deleting the app does not take an
archive left under `exports/` with it, the page files under `files/`, or the file bytes and long
bodies of the model from before the wiki. The rows go, so this is not an undo: a workspace comes back because somebody exported it,
not because the bucket is still there. What it prevents is deleting the app and finding the archive
deleted too.

Two things follow. The bucket keeps costing storage until you empty and remove it yourself. And
deploying the same app and branch again may ask for a bucket name that is now taken — rename or
remove the one left behind first.

There is no teardown command and none is planned, for the same reason there is no deploy script:
deleting the app is one action in the console and it takes the backend with it.
A sandbox is removed with `pnpm sandbox:delete` — see [DEVELOPMENT.md](DEVELOPMENT.md).

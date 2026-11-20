# Setup

**English** · [日本語](SETUP.ja.md)

How an owner brings alayashiki up in their own AWS account. To work *on* alayashiki instead, see
[DEVELOPMENT.md](DEVELOPMENT.md).

## What you need

- An AWS account with billing enabled.
- A GitHub account, for your own private copy of this repository.
- `git` and the GitHub CLI, for steps 1 and 2.

After step 2 you need only the Amplify console and a browser. AWS CloudShell has both tools and your
signed-in credentials, if you would rather install nothing. Members need only a browser.

## Deploy

There is no installer, and none is planned
([#2](https://github.com/heavymoons/alayashiki/issues/2)): you copy this repository into your own
account and point Amplify at it.

**If you will serve it from your own domain, decide the domain before you start.** Set the passkey
relying party ID in step 3; it cannot be changed after the user pool is created. Attach the domain
in step 6. See "Serving from your own domain".

1. **Create an empty private repository** on GitHub — no README, no licence. You need admin rights on
   it, because the Amplify GitHub App can only be installed on such repositories.

   ```sh
   gh repo create <your-copy> --private        # or use the web UI
   ```

2. **Clone this repository and push it to your copy.**

   ```sh
   git clone https://github.com/heavymoons/alayashiki.git
   cd alayashiki
   git remote rename origin upstream
   git remote add origin https://github.com/<you>/<your-copy>.git
   git push -u origin main
   ```

   Do not use GitHub's *Use this template*: it drops the history, and later upgrades fail as
   unrelated histories. A fork cannot be made private.

3. **Amplify console → Create new app → GitHub**, authorise it if needed, and pick your copy and the
   branch to deploy. Connecting from the console creates the IAM service role and runs the CDK
   bootstrap for you.

   **Do not finish the wizard yet** — finishing it starts the first build.

   **a. Check the build settings.** The console should show the repository's `amplify.yml`, which
   deploys the backend before building the site (the site reads `amplify_outputs.json` at build
   time). If the console offers its own build spec instead, stop: the site would point at nothing.
   Leave the detected framework as it is.

   **b. Set environment variables under Advanced settings.**

   ```text
   ALAYASHIKI_WEBAUTHN_RP_ID    alayashiki.example.com
   ```

   Only if you serve from your own domain: the bare domain (no scheme or path) that passkeys are
   bound to. **It must be set here** — the first build creates the Cognito user pool and fixes it.
   Leave it unset on the `amplifyapp.com` address; the backend works it out.

   ```text
   ALAYASHIKI_ALARM_EMAIL       you@example.com
   ```

   Where alarms are mailed. Without it the alarms are still created but mail nobody. This one can be
   set or changed at any later deploy. See "Knowing when something has stopped".

4. **Finish the wizard.** The first build is slower because it bootstraps CDK in this account and
   region.

5. **Open the site** at the address Amplify gives the branch, and register — see "Claiming the
   workspace".

6. **Attach your domain**, if you have one, and wait for it to validate.

7. **Describe the workspace** at `/admin/settings`, and check the passkey domain it reports before
   anyone adds a passkey.

8. **Confirm the alarm subscription**, if you set `ALAYASHIKI_ALARM_EMAIL`. AWS mails a confirmation
   link after the first deploy; **until it is opened, no alarm is delivered.**

9. **If you want the starting pages in Japanese, choose 日本語 at `/account` first** — see "The
   starting pages, and their language".

   Then **issue an API key** at `/account/keys`, point an MCP client at the Function URL shown there,
   **and call `read_page({title: "Home"})`.** A successful connection proves little: `tools/list`
   and `initialize` answer without reading the tables. Getting Home's body back proves the resolvers
   and tables work.

**Steps 5 and 9 are the whole check.** Registering exercises Cognito, the sign-up triggers and
DynamoDB; `read_page` exercises the Function URL, the resolvers and the tables. If the site does not
come up, the Amplify build log says why — almost always the build spec (step 3a).

## Claiming the workspace

Open the deployed site and register. **The first account to register becomes the administrator; no
one after it is auto-confirmed.** The claim is a conditional write, so two simultaneous registrations
cannot both win. If the first attempt fails midway, the claim lapses after five minutes and the next
registration claims it — there is nothing to reset.

Passwords need at least six characters. There are no character-class requirements.

Registering creates the workspace and your `Member` row as `admin` in one transaction.

### Passkeys and the domain they are bound to

A passkey is bound to a domain. On the Amplify default domain there is **nothing to configure**: the
backend derives it from the build (`main.<appId>.amplifyapp.com` for a branch called `main`). A local
sandbox uses `localhost`.

**Check `/admin/settings` before anyone registers a passkey.** Amplify's default subdomain comes from
the branch's *display name*, which can differ from the branch name the build sees. While there are no
accounts, a wrong value costs only a redeploy.

**Add a passkey once you are signed in.** Cognito requires a signed-in session to register one, so:
register with a password, add a passkey, then sign in with it.

### Serving from your own domain — decide this before the first deploy

The relying party (a domain, with no scheme or path) is fixed when the user pool is created and
cannot be changed afterwards. Set it as `ALAYASHIKI_WEBAUTHN_RP_ID` in step 3b, and confirm it in
step 7 before adding any passkey.

- **Use the host the site is served from**, e.g. `alayashiki.example.com`.
- Use the registrable parent (`example.com`) only if *this one* deployment is served from several
  hosts under it. A relying party may be the host or a registrable suffix of it, not the reverse.
- **Do not use the parent just because you run several alayashiki under it.** Deployments sharing a
  relying party have their passkeys offered at each other, where they fail. Deployments under
  different parents never collide.

A custom domain is not detected automatically: it is attached after the first deploy, attaching it
does not rebuild the backend, and a branch can have several.

## Say what this workspace is for

At **`/admin/settings`**, describe the workspace. Until you do, connecting agents are told it is
undescribed and to treat it as their only one.

Three fields, saved together:

- **Label** — a name for people, shown as `alayashiki (your-label)` in an MCP client's list. It may
  change.
- **Who reads it** — a project, an organization, or you alone. This decides where a thing belongs; it
  is a separate question from what the workspace covers.
- **Projects it covers** — bare names, one per line. Empty means all work.

The label and each project name must be one line. Saving refuses line breaks, tabs and other control
characters anywhere in them; ordinary spaces around the label are trimmed. Values stored by an earlier
version are kept unchanged (so old backups still restore) and made safe when shown: the label is
folded onto one line, and if a project name cannot be shown on one line as it is, no projects are
shown and agents are told to ask a person, until you save the project names again.

The workspace also has a **ref**, generated once and never changed, which cursors and cross-workspace
references use — renaming the label breaks nothing.

**Changes take effect on an agent's next connection.** If you run several alayashiki, the description
is what lets them work together — see [connecting agents](docs/connecting-agents.md).

## The starting pages, and their language

A new workspace starts with six pages ([#174](https://github.com/heavymoons/alayashiki/issues/174)),
in **English** (`Home`, `Rules`, `What the server decides`, `Template:issue`, `Template:subject`,
`Growing the contents`) or **Japanese** (`Home`, `規約`, `サーバが決めていること`, `Template:issue`,
`Template:主題`, `目次の育て方`).

- **The language is decided once, when the first agent connects**: the language the connecting
  member saved at `/account`, or English if none. The browser's language is not used. To get
  Japanese, choose it at `/account` before issuing the first key.
- **It is stored as `seedLocale` on the `Workspace` row** before the first page is written. An
  export of a workspace whose seeding is unfinished carries it in `workspace.json` (archive version
  4, which older deployments refuse). If seeding stops halfway, the next connection continues in the
  same language, whoever connects — the six pages are never mixed.
- **Existing pages take precedence.** A seeding that stopped before the language was stored (any from
  before this version, which were all Japanese, or one imported from an archive without it) is
  finished in the set its pages belong to: a title only one set has, or a `Home` linking one set's
  pages.
- **When it cannot tell without guessing, it makes nothing** — pages from both sets, a stored
  language that disagrees with the pages or is not `en`/`ja`, or no `Workspace` row. The log says
  `seeds.locale_refused` and why, on every connection, until a person finishes the pages by hand or
  sets `seedLocale` correctly.
- **Nothing is overwritten.** A page someone already wrote under one of these titles is kept. A
  workspace that finished seeding before this existed is left as it is. There is no switch to change
  the language later; edit the pages instead.
- **Each member's screens follow their own language**; pages stay in the language they were written
  in. The new-page screen finds the document template as either `Template:subject` or `Template:主題`.

### In another language

There are no other seed sets. **Ask an agent to translate the pages** once they are in place, for
example:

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

**Then check it yourself; nothing verifies a translation.** In particular, `What the server decides`
must still describe what the server does. `page_history` keeps every original, so you can compare
and restore. The phrase "copy what is in the box below" (or `下の枠の中を写して`) must stay: the
new-page screen takes only the box after it, and without it a new page starts from the whole
template.

## Admitting someone else

Everyone after the first registers the same way and waits for approval. **They cannot sign in at all
until an admin approves them** — they receive no token. No mail or code is involved.

An admin approves them at **`/admin/members`**. Approval creates their `Member` row as `member` and
is recorded in `/admin/audit`.

**The address in the waiting list is unverified and self-chosen.** Anyone can register as a colleague
you are about to invite, and since the address is the username, the real colleague then cannot
register with it. Confirm identity through a channel you already trust before approving; the screen
asks you to. A real fix (invitations or proof of ownership) is tracked in
[#114](https://github.com/heavymoons/alayashiki/issues/114).

The same page promotes, demotes and bans. The last administrator cannot be demoted or banned; the
check runs in the same transaction as the change, so two admins cannot demote each other at once.

**Members may set a display name at `/account`.** Other members see it on pages and history instead
of "member" and the head of the id. It is the only member detail every member can read; address, role
and ban status stay on `/admin/members`. A banned member's name still shows on what they wrote. Agents
see ids.

Membership is the only boundary. Inside a workspace every member and agent sees everything, and
history ensures nothing can be removed without a trace.

## Content that should never have been stored

A revision is never withdrawn, and a deleted page keeps its revisions. **Pages have no purge yet**
([#86](https://github.com/heavymoons/alayashiki/issues/86)); the purge for pre-wiki files was removed
with them ([#159](https://github.com/heavymoons/alayashiki/issues/159)).

**Rotate any credential that reaches alayashiki.** By the time it is noticed, agents, model providers
and session transcripts already hold copies; deleting this one would not undo that.

**Files on a page cannot be deleted yet** (#163). Nothing in the app removes a `PageFile` row or the
bytes under `files/` in the bucket — not even deleting the page — and no lifecycle rule covers that
prefix. Someone with account access must remove such a file from the bucket by hand; until then every
member and agent can download it. Download URLs last five minutes, upload URLs fifteen, and neither
is stored.

**`/admin/audit` still lists every purge carried out before**, beside membership changes: who, when,
which object, and the job. Nothing deletes a row from it, and its reader cannot write.

## Email verification is deliberately off

Cognito has no auto-verified attributes; if it mailed confirmation codes, registrants could confirm
themselves and bypass approval.

As a result an approved member's address starts unverified, and **password reset does not work for an
unverified address**. The front page offers verification once signed in. An admin can also set a
password directly for someone locked out:

```sh
POOL_ID=$(aws cognito-idp list-user-pools --max-results 60 \
  --query "UserPools[?starts_with(Name, 'amplify')].Id" --output text)

aws cognito-idp admin-set-user-password \
  --user-pool-id "$POOL_ID" --username teammate@example.com --password 'An0therPassw0rd!' --permanent
```

## Knowing when something has stopped

Three CloudWatch alarms watch `reconcile`, the hourly sweep that catches up keyword rows left behind
by page writes and checks keyword tallies against them. It is the only thing here that runs on its
own.

- **`ReconcileInvocationFailed`** — the function itself failed (bad deploy, missing permission, error
  before the handler ran).
- **`ReconcilePassFailed`** — one of the sweep's two passes failed and was contained; the other ran.
  Details are in the `reconcile.pass_failed` log line. **This matters most**: a contained failure
  raises no Lambda error, so nothing else reports it.
- **`ReconcileNotRunning`** — no `reconcile.finished` line in three hours (schedule disabled,
  throttling, trigger lost in a deploy).

**With `ALAYASHIKI_ALARM_EMAIL` set, alarms are mailed there** through an SNS topic; use a group or
forwarding address for several people. Without it the alarms still go red in the console, but no one
is told.

**The subscription stays `PendingConfirmation` until someone opens the confirmation link**, and until
then no alarm is delivered. Check it:

```sh
aws sns list-subscriptions --query \
  'Subscriptions[?Protocol==`email`].{Endpoint:Endpoint,Arn:SubscriptionArn}'
```

Changing the address later needs the same again: update the variable, deploy, confirm.

**Logs of every function are kept for one month**, set by one constant in
`amplify/shared/logging.ts`.

## Upgrading

```sh
git remote add upstream https://github.com/heavymoons/alayashiki.git   # only if you have no upstream yet
git fetch upstream
git merge upstream/main        # or a tag
git push                       # Amplify builds it
pnpm hook:install              # the hook is a copy; this updates it
```

The merge is always a fast-forward: nothing owner-specific is tracked in the repository. Your
configuration lives in deploy-time variables, infrastructure settings and the admin UI. Bootstrap
does not run again, so an upgrade cannot create a second admin.

**Run `pnpm hook:install` on every machine that uses the hook**, not only the one that deploys. It
copies the hook into `~/.claude` and `~/.codex/hooks`, which `git pull` does not reach. It prints the
installed and replaced versions, and is safe to rerun.

**Old hooks do not break.** Version 4 calls `list_pages`, `pages_linking` and `get_updates`. Version 3
or earlier still calls `orient`, `find_context` and the old `get_updates`; it prints "… could not be
read" and the session continues. Reinstalling removes the message.

**New seed pages reach only workspaces seeded after them**
([#169](https://github.com/heavymoons/alayashiki/issues/169)); an upgrade never rewrites your `Home`
or any existing page. A workspace started before `目次の育て方` (the guide to keeping `Home` a short
table of contents with index pages under it) does not get it. To add it, by hand or via an agent:

1. Create a document `目次の育て方` with the body of `amplify/shared/seeds/toc-guide.ts` — or, in
   English, `Growing the contents` from `amplify/shared/seeds/en/toc-guide.ts` — adapted as you like.
2. Read `Home` and add a line pointing to it, writing against the revision you read.

Nothing depends on it. The accompanying `Template:主題` change (asking for a source, the date checked
and whether it was confirmed) is likewise optional.

### Upgrading to the page model

From the release that moves the MCP tools onto pages (#127), **data in the old object model is no
longer reachable from MCP.** Notes, tasks, findings, work logs and files written before it stay in
their tables and on the web screens, but agents see only pages. **Nothing converts the old data**;
read what you need and write it again as pages.

- **The next release removes the old screens and operations**
  ([#159](https://github.com/heavymoons/alayashiki/issues/159)): `/notes`, `/tasks`, `/files`,
  `/search`, `/guides`, the object fields of the API, the `artifacts` and `backfill-blobs`
  functions, and the sweep's passes over old bytes and tasks. **Read what you need on those screens
  before upgrading past it.** The tables and their rows stay until the following release.
- **The release after that deletes the old tables, irreversibly.** Thirteen models leave the schema —
  `Object`, `ObjectRevision`, `TaskFacet`, `FileFacet`, `Artifact`, `ObjectBlob`, `ObjectTag`,
  `FindingCurrent`, `TagPair`, `TagStat`, `BackfillState`, `SweepCursor` and `CleanupJob` — and their
  tables are deleted with every row: no deletion protection, no point-in-time recovery, no export.
  **Take out what you want before deploying it.** The other fourteen tables are untouched.
- In both, the bucket and its bytes under `committed/`, `content/`, `pending/` and `ephemeral/` stay
  until someone removes them.

**Replace old tool names wherever agents read them.** A `CLAUDE.md` or `AGENTS.md` that names
`find_context`, `record_finding`, `capture` or another old tool now sends agents to "unknown tool".
Paste the current block from `pnpm docs:agents` over the old one, and fix hand-written instructions.

## Removing it

Delete the app in the Amplify console. That removes the backend stack and everything in it — the
workspace, its history, the accounts. **There is no undo.**

**Export first.** `export-workspace` writes the whole workspace into the bucket — every page
(deleted ones too) with its full revision history and thread, the names, and the issue counter. `aws
s3 sync` copies the archive to your disk, and `pnpm export:verify` checks it offline. The archive
can be read into a new deployment with `import-workspace`, **before that deployment's seed pages are
placed** (`seedPages`); a seeded deployment refuses an import.

Page files come along with their bytes, except ones never uploaded. A file whose bytes are missing
from the bucket stops the export, naming it, unless you pass `acceptMissingFiles` — then `pnpm
export:verify` reports the archive incomplete and exits `3`. Members and API keys do not come along.
The steps are in [DEVELOPMENT.md](DEVELOPMENT.md#taking-a-workspace-out-and-bringing-it-back).

**Pre-wiki archives (format version 1) cannot be read back**; a current deployment refuses them by
name. If you want such a copy, take it with your current exporter before upgrading.

**The archive lives in the app's bucket, so export before deleting the app.** The bucket is kept when
the app is deleted, along with archives under `exports/`, page files under `files/`, and pre-wiki
bytes and long bodies. The rows are still gone; the bucket only keeps a deleted app from taking your
archive with it. It keeps costing storage until you empty and remove it, and redeploying the same app
and branch may need its name — rename or remove it first.

A sandbox is removed with `pnpm sandbox:delete` — see [DEVELOPMENT.md](DEVELOPMENT.md).

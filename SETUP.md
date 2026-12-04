# Setup

**English** · [日本語](SETUP.ja.md)

This guide is for the owner: the person who deploys alayashiki into their own AWS account. To work
*on* alayashiki itself, see [DEVELOPMENT.md](DEVELOPMENT.md).

## What you need

- An AWS account with billing enabled.
- A GitHub account, to hold your own private copy of this repository.
- `git` and the GitHub CLI, for steps 1 and 2.

After step 2 you need only the Amplify console and a browser. If you would rather install nothing,
AWS CloudShell has both tools and is already signed in with your credentials. Members need only a
browser.

**Limit AWS account access to people you trust.** Administrators can access stored data directly.
A principal granted IAM access to the data API, or holding the MCP function's role, can act as any
active member in permitted operations that accept an actor. Restrict who can grant IAM access too.
This also applies to roles that other AWS accounts or CI systems can assume.

## Deploy

There is no installer, and none is planned
([#2](https://github.com/heavymoons/alayashiki/issues/2)): you copy this repository into your own
GitHub account and connect Amplify to the copy.

**If you will serve it from your own domain, choose the domain before you start.** You set the
passkey relying party ID in step 3, and it cannot be changed once the user pool exists. You add
the domain itself to Amplify in step 6. See "Serving from your own domain".

1. **Create an empty private repository** on GitHub, with no README and no licence. You need admin
   rights on it, because the Amplify GitHub App can only be installed on repositories you administer.

   ```sh
   gh repo create <your-copy> --private        # or use the web UI
   ```

2. **Choose a published release and push that version to your copy.** The example uses
   `v0.1.0`, the first Technical Preview. Find available versions on the
   [Releases page](https://github.com/heavymoons/alayashiki/releases).

   ```sh
   alayashiki_release=v0.1.0
   git clone --branch "$alayashiki_release" https://github.com/heavymoons/alayashiki.git &&
   cd alayashiki &&
   git switch -c main &&
   git remote rename origin upstream &&
   git remote add origin "https://github.com/<you>/<your-copy>.git" &&
   git push --atomic -u origin main "refs/tags/${alayashiki_release}"
   ```

   Your copy's `main` branch now points to the selected release. Choose this branch in Amplify.

   Do not use GitHub's *Use this template*: it drops the history, so later upgrades fail with
   "unrelated histories". A fork cannot be made private.

3. **In the Amplify console, choose Create new app → GitHub**, authorise it if asked, and pick your
   copy and the branch to deploy. When you connect from the console, Amplify creates the IAM service
   role and runs the CDK bootstrap.

   **Do not finish the wizard yet**: finishing it starts the first build.

   **a. Check the build settings.** The console should show the repository's `amplify.yml`, which
   deploys the backend before building the site (the site reads `amplify_outputs.json` at build
   time). If the console offers its own build spec instead, stop: with that spec the site would have
   no backend to connect to. Leave the detected framework as it is.

   **b. Set environment variables under Advanced settings.**

   ```text
   ALAYASHIKI_WEBAUTHN_RP_ID    alayashiki.example.com
   ```

   Set this only if you serve from your own domain. It is the bare domain (no scheme or path) that
   passkeys are bound to. **It must be set here**: the first build creates the Cognito user pool and
   fixes the value. On the `amplifyapp.com` address, leave it unset; the backend determines it.

   ```text
   ALAYASHIKI_ALARM_EMAIL       you@example.com
   ```

   The address alarms are mailed to. Without it the alarms are still created, but no email is sent.
   You can set or change this one at any later deploy. See "Knowing when something has stopped".

4. **Finish the wizard.** The first build takes longer because it bootstraps CDK in this account and
   region.

5. **Open the site** at the address Amplify assigns to the branch, and register. See "Claiming the
   workspace".

6. **Add your domain** to Amplify, if you have one, and wait for it to be validated.

7. **Describe the workspace** at `/admin/settings`, and check the passkey domain shown there before
   anyone adds a passkey.

8. **Confirm the alarm subscription**, if you set `ALAYASHIKI_ALARM_EMAIL`. AWS mails a confirmation
   link after the first deploy; **until someone opens it, no alarm is delivered.**

9. **Connect your first AI agent over MCP.** If you want the starting pages in Japanese, first
   save 日本語 at `/account`.

   Then **issue an API key** at `/account/keys`, connect an MCP client to the Function URL shown
   there, **and call `read_page({title: "Home"})`.** Connecting successfully proves little, because
   `tools/list` and `initialize` answer without reading the tables. Getting Home's body back shows
   that the resolvers and tables work.

**Steps 5 and 9 are all the checking you need.** Registering shows that Cognito, its mail
and DynamoDB work; `read_page` shows that the Function URL, the resolvers and the tables work. If the site does
not come up, the Amplify build log says why. The cause is almost always the build spec (step 3a).

## Claiming the workspace

Open the deployed site and register. Cognito mails a confirmation code to the address; enter it, and
you are signed in. **The first person to confirm their address and sign in becomes the
administrator.** Signing in creates the workspace and your `Member` row, with the role `admin`. The
claim is conditional, so if two people get there at the same moment only one of them becomes the
administrator. Everyone after that waits for approval.

Passwords need at least six characters, with no rules about character types.

**Cognito's built-in email sending has a low daily limit.** It is meant for a handful of
registrations and password resets, not for a large team. A code that does not arrive can be sent
again from the confirmation screen. The user pool can be set to send through Amazon SES instead.

### Passkeys and the domain they are bound to

A passkey is bound to a domain. On the Amplify default domain there is **nothing to configure**: the
backend derives the domain from the build (`main.<appId>.amplifyapp.com` for a branch called
`main`). A local sandbox uses `localhost`.

**Check `/admin/settings` before anyone registers a passkey.** Amplify's default subdomain comes from
the branch's *display name*, which can differ from the branch name the build sees. While no accounts
exist, a wrong value can be fixed with a redeploy.

**Add a passkey after you sign in.** Cognito only lets a signed-in session register a passkey, so the
order is: register with a password, add a passkey, then sign in with the passkey from then on.

### Serving from your own domain — decide this before the first deploy

The relying party (a domain, with no scheme or path) is fixed when the user pool is created and
cannot be changed afterwards. Set it as `ALAYASHIKI_WEBAUTHN_RP_ID` in step 3b, and confirm it in
step 7 before anyone adds a passkey.

- **Use the host the site is served from**, e.g. `alayashiki.example.com`.
- Use the registrable parent domain (`example.com`) only if *this one* deployment is served from
  several hosts under it. A relying party may be the host itself or a registrable suffix of it, not
  the other way round.
- **Do not use the parent just because you run several alayashiki under it.** When deployments share
  a relying party, browsers offer each one's passkeys on the others, and signing in with them fails. Deployments
  under different parents never collide.

The backend cannot detect a custom domain on its own: you add it after the first deploy,
adding it does not rebuild the backend, and a branch can have several.

## Say what this workspace is for

Describe the workspace at **`/admin/settings`**. Until you do, alayashiki tells connecting agents
that it has no description and that they should treat it as their only workspace.

There are three fields, saved together:

- **Label** — a name for people, shown as `alayashiki (your-label)` in an MCP client's list. You can
  change it.
- **Who reads it** — a project, an organization, or only you. Agents use this to decide where to write
  something; it is a separate setting from which work the workspace covers.
- **Projects it covers** — project names only, one per line. Leave it empty to cover all work.

The label and each project name must fit on one line. Saving rejects line breaks, tabs and other
control characters anywhere in them, and trims ordinary spaces around the label. Values stored by an
earlier version are kept as they are (so old backups still restore) and made safe when shown: the
label is folded onto one line, and if any project name cannot be shown on one line as it is, no
projects are shown and agents are told to ask a person, until an admin saves the project names
again.

The workspace also has a **ref**, generated once and never changed, which cursors and references
between workspaces use. Renaming the label breaks nothing.

**Changes take effect the next time an agent connects.** If you run several alayashiki, agents use
this description to decide which one to use for what. See [connecting agents](docs/connecting-agents.md).

## The starting pages, and their language

A new workspace gets a Home, guides, templates, and two indexes with one sample page in each.
In English, Home links to `Projects` and `Notes`, which link to `Projects/Sample project` and
`Notes/Sample note`. In Japanese, the equivalent titles are `プロジェクト`, `メモ`,
`プロジェクト/サンプルプロジェクト`, and `メモ/サンプルメモ`. Adapt or remove the samples as needed.

- **The language is decided once, when the first agent connects.** It is the language the connecting
  member saved at `/account`, or English if they saved none. The browser's language is not used. To
  get Japanese, choose it at `/account` before issuing the first key.
- **It is stored as `seedLocale` on the `Workspace` row** before the first page is written. If a
  workspace is exported before seeding finishes, `workspace.json` includes it (archive version 4,
  which older deployments refuse). If seeding stops halfway, the next connection continues in the
  same language, whoever makes it.
- **Existing pages take precedence.** If seeding stopped before the language was stored (any seeding
  from before this version, which was always Japanese, or a workspace imported from an archive
  without it), the rest are created in the same set as the existing pages, judged by a title only one
  set has, or by a `Home` that links to one set's pages.
- **When it cannot tell without guessing, it creates nothing.** That happens when there are pages from
  both sets, when the stored language disagrees with the pages or is not `en`/`ja`, or when there is
  no `Workspace` row. The log records `seeds.locale_refused` and the reason on every connection,
  until a person finishes the pages by hand or sets `seedLocale` correctly.
- **Nothing is overwritten.** A page someone has already written under one of these titles is kept.
  A workspace that finished seeding before this behaviour existed is left as it is. There is no
  setting to change the language later; edit the pages instead.
- **Each member's screens follow their own language**, while pages stay in the language they were
  written in. The new-page screen finds the document template under either `Template:subject` or
  `Template:主題`.

### In another language

There are no starting pages in other languages. Once the pages exist, **ask an agent to translate
them**, for example:

> Translate the pages `Rules`, `What the server decides`, `Template:issue`, `Template:subject`,
> `Growing the contents`, `Home`, the Projects and Notes indexes, and their sample pages into
> <language>. When translating a parent title, use that title as the prefix of its child page and
> update the links between them. Read each page with `read_page` and write it back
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

**Then check the result yourself; nothing verifies a translation.** In particular, `What the server
decides` must still describe what the server actually does. `page_history` keeps every original, so
you can compare and restore. The phrase "copy what is in the box below" (or `下の枠の中を写して`) must
stay: the new-page screen takes only the box after it, and without it a new page starts with the
whole template.

## Admitting someone else

Everyone after the first person registers the same way: they enter the code mailed to them, and can
then sign in. **Until an admin approves them they have no membership and reach nothing** — no pages,
no API keys.

An admin approves them at **`/admin/members`**. It lists people who have confirmed their address and
are not members yet, and shows whether each address is verified. **Only a verified address can be
approved.** At approval the server checks again that the account is confirmed and that the address
is verified and is still the one shown, then creates their `Member` row with the role `member` and
records it in `/admin/audit`.

**A verified address shows only that the person receives mail there, not who they are.** An address
that merely looks like a colleague's verifies just as easily. Before approving, confirm the person's
identity through a channel you already trust; the screen reminds you to.

**Registering with someone else's address is still possible** (a Cognito limitation). Without the
code, that account is never confirmed, never listed and cannot be approved. But while it exists, the
real owner cannot register with that address. Cognito does not remove unconfirmed accounts on its
own, so someone with access to the AWS account has to delete it, in the Cognito console or with
`aws cognito-idp admin-delete-user` ([#114](https://github.com/heavymoons/alayashiki/issues/114)).

**People who registered before codes were mailed** do one of two things. If their account was never
confirmed, signing in takes them to the code screen: they choose "Send the code again" and enter
it. If it was confirmed without a verified address, they appear in the list as not verified; once
signed in, they verify their address from the front page, and then they can be approved.

On the same page an admin can promote, demote and ban members. The last administrator cannot be
demoted or banned; the check runs in the same transaction as the change, so two admins cannot demote
each other at the same time.

**Members can set a display name at `/account`.** Other members see it on pages and in history,
instead of "member" followed by the start of the id. It is the only member detail every member can
read; address, role and ban status appear only on `/admin/members`. A banned member's name still
shows on what they wrote. Agents see ids.

Membership is the only access boundary. Inside a workspace every member and agent sees everything, and the
history means nothing can be removed without leaving a trace.

## Content that should never have been stored

A deleted page keeps its revisions, and hiding a comment keeps its text. An admin can redact chosen
past revisions and comments, purge a file, or purge a whole deleted page (all below); the purge for
pre-wiki files was removed along with those files
([#159](https://github.com/heavymoons/alayashiki/issues/159)).

**An admin can redact past revisions and comments**
([#231](https://github.com/heavymoons/alayashiki/issues/231)), from a page's history screen in the
web app or with the MCP tool `redact_page_history`, up to 25 at a time. A redacted revision loses its
title and body, and a redacted comment its body; each keeps who wrote it and when, and who redacted
it and when. It cannot be undone in the app. **The current revision cannot be redacted**: edit the
page first so its body and title no longer hold the text, then redact the revisions that did.
Status changes are not redacted, since they hold no text.

Redaction removes the text from those records only, and **is not a guarantee that the text is gone
everywhere**. It does not reach:

- copies in the current body or title, in later revisions, or in other comments and pages;
- the names of keywords the text linked to, which stay in the keyword table. A redaction keeps no
  record of what it removed, so a later purge of the page cannot find a name only the redacted text
  linked (below);
- exports already taken and archives already downloaded;
- DynamoDB point-in-time recovery, which keeps earlier states of the tables for up to 35 days;
- logs, and agents and their model providers that read it before;
- files on the page, which are purged on their own, one at a time (below).

The app's own reads stop returning the removed text as soon as the redaction succeeds, even while an
index is still catching up. The page also moves up the change feed (`get_updates`), but that is a
notice, not a guarantee: the feed is ordered by time, so a reader can still miss it when writers'
clocks disagree or the feed's index is behind. To be sure, read the page's history again.

**Rotate any credential that was written into alayashiki**: revoke it and replace it with a new one. By the
time anyone notices, agents, model providers and session transcripts already hold copies, and
deleting the copy here would not undo that.

**An admin can purge a file on a page, one file at a time**
([#231](https://github.com/heavymoons/alayashiki/issues/231)), with "Purge" in the page's file list
or with the MCP tool `purge_file`. Deleting the page does not remove its files, and no lifecycle rule
covers `files/`; this is the only way the app removes a file's bytes. What it does:

- Once it starts, a request for a download link made after that is refused (one already under way
  may still return a link; see below), and an export started afterwards leaves it out.
- Every stored version of the file's bytes in this deployment's bucket is deleted by its exact
  version id, including versions or delete markers somebody left there by hand. An empty
  placeholder is left as the only version, so nothing can be put at that key again: an upload link
  handed out before is refused, and the bucket refuses any write under `files/` that is not
  conditional.
- The file stays in the page's list with no name, marked as purged, with who added it and who
  purged it and when. `/admin/audit` records the purge, without the file's name.

It cannot be undone, and it is refused while an export or an import holds the workspace (an export
holds it until its archive is deleted). Once it starts, a request for a download link made after
that is refused. A purge that stops part-way says so; running it again finishes it. It does **not**
reach:

- a download already under way, a download link issued before the purge began, or one returned by a
  request that was already under way when it began: a link lasts five minutes, and fetches the bytes
  until the empty placeholder replaces them — normally moments after the purge starts, but not until
  it is run again if it stopped before that;
- copies already passed on: downloaded files, archives already exported and downloaded, agents and
  their model providers;
- DynamoDB point-in-time recovery, which keeps the file's earlier record, its name included, for up
  to 35 days;
- anyone who can change the bucket policy, and the AWS account's administrators;
- when AWS physically erases deleted versions from its storage, which AWS does not document.

Download URLs expire after five minutes and upload URLs after fifteen, and neither is stored.

**An admin can purge a whole page, once it has been deleted**
([#231](https://github.com/heavymoons/alayashiki/issues/231)), with "Purge this deleted page" on the
page's history screen or with the MCP tool `purge_page`. A live page is refused: delete it first.
What it does:

- From the moment it starts, the page's history and its old revisions are refused to every reader
  (`gone:`), nothing can be written to it, and an export started afterwards writes it emptied.
- Every revision loses its title and body, every comment its text, and every file on the page is
  purged as above. Who wrote each and when stays, and status changes stay. The page's own title
  goes, from the page and from the change feed (`get_updates` shows the deleted page with an empty
  title).
- The page's own keyword names — its title and every `[[link]]` of its revisions not yet redacted —
  are removed where a strong check of the links finds no page linking them and no document has that
  title. Those still in use are kept: the answer says how many
  (`keywordsKept`) and names up to 25 pages that link them (`linkedFrom`), which are other people's
  text — edit or redact them if they must go too. No other keyword name is touched.
- `/admin/audit` records the purge, without the page's title.

It cannot be undone in the app, and it is refused while an export or an import holds the workspace.
A purge that stops part-way — out of time on a long history, or because a keyword's count has not
settled yet (the hourly recount settles it) — says so and leaves the page unreadable; running it
again goes on from where it stopped. Page ids and issue numbers are never reused; a deleted
document's title is already free for a new page, and the purge does not reserve it. It does **not**
reach:

- reads and downloads already under way when it starts, and download links issued before;
- copies already passed on: what people, agents and their model providers already read, and
  archives exported and downloaded before — **an archive taken before the purge brings everything
  back if it is imported, so delete old archives**;
- DynamoDB point-in-time recovery, which keeps the tables' earlier state — titles, bodies, comments,
  file names and keyword names — for up to 35 days; restoring a table to a time before the purge
  brings the text back;
- CloudWatch logs already written, kept for a month: before this purge existed, a refusal could quote
  a title it was sent, and the keyword sweep logged keyword names. Only logs from now on leave them
  out;
- keyword names other pages still link, and plain-text mentions in other pages, which are not links
  and are not found. A kept name's row stays after those pages stop linking it (with a count of
  zero it is no longer listed, but the name is still in the table);
- names linked only by revisions that were redacted before the page's purge, by any version: their
  text is gone, and a redaction deliberately keeps no record of what it removed, so those names can
  no longer be read from the page and the purge cannot find them. Their rows stay in the keyword
  table counting no link — not listed or shown anywhere in the app, but the name is in the table
  (and in point-in-time recovery). Removing them would need knowing them. Redact a page before
  purging it only if you accept that; otherwise purge it without redacting first, and its links are
  read from its revisions;
- a name of the page whose count is wrong upward (it counts a link no page has): the purge stops
  with `conflict:` and keeps the name, to be removed by a later call once the hourly recount has
  corrected the count;
- copies in DynamoDB's indexes until they catch up, a moment later (the app's readers refuse the
  page meanwhile);
- anyone who can change the bucket policy, and the AWS account's administrators;
- when AWS physically erases deleted data, which AWS does not document.

**Recovering from a purge made by mistake** is possible only outside the app: an AWS administrator
restores the tables from point-in-time recovery to a new table, as of a time before the purge, and
copies the rows back by hand; or a pre-purge archive is imported into an empty deployment and the page
read from there. File bytes are not in point-in-time recovery and come back only from an archive or a
copy somebody kept.

**`/admin/audit` still lists every purge carried out in the past**, alongside membership changes:
who, when, which object, and which job. Redactions are recorded there too. Nothing deletes a row
from it, and the function that reads it cannot write.

## Forgotten passwords

Entering the code mailed at registration verifies the address, so **"I have forgotten my password" on
the sign-in screen works for it**: Cognito mails a code to reset the password. It does not work for
an unverified address; a member whose address is not verified can verify it from the front page
while signed in. An admin can also set a password directly for someone who is locked out:

```sh
POOL_ID=$(aws cognito-idp list-user-pools --max-results 60 \
  --query "UserPools[?starts_with(Name, 'amplify')].Id" --output text)

aws cognito-idp admin-set-user-password \
  --user-pool-id "$POOL_ID" --username teammate@example.com --password 'An0therPassw0rd!' --permanent
```

## Knowing when something has stopped

Three CloudWatch alarms watch `reconcile`, the hourly sweep that brings each page's keyword rows
up to its current revision and checks the keyword counts against them. It is the only part of alayashiki
that runs on its own.

- **`ReconcileInvocationFailed`** — the function itself failed (a bad deploy, a missing permission,
  or an error before the handler ran).
- **`ReconcilePassFailed`** — one of the sweep's two passes failed and the function handled the
  error; the other still ran. Details are in the `reconcile.pass_failed` log line. **This is the one
  that matters most**: a handled failure raises no Lambda error, so nothing else reports it.
- **`ReconcileNotRunning`** — no `reconcile.finished` line for three hours (the schedule was
  disabled, the function was throttled, or a deploy lost the trigger).

**If `ALAYASHIKI_ALARM_EMAIL` is set, alarms are mailed to it** through an SNS topic; to reach
several people, use a group or forwarding address. Without it the alarms still go into alarm
state in the console, but no one is notified.

**The subscription stays `PendingConfirmation` until someone opens the confirmation link**, and no
alarm is delivered until then. To check it:

```sh
aws sns list-subscriptions --query \
  'Subscriptions[?Protocol==`email`].{Endpoint:Endpoint,Arn:SubscriptionArn}'
```

Changing the address later takes the same steps: update the variable, deploy, and confirm.

**Logs from every function are kept for one month**, set by a single constant in
`amplify/shared/logging.ts`.

## Upgrading

Choose a newer version from [Releases](https://github.com/heavymoons/alayashiki/releases) and read
its release notes for any migration steps. In your deployment checkout, replace `v0.1.0` below
with the tag you chose. If your deployment uses a branch other than `main`, use that branch in
both commands that name it.

If your clone does not have an `upstream` remote yet, add it with
`git remote add upstream https://github.com/heavymoons/alayashiki.git`.

```sh
alayashiki_release=v0.1.0
alayashiki_release_ref="refs/tags/${alayashiki_release}"
git switch main &&
git fetch --no-tags upstream "${alayashiki_release_ref}:${alayashiki_release_ref}" &&
git merge --ff-only "$alayashiki_release_ref" &&
test "$(git rev-parse HEAD)" = "$(git rev-parse "${alayashiki_release_ref}^{commit}")" &&
git push --atomic origin main "$alayashiki_release_ref"
```

This pushes the selected release only when the branch can fast-forward to its exact commit. If the
branch is ahead of the tag, Git may say `Already up to date` and the command stops before pushing.
If that happens or you have your own commits, review the difference before upgrading.
After the push, check that Amplify deploys the commit shown on the release. Your configuration is
stored in deploy-time variables, infrastructure settings and the admin screens. Bootstrap does not
run again, so an upgrade cannot create a second admin.

After deploying, **run `pnpm hook:install` separately on every machine that uses the hook**, using
a checkout of the version you just deployed. It
copies the hook into `~/.claude` and `~/.codex/hooks`, which `git pull` does not update. It prints
the installed and replaced versions, and is safe to rerun. From version 5 the hook keeps each
session's place in `~/.local/state/alayashiki-hook` (mode 0700) instead of the shared temporary
directory, which other users on the machine could tamper with; a session already running starts
again from "no cursor yet" once, and the old `/tmp/alayashiki-hook` is left alone and can be deleted.
This narrows the risk rather than removing it: the hook checks only that directory's owner and mode,
so a home or `~/.local` that others can write, or an ACL (such as on macOS) granting them access,
still lets them tamper with it. Where the system offers no owner check or `O_NOFOLLOW` (Windows), the
hook keeps no state and says "no writable cursor".

Keep the state directory and its parents private from other users, including through ACLs. If another
user can change them, the prompt hook can be tricked into sending content from your files to a
connected workspace. Disable the alayashiki hook in that environment. The hook does not verify
parent permissions or ACLs.

**Old hooks do not break.** Version 4 calls `list_pages`, `pages_linking` and `get_updates`. Version 3
or earlier still calls `orient`, `find_context` and the old `get_updates`; it prints "… could not be
read" and the session continues. Reinstalling removes the message.

**New starting pages are created only in workspaces seeded after they were added**
([#169](https://github.com/heavymoons/alayashiki/issues/169)); an upgrade never rewrites your `Home`
or any existing page. A workspace started before `目次の育て方` existed (the guide to keeping `Home` a
short table of contents, with index pages under it) does not have it. To add it, yourself or through
an agent:

1. Create a document `目次の育て方` with the body of `amplify/shared/seeds/toc-guide.ts` — or, in
   English, `Growing the contents` from `amplify/shared/seeds/en/toc-guide.ts` — adapted as you like.
2. Read `Home` and add a line linking to `目次の育て方`, writing against the revision you read.

Nothing depends on it. The `Template:主題` change that came with it (asking for a source, the date
checked and whether it was confirmed) is likewise optional.

**To see what new workspaces start with now, open `/starter`** (in the menu, "Starter pages"). It shows
each starting page of the version you deployed, in English or Japanese (`/starter?lang=en`,
`/starter?lang=ja`; it opens in your own language), drawn as a page and as Markdown to copy. It reads
only the text bundled with the app and writes nothing; the same text is in `amplify/shared/seeds/`
(Japanese) and `amplify/shared/seeds/en/` (English). To adopt any of it, compare it with your own
page, copy what fits, and edit your page against the revision you read — or ask an agent to propose
the change and edit only what you agree to. An agent reads the same sample with the read-only MCP tool
`starter_pages`: without a title it lists each language's titles with a line on each, and with one it
returns that page's Markdown. It says the sample is an example that this workspace's own pages take
precedence over, and it changes no page.

What changed, and when:

- [#270](https://github.com/heavymoons/alayashiki/issues/270): `Home` gives one example of where
  working notes go — as comments on the subject's document, or, when there is no subject yet, on a
  notes page such as `Notes:<topic>` (`メモ:<主題>`) kept out of the contents — to be folded into the
  document later. `Growing the contents` (`目次の育て方`) has a new section, "Work notes" (`作業メモ`),
  on where notes go, folding them in during a review (`resolvesComments` on `write_page`, making a
  finished notes page inactive rather than deleting it), and how older material stays reachable.
  Both are examples to adapt; nothing on the server reads them.

### Upgrading to the page model

The page model replaced the old object model. MCP no longer reads old objects (#127), and the old
screens, operations and tables have been removed ([#159](https://github.com/heavymoons/alayashiki/issues/159)).
**Deploying the current version over a deployment from before #159 deletes its old tables and rows,**
even if it already uses pages. The app does not convert, protect or export those tables. Before
upgrading, take out anything you need using the old screens if available, or back up the tables in
AWS. The removed models are `Object`, `ObjectRevision`, `TaskFacet`, `FileFacet`, `Artifact`,
`ObjectBlob`, `ObjectTag`, `FindingCurrent`, `TagPair`, `TagStat`, `BackfillState`, `SweepCursor`
and `CleanupJob`. Bytes in the bucket
under `committed/`, `content/`, `pending/` and `ephemeral/` remain until removed separately.

**Replace old tool names in every file agents read.** A `CLAUDE.md` or `AGENTS.md` that names
`find_context`, `record_finding`, `capture` or another old tool now leads agents to an "unknown tool"
error. Paste the current block from `pnpm docs:agents` over the old one, and fix any hand-written
instructions.

## Removing it

Delete the app in the Amplify console. That removes the backend stack and everything in it: the
workspace, its history and the accounts. **There is no undo.**

**Export first.** `export-workspace` writes the whole workspace into the bucket: every page (deleted
ones too) with its full revision history and thread, the names, and the issue counter. `aws s3 sync`
copies the archive to your disk, and `pnpm export:verify` checks it offline. The archive can be imported
into a new deployment with `import-workspace`, **before that deployment's starting pages are
created** (`seedPages`); a deployment that already has them refuses an import.

Page files are included with their bytes, except ones that were never uploaded. If a file's bytes are
missing from the bucket, the export stops and names the file, unless you pass `acceptMissingFiles`;
then `pnpm export:verify` reports the archive as incomplete and exits with `3`. Members and API keys
are not included. The steps are in
[DEVELOPMENT.md](DEVELOPMENT.md#taking-a-workspace-out-and-bringing-it-back).

**Pre-wiki archives (format version 1) cannot be imported**; a current deployment refuses them and
says why. If you want such a copy, take it with your current exporter before upgrading.

**The archive is stored in the app's bucket, so export before deleting the app.** The bucket is kept
when the app is deleted, along with archives under `exports/`, page files under `files/`, and pre-wiki
bytes and long bodies. The rows are still deleted; the bucket is kept only so that deleting the
app does not delete your archive too. The bucket keeps costing storage until you empty and remove it, and
redeploying the same app and branch may need the same bucket name, so rename or remove it first.

A sandbox is removed with `pnpm sandbox:delete`; see [DEVELOPMENT.md](DEVELOPMENT.md).

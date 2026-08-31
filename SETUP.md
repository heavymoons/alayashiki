# Setup

Bringing Alayashiki up in your own AWS account, as its owner. Its Japanese counterpart is
[SETUP.ja.md](SETUP.ja.md). If you are working *on* Alayashiki rather than running it, see
[DEVELOPMENT.md](DEVELOPMENT.md).

> **Status.** The deploy command described below does not exist yet — it waits on
> [#2](https://github.com/heavymoons/alayashiki/issues/2), which settles how Alayashiki is
> distributed. Neither does the web UI, so the sign-up and approval steps here are run with the AWS
> CLI. Until the deploy command lands, the only way to stand a deployment up is the sandbox in
> [DEVELOPMENT.md](DEVELOPMENT.md). Everything below about claiming the workspace and admitting
> members is implemented and applies to any deployment.

## What you need

- An AWS account with billing enabled.
- A GitHub account, for your own private copy of this repository.

Members need nothing but a browser: they register and sign in on the deployed site.

Nothing needs to be installed on your machine. AWS CloudShell is the documented route: it is a
browser terminal inside the AWS console, the credentials you signed in with are already present,
and there is no `aws configure` step at all.

## Deploy

There is no deploy script yet — the one described in
[Distribution](https://github.com/heavymoons/alayashiki/wiki/Distribution) and tracked in
[#1](https://github.com/heavymoons/alayashiki/issues/1) section 5 will automate exactly what follows.
Until then, this is the whole of it, done by hand. It works; it is just not one command.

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

   **The app has to be a static site, not a Next.js server, and Amplify will get this wrong.** It
   sees Next.js in the repository and hosts it as SSR — a fair guess about the framework and the
   wrong one here, because `next.config.ts` sets `output: 'export'`: the build produces plain files
   in `out/` and no server at all. The console has no setting for this, so **expect the first
   deployment to fail** and fix it afterwards.

   It is recorded in two places, and fixing only one leaves it broken:

   ```sh
   aws amplify get-app --app-id <appId> --query 'app.platform' --output text            # want: WEB
   aws amplify list-branches --app-id <appId> --query 'branches[].framework' --output text  # want: Web

   aws amplify update-app    --app-id <appId> --platform WEB
   aws amplify update-branch --app-id <appId> --branch-name main --framework "Web"
   ```

   Then redeploy — from the console, or:

   ```sh
   aws amplify start-job --app-id <appId> --branch-name main --job-type RELEASE
   ```

   Until then, **the build succeeds and the deployment fails** with `CustomerError: Can't find
   required-server-files.json in build output directory`, a file only an SSR build produces.

   **Nothing else is wrong when this happens**, and there is nothing to recreate: the failure is in
   the deployment step, after the backend has been built and deployed. Your environment variable, the
   user pool and its relying party are already correct.

   **b. Set the environment variable, under Advanced settings**, if you will serve this from your own
   domain:

   ```text
   ALAYASHIKI_WEBAUTHN_RP_ID    alayashiki.example.com
   ```

   That is the domain passkeys are bound to — a bare domain, no scheme and no path, the one you will
   actually serve the site from. Leave it unset if you are staying on the `amplifyapp.com` address
   Amplify gives the branch; the backend works that out on its own.

   **It has to be here, in this wizard.** Finishing the wizard starts a build, that build creates the
   Cognito user pool, and the relying party is fixed from that moment: setting the variable
   afterwards makes the *next* deploy fail, with recreating the pool — and losing every account — as
   the only way forward. See "Serving from your own domain" below.

4. **Finish the wizard and wait for the build.** The first one is slower than the rest: it bootstraps
   CDK in this account and region.

   **If you have already finished the wizard without the variable**, and nobody has registered an
   account yet, delete the app and start this step again. Right now that costs nothing. It stops
   being free the moment there are accounts.

5. **Open the site** at the address Amplify gives the branch, and register — see "Claiming the
   workspace".

6. **Attach your domain**, if you have one, and wait for it to validate.

7. **Say what the workspace is for** at `/admin/settings`, and check what it reports about passkeys
   before adding one.

8. **Issue an API key** at `/account/keys` and point an MCP client at the Function URL shown there.

**If the build succeeds and the deployment fails** with `Can't find required-server-files.json`, the
app is on the SSR platform — see step 3a.

**If a build fails**, the console shows the frontend log; a backend failure is in CloudFormation.
Find the nested stack that failed and read its events, not the parent's — the parent only says which
child failed. `DEVELOPMENT.md` has the command.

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

Passkeys work on a custom domain. **What does not work is switching to one afterwards**, and the
reason is worse than losing passkeys:

```text
[CFNUpdateNotSupportedError] User pool attributes cannot be changed after a
                             user pool has been created.
Resolution: remove `defineAuth` from your backend, deploy, then add it back.
            Note that this will delete any users stored in your UserPool.
```

That is the observed result of changing `ALAYASHIKI_WEBAUTHN_RP_ID` on a deployment that already
exists — the deploy fails, and the only way forward deletes every account. **Set it before the first
deploy or not at all.**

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

**If you have already deployed without it**, the fix is to recreate the user pool, which deletes
every account. On day one, with only your own account and no data, that costs nothing — do it now
rather than later. Delete the app's backend stack, set the variable, and deploy again. **Once other
people have signed up, this stops being cheap**, which is why it comes first.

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

Registering creates, in one transaction, the workspace, your `Member` row as `admin`, and the root
directory — its `Object`, its first `ObjectRevision` and its `FileFacet`.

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

There is also a **ref**, generated once and never changed. That is what cursors and cross-workspace
references are stamped with, so renaming the label breaks nothing.

**A change takes effect on an agent's next connection.** Instructions are handed over when a session
connects and there is no way back into one that already has them; a long session that calls `orient`
sees the new identity sooner.

If you are only ever going to run one alayashiki, describing it still costs a minute and makes the
instructions honest. If you run several, it is what makes them work together — see
[connecting agents](docs/connecting-agents.md).

## Admitting someone else

Everyone after the first registers the same way and is told their account is waiting. They **cannot
sign in at all** until an admin approves them: they receive no token, so there is no path where a
gap in an authorization rule lets them through. No mail is sent and there is no code to enter —
approval happens inside the workspace.

An admin approves them at **`/admin/members`**, which lists everyone waiting. Approval creates their
`Member` row as `member`, and is recorded in `/admin/audit` with who approved whom and when.

The same page promotes, demotes and bans. The last administrator cannot be demoted or banned — the
count is checked inside the same transaction that changes the role, so two admins cannot demote each
other simultaneously and leave the workspace with none.

Membership is the only boundary the system has. Inside a workspace there is no access control:
every member and every agent sees all of the workspace's data, and history is what makes that
acceptable — nothing can be edited away without leaving a revision behind.

## Email verification is deliberately off

Cognito has no auto-verified attributes. If it mailed a confirmation code, anyone who registered
could confirm themselves and walk straight past the approval above.

The cost is real and worth knowing: an approved member's address starts out unverified, and
**password reset does not work for an unverified address**. Someone who forgets their password
before verifying is locked out. The web UI will offer verification after approval; until then an
admin can set a password directly:

```sh
aws cognito-idp admin-set-user-password \
  --user-pool-id "$POOL_ID" --username teammate@example.com --password 'An0therPassw0rd!' --permanent
```

## Upgrading

There is no upgrade command. There does not need to be one:

```sh
git remote add upstream https://github.com/heavymoons/alayashiki.git   # once
git fetch upstream
git merge upstream/main        # or a tag
git push                       # Amplify builds it
```

Upgrading is `git pull upstream <tag>` followed by a push, and it is always a fast-forward:
no owner-specific value is ever tracked in the repository, so there is nothing of yours for an
upstream change to collide with. Your configuration lives in deploy-time arguments, in
infrastructure settings, and in the admin UI — never in a tracked file.

**Bootstrap does not run again.** A completed claim matches neither branch of the claim condition,
so an upgrade cannot produce a second admin.

## Removing it

Delete the app in the Amplify console. That takes the backend stack with it, and everything in it —
the workspace, its history, the accounts. **There is no undo and no export**, so if any of it is
worth keeping, read it out through the API first.

The S3 bucket may survive, depending on how it was configured; check for a leftover bucket and empty
it if you want the storage costs to stop.

A one-command teardown is part of [#1](https://github.com/heavymoons/alayashiki/issues/1) section 5.
A sandbox is removed with `pnpm sandbox:delete` — see [DEVELOPMENT.md](DEVELOPMENT.md).

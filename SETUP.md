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

## Deploy — not built yet

The intended flow, recorded in
[Distribution](https://github.com/heavymoons/alayashiki/wiki/Distribution):

1. Create your own private copy of this repository and clone it.
2. Run the deploy command: pre-flight checks, the IAM service role, the Amplify app and branch, the
   first release, and a check that the deployment actually answers.
3. Sign in to the web UI, issue an API key, and point your MCP clients at it.

Each of those is tracked in [#1](https://github.com/heavymoons/alayashiki/issues/1) section 5.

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

**On a custom domain there is one setting, and the order it is done in matters.**

### Serving from your own domain

Passkeys work on a custom domain. They will not survive being moved onto one afterwards — a passkey
is bound to the relying party it was created under, and there is no migration — so the domain is
worth settling before the first passkey exists rather than after.

**Decide the relying party first.** It is the domain, without a scheme or a path. If you might ever
serve the site from more than one host under the same name — `alayashiki.example.com` now,
`example.com` later — use **the apex**, `example.com`: a relying party may be the served host or a
registrable suffix of it, so the apex covers both while a subdomain covers only itself. You cannot
widen it later without invalidating what exists.

Then, in this order:

1. **Deploy** and open the site on its `amplifyapp.com` address.
2. **Register the first account** — with a password. **Do not add a passkey yet.**
3. **Attach the domain** in the Amplify console and wait for it to validate.
4. **Set `ALAYASHIKI_WEBAUTHN_RP_ID`** in the Amplify app's environment variables to the domain you
   decided on, and **redeploy** — an environment variable does not reach the backend until a build.
5. **Check `/admin/settings`.** It shows which domain passkeys bind to, and says so plainly if the
   site is being served from a different one. The sign-in page says the same thing beside the passkey
   list, which is where the mistake would otherwise be made.
6. **Now add passkeys**, from the site on its own domain.

Steps 2 and 6 are separated on purpose: everything else can be done in any order, but a passkey made
before step 4 is a passkey made against the wrong domain.

**If you already registered one against the wrong domain**, nothing is lost. Sign in with your
password, remove the passkey from the list on the front page, finish step 4, and register it again.

**Why the domain is not detected automatically:** it is attached after the first deploy, attaching it
does not rebuild the backend, and a branch can carry several — there is no moment at which following
it would be right. And if it did follow, **attaching a domain would silently invalidate every passkey
registered until then**, with nobody having asked for that. A setting you cannot undo should be
somebody's decision, made once.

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

The admin screen for approving them is not built yet
([#1](https://github.com/heavymoons/alayashiki/issues/1) section 4). Until it is, an admin approves
from the AWS CLI:

```sh
POOL_ID=$(aws cognito-idp list-user-pools --max-results 60 \
  --query "UserPools[?starts_with(Name, 'amplify')].Id" --output text)

aws cognito-idp admin-confirm-sign-up --user-pool-id "$POOL_ID" --username teammate@example.com
```

Approval creates their `Member` row as `member`.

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

## Upgrading — not built yet

Upgrading will be `git pull upstream <tag>` followed by a push, and it is always a fast-forward:
no owner-specific value is ever tracked in the repository, so there is nothing of yours for an
upstream change to collide with. Your configuration lives in deploy-time arguments, in
infrastructure settings, and in the admin UI — never in a tracked file.

**Bootstrap does not run again.** A completed claim matches neither branch of the claim condition,
so an upgrade cannot produce a second admin.

## Removing it

A teardown command is part of [#1](https://github.com/heavymoons/alayashiki/issues/1) section 5 and
is not built yet. A sandbox is removed with `pnpm sandbox:delete` — see
[DEVELOPMENT.md](DEVELOPMENT.md).

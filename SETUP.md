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

**You do not have to configure anything for this.** A passkey is bound to a domain, and the backend
works its own out from the Amplify build — `main.<appId>.amplifyapp.com` for a branch called `main`.
A local sandbox has no such domain and uses `localhost`, which is what a sandbox wants.

A custom domain is **not** picked up automatically, on purpose. It is attached after the first
deploy, attaching it does not rebuild the backend, and more than one can be attached to a branch —
so there is no moment at which following it would be right. Worse, if it did follow, **attaching a
domain would silently invalidate every passkey registered until then**, with nobody having asked for
that. `/admin/settings` shows which domain passkeys bind to, and says so plainly when the site is
being served from a different one.

**If you are going to serve this from a custom domain, set it before anybody registers a passkey.**
Add `ALAYASHIKI_WEBAUTHN_RP_ID` to the Amplify app's environment variables, with the domain the site
will actually be served from, and deploy. **Changing it later invalidates every passkey already
registered** — they are bound to the relying party they were made under, and there is no migration.
This is the one thing worth deciding before the first sign-in rather than after.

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

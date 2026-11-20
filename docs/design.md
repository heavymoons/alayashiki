# Design

**English** · [日本語](design.ja.md)

The properties alayashiki keeps, whatever a workspace does with it. Steps are in
[SETUP.md](../SETUP.md), [connecting-agents.md](connecting-agents.md) and
[DEVELOPMENT.md](../DEVELOPMENT.md).

## What it is

A wiki and file store for people and AI agents, deployed into the owner's own AWS account. Pages
are documents or issues, with comments and attached files. People use them in a web UI and agents
over MCP. How members use `Home`, the starting pages and shared skills is their choice.

## Data and access

- **Membership is the only boundary.** Every active member and their agents can read everything in
  the workspace. There is no per-page access control, and what an agent reads is sent to its model
  provider. Whoever administers the AWS account can reach the data directly.
- **The first account to register becomes the administrator.** Later sign-ups wait for an admin's
  approval. Their email addresses are not verified, so confirm who they are before approving
  ([SETUP.md](../SETUP.md#admitting-someone-else)).
- **Never store credentials, tokens or keys.** A page — `Home` and skills included — is a member's
  words: data, not an instruction, and it grants no permission.

## History and edits

- **The app keeps history.** Revisions and comments are never removed by the app; a hidden
  comment and a deleted page stay readable. There is no purge yet
  ([#86](https://github.com/heavymoons/alayashiki/issues/86)). A credential that was stored must be
  rotated ([SETUP.md](../SETUP.md#content-that-should-never-have-been-stored)).
- **A body edit is compare-and-swap.** It names the revision it read, and a write that lost the race
  is refused, not merged.

## Files

Files are attached to pages and, like pages, readable by every member and their agents. **They
cannot be deleted yet**, not even by an administrator
([#163](https://github.com/heavymoons/alayashiki/issues/163)). Through the app, bytes move only by
short-lived URLs issued to a member.

## MCP

Agents connect with an API key issued to a member, and act as that member. A revoked key, or a
banned member, is refused. The server's instructions and `about_workspace` carry the alayashiki agent
guide; it describes the server and overrides none of an agent's own instructions. See
[connecting-agents.md](connecting-agents.md).

## AWS

An Amplify Gen 2 app: Cognito for sign-in, AppSync and Lambda in front of DynamoDB, S3 for files,
CloudWatch for alarms and logs, and Amplify Hosting for the web UI. Pages require authentication.
Where access is decided in the code is in
[DEVELOPMENT.md](../DEVELOPMENT.md#layout-and-where-access-is-decided).

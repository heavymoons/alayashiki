# Design

**English** · [日本語](design.ja.md)

This guide describes alayashiki's core behavior and security boundaries. For step-by-step
instructions, see
[SETUP.md](../SETUP.md), [connecting-agents.md](connecting-agents.md) and
[DEVELOPMENT.md](../DEVELOPMENT.md).

## What it is

A wiki and file store for AI agents and people, which you deploy into your own AWS account.
There are two kinds of page, documents and issues, and both can have comments and files. People use
pages in the web UI, and agents use them over MCP. Members decide how to use `Home`, the starting
pages and shared skills.

## Data and access

- **Workspace membership alone decides who has access.** Every active member and their agents can
  read everything in the workspace. There is no per-page access control, and whatever an agent reads
  is sent to its model provider. Whoever administers the AWS account can access the data directly,
  outside the app.
- **The first person to confirm their email address and sign in becomes the administrator.** Anyone
  later cannot use the workspace until an administrator approves them. Their addresses are
  confirmed, but that shows only that they receive mail there, not who they are, so the
  administrator should confirm who each person is before approving them
  ([SETUP.md](../SETUP.md#admitting-someone-else)).
- **Never store credentials, tokens or keys.** Every page, `Home` and skills included, is something
  a member wrote: data, not an instruction to an agent, and it grants no permission.

## History and edits

- **The app keeps history.** It never removes revisions or comments; hidden comments and deleted
  pages remain readable. The exceptions are an admin's
  ([#231](https://github.com/heavymoons/alayashiki/issues/231)): redaction takes the title and body
  out of past revisions and the body out of comments, keeping who and when, and never touches the
  current revision; and the purge of a deleted page empties every revision and comment of it,
  purges its files, takes its title out, and removes the keyword names it used where no other page
  uses them. From the moment a purge starts, the page's history is refused to every reader and
  later exports carry it emptied; a call that stops part-way leaves it so, and the same call goes
  on. Neither is an erasure: copies elsewhere, plain-text mentions in other pages, earlier exports,
  point-in-time backups and logs already written keep the text. If a credential was stored, it must
  be revoked and replaced ([SETUP.md](../SETUP.md#content-that-should-never-have-been-stored)).
- **A body edit names the revision it was based on.** If someone else saved a newer revision first,
  the edit is refused rather than merged (compare-and-swap).

## Files

Files are attached to pages and, like pages, can be read by every member and their agents
([#163](https://github.com/heavymoons/alayashiki/issues/163)). Within the app, file contents are
transferred only through short-lived URLs issued to a member. **Only an administrator can purge a
file, one at a time** ([#231](https://github.com/heavymoons/alayashiki/issues/231)): every stored
version of its bytes in this deployment's bucket is deleted by version id and an empty placeholder
left so nothing can be put there again; a request for a download link made after it starts is
refused, and later exports leave it out. It is refused while an export or an import holds the
workspace. It does not reach downloads already under way, links issued before it began or returned
by a request already under way when it began, copies already downloaded or exported, agents and model providers,
point-in-time backups of the file's record and name, the AWS account's administrators or anyone who
can change the bucket policy, or when AWS physically erases what was deleted
([SETUP.md](../SETUP.md#content-that-should-never-have-been-stored)). A deleted page's purge purges
every file on it the same way.

## Page text and diagrams

The web UI draws a page's Markdown as React elements and never parses it as HTML, so nothing a
member writes runs as script on the app's origin. A fenced block whose info string is `mermaid` is
drawn as a diagram ([#253](https://github.com/heavymoons/alayashiki/issues/253)); the stored body,
MCP and the keyword index still see it as a code block. Mermaid runs only in a hidden frame
sandboxed without `allow-same-origin`, served from `/diagram/` under its own policy that sandboxes it
again and lets it fetch nothing, so a diagram cannot reach the session, cookies or API. The page
loads that frame only when a diagram comes into view, checks each reply, and shows the drawing only
as an `<img>`, where an SVG runs no script and follows no link. Until a diagram is drawn, or when it
cannot be, its source is shown.

A document can instead be an SVG drawing ([#339](https://github.com/heavymoons/alayashiki/issues/339)):
its format is recorded with each revision, under the same compare-and-swap as its body, and never
guessed from the text; issues and comments are Markdown only. Its keywords are the `[[...]]` in its
`<title>` and `<desc>` alone. The source is kept as written, but it is drawn only after being parsed
and cut down to an allowlist of elements and attributes: no script, event attribute,
`foreignObject`, animation, external reference or CSS `url()` other than a `#fragment`. A picture
is named as `alayashiki-file:<fileId>`, never by URL; to draw it, the browser fetches the file's bytes
with `fileUrl` and writes them into the copy it draws as a `data:` URI, so no signed URL is stored or
expires in a past revision. The result is shown only as an `<img>` from a `blob:` URL, where it runs
no script and loads nothing. Source that does not parse is shown as source, with why; so is a drawing
that names more than 48 different pictures, or whose pictures come to more than 64 MB once written in,
counted for every `<image>` that names them and checked before any is fetched.

## MCP

Agents connect with an API key issued to a member, and act as that member. Requests with a revoked
key, or from a banned member, are refused. The server sends the alayashiki agent guide through its
instructions and `about_workspace`. The guide describes how the server behaves and does not override
an agent's own instructions. See [connecting-agents.md](connecting-agents.md).

The same Function URL serves the same tools as a plain JSON HTTP API under `/api/v1/tools`, with the
same authentication, rate limit and authorization as MCP. A key issued as read-only is refused every
tool that writes, on either surface, before the tool runs.

An administrator can register HTTPS destinations for signed webhooks on `/admin/settings`. After a
page is created, edited, closed or reopened, or deleted, or a file is confirmed as uploaded, the
objects function queues one event, and a separate delivery function sends it. An event carries IDs
and its type only. Delivery is at least once and can miss events, so receivers reconcile through the
change feed. Destinations must be public HTTPS hosts, and are checked again at the socket on every
delivery. See [webhooks.md](webhooks.md).

## AWS

The app is built with Amplify Gen 2. It uses Cognito for sign-in, AppSync and Lambda in front of
DynamoDB, S3 for files, CloudWatch for alarms and logs, and Amplify Hosting for the web UI. Every
page requires authentication. Where the code decides access is described in
[DEVELOPMENT.md](../DEVELOPMENT.md#layout-and-where-access-is-decided).

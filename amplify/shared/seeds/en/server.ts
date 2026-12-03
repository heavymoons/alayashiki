/**
 * `What the server decides`, in English — what no rule here can change. The
 * same page as `../server.ts` (#174). It describes how the server behaves, so a
 * translation of it says the same things, not different ones.
 *
 * A seed page's first revision. After it is written the page belongs to the
 * workspace like any other, and nothing here is read again.
 */
export const SERVER = `Nothing on this page can be changed by the rules. The server decides it, and no rewrite of any page changes how it works.

The list is here so that a rule that would have no effect can be noticed before it is written.

## Compare-and-swap

To write a body, pass the revision you read (\`currentRevisionId\`) as \`expectedRevisionId\`. If somebody wrote in between, the write is refused. Read it again, then write again.

Why: a refusal means somebody wrote first. Overwriting them silently would lose their work.

## History is not lost

A revision cannot be withdrawn or rewritten, except by an admin's redaction (below). Deleting a page leaves a tombstone revision and every earlier one. \`page_history\` lists the revisions, and \`read_page\` opens one given its \`revisionId\`.

Why: who wrote what, and when, has to be checkable afterwards.

## Titles and keywords are normalised

Titles and keywords are compared after NFKC, trimming the surrounding space, and lower-casing. \`[[Design Notes]]\` and \`[[design notes]]\` are the same page.

Why: a document's identity is its title. The server keeps a difference in spelling from making two pages of one subject.

## Types, and issue numbers

A page is either a document or an issue. A document is named by its title, and an issue by the number the server gives it (\`#12\`). A document's title is unique; issue titles may repeat.

A number is never reused. Deleting an issue leaves its number empty. Numbers are unique, and not always consecutive.

Why: a number two people can pick at the same moment is not an identity.

## Status has two values

Only active (still to read, still to do) and inactive. Status decides which lists a page appears in.

Why: the reason belongs in the body and the comments.

## Comments

A comment's body cannot be rewritten, except by an admin's redaction (below); comments can only be added. Their status (active / inactive) can change: an inactive comment is not gone, and can be made active again.

\`[[...]]\` and \`#12\` inside a comment are not indexed. \`pages_linking\` finds only the links in a page's current body. A link that other pages should be able to follow goes in the body.

A page's status changes (closed, reopened) are kept in the same thread as the comments, as events. They are not revisions of the body, so they never conflict with somebody editing it.

Why: a thread that can be rewritten is no record of what was said. Hiding changes only what is shown.

## Nothing in the app removes history

An admin can redact chosen past revisions and comments: their text goes, and who wrote them and when stays. That does not reach the current revision, files, earlier exports or backups (PITR). An admin can also purge a file attached to a page, one file at a time: its bytes are deleted from this deployment's storage and it stays listed with no name, with who added it and who purged it. That does not reach copies already downloaded or exported, or backups (PITR) of its record. And an admin can purge a deleted page: every revision's title and body, every comment's text and every file on it are emptied, its title goes, and the keyword names it used go where no other page uses them; from then on its history cannot be read. That does not reach copies already read or exported (an earlier export brings it all back if imported), backups (PITR), logs already written, or mentions in other pages. None of these can be undone in the app. Beyond that, only someone with access to this AWS account can remove data, outside the app.

Why: who wrote what, and when, has to stay checkable afterwards.

## Derived lists

The open issues, the latest changes, the pages nobody has touched for longest, the largest pages, the keywords linked that nobody has written yet, the pages linking a keyword. The server builds these from its indexes.

Why: none of them can be seen from inside one page.

## The seed pages

When the workspace is new, the server creates [[Home]], [[Rules]], [[What the server decides]], [[Template:issue]], [[Template:subject]], [[Growing the contents]], [[Projects]] and [[Notes]], along with a sample project and a sample note. They are written in one language, decided once when the first agent connects.

- A page that already has one of those titles is kept, and not overwritten.
- Once all the starting pages are there, seeding is finished. After that, a page that was deleted or renamed is not made again.
- A page deleted before seeding finished is put back the next time an agent connects.

The body of [[Home]] goes into the connection's instructions as far as there is room. When it does not all fit, they say how much and which sections are not shown, and to read it whole with \`read_page\`.
`

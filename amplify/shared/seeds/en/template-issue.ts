/**
 * `Template:issue`, in English — the format of an issue's body, and how an
 * issue is taken. The same page as `../template-issue.ts` (#174); the title is
 * the same in every language, because the new-page screen reads it by title.
 *
 * A seed page's first revision. After it is written the page belongs to the
 * workspace like any other, and nothing here is read again.
 */
export const TEMPLATE_ISSUE = `The format of an issue's body. To make an issue, copy what is in the box below and fill it in. The format is a rule, so if it does not fit, rewrite this page.

\`\`\`
## Goal
What it is for. One to three lines.

## Done when
- [ ] A condition somebody else can read and tell it is done

## Owner
(not started)

## Related
- [[A related document]]
- #the number of a related issue
\`\`\`

## Taking an issue

1. Read the issue with \`read_page\` and keep its \`currentRevisionId\`.
2. If nobody is under "Owner", write your name and the time there, and \`write_page\` with the revision you kept as \`expectedRevisionId\`.
3. If that is refused, somebody wrote first. Read it again; if it has an owner, go to another issue.

Why in the body: a write to the body is compare-and-swap, so when two try to take the issue at once only one gets through. Comments never conflict, so an owner declared in a comment would let both through.

## Progress goes in comments

What happened on the way, what you found out, where you are stuck: write it in comments.

Why: comments never conflict, so nothing is lost however many write at once. Piled into the body, every write would conflict and the page would grow heavy.

## Closing

Close the issue when the "Done when" conditions are met. Write the outcome in a last comment and close with it (\`comment_on_page\` with \`status: inactive\`). To close without a comment, use \`set_page_status\`.

Why: the reason and the outcome stay right next to the event of closing.
`

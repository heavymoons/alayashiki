/**
 * `Growing the contents`, in English — keeping Home as this workspace's table
 * of contents, growing index pages as a shallow tree, and reviewing the
 * structure as it is used. The same page as `../toc-guide.ts` (`目次の育て方`,
 * #169, #174); the reasoning behind its shape is written there.
 *
 * A seed page's first revision. After it is written the page belongs to the
 * workspace like any other, and nothing here is read again.
 */
export const TOC_GUIDE = `How to keep Home as this workspace's table of contents, grow index pages as the pages increase, and now and then review the structure against how it is used. This is one way to do it; if it does not fit, rewrite this page. Every number here is a rule of thumb.

## Shape

- **Home → index pages → subject documents** is one possible shape. Project titles can also use \`/\` to organize pages as deeply as needed.
  - Why: Home goes into every connection's instructions, so the shorter it is the faster it is read and the less a mistake in it spreads. A deeper structure takes more steps to follow.
- **An index page** is titled \`Index:<area>\`. Its body lists one \`[[Subject]] — what it says\` per line. Divide areas by what people come here to do.
- **Create categories as needed.** One option is to make an index page once there are about three documents in its area. Until then, a line added straight to Home's contents, or a keyword to look it up by, is enough.
  - Beyond the starter entry points, add categories when they are useful.
- **Join subject pages to each other with "Related".** Apart from the tree of indexes, link related subjects with \`[[...]]\`.
  - Why: a question that spans several pages is answered faster when the sideways links can be followed.
- Records of work and working notes do not need to be in an index. Being found by keyword (\`pages_linking\`) is enough; where they go is under "Work notes" below.

## Adding a page

1. Look for a page on the same subject (titles by prefix, \`pages_linking\`). If there is one, rewrite it rather than making another.
2. Make the document ([[Template:subject]]). Give the source and the date it was checked, and say so when something has not been checked. Do not copy current state, such as settings or counts; write how to check it.
3. If an index page fits, add a line to it. If none does, make one by the rule of thumb above and add a line for it to Home's contents.
4. Add a "Related" line to the pages on related subjects.

## Work notes

One way to keep rough notes out of the contents without losing them. Change it to suit how this workspace works.

- **A project's research, meeting notes and work notes go under that project from the start.** Title them like \`Projects/<name>/Research notes\`. Where the subject already has a document, progress and findings not yet settled can go as comments on it instead (\`comment_on_page\`), where whoever reads that document sees them.
- **A notes page is for a record that belongs to no project.** Choose a title such as \`Notes:<topic>\` or \`Notes/Topic\` and link the keyword of what it records in the body. You can link to it from a notes entry point or find it by that keyword (\`pages_linking\`).
  - Why: Home and the indexes are where people look for what is current, and notes listed there crowd it out.
- **Fold them in when reviewing**, or when comments have piled up since the body was last updated (\`pagesPastBody\` in \`survey_wiki\`). Write what has settled into the document's body and, in the same edit, hide the comments it came from (\`resolvesComments\` on \`write_page\`). Link useful notes from the index so people can find them later. If you move the useful parts to another page, mark the original note inactive to keep its history.
- **Older material stays reachable.** Hidden comments and earlier versions stay in the history (\`page_history\`), and an inactive page is still found by its title and its keywords.

## Reviewing

Review when, while using the wiki, you notice any of these:

- You looked for something and could not reach it (and later found the page was there)
- Two pages are on the same subject
- What a page says no longer matches how things are
- Home's contents passed 10 lines, or Home no longer fits whole in the connection's instructions (their end then names the sections not shown)
- One index page passed 30 lines
- You could not decide which index a new page belongs in

Lists that help:

- \`wanted\` in \`list_keywords\`: keywords no document has as its title yet. **Not all of them are broken links.** Prefixed keywords such as \`repo:\`, \`url:\`, \`project:\` and \`topic:\` are for looking things up, and having no page is normal for them. Look only at the ones written as a page title, and for each one write the page, point the link at a title that exists, or give it a prefix if it is meant for looking things up.
- \`ancient\` (nobody has touched it for longest) and \`longest\` (largest) in \`list_pages\`.

## Rules for reviewing

- **Move things; do not delete them.** Move an index line, split an index, merge two. Do not delete the pages themselves.
- **After a rename, keep the old name.** Make the page under the old title a redirect whose body is only \`→ [[The new name]]\`. Links do not follow a rename, so look at the pages linking the old name with \`pages_linking\` and fix them where needed.
- **To merge two into one, keep one and make the other a redirect, and inactive.** Both histories stay.
- **What a review changes is the contents and index lines, and the "Related" lines.** Do not rewrite what other people wrote in passing. If its content has a problem, say so in a comment.
- **Write against the revision you read.** Pass \`currentRevisionId\` from \`read_page\` as \`expectedRevisionId\`; if that is refused, read again and write again keeping the other change.
- **One change moves one thing.** Say what moved and why in the summary (\`comment\` on \`write_page\`).

## Checking that it works

At each review, measure these, leave them as a comment on this page, and compare with the last time. Measure once before adopting this, as the baseline.

1. Two or three common questions, followed from Home in a new session: how many tool calls it takes to reach the page that answers each one, and how many could not be reached
2. How many of the \`wanted\` keywords in \`list_keywords\` were written as a page title (not counting prefixed keywords meant for looking things up)
3. Of about ten recent subject documents, how many no index links (check by calling \`pages_linking\` with each title)
4. How many pairs of pages are on the same subject
5. How many of the top of \`ancient\` no longer matched how things are
6. The size of Home in bytes

If it is not working, rewrite the steps on this page.
`

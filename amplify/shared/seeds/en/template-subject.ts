/**
 * `Template:subject`, in English — one document per subject, and the format it
 * is written in. The same page as `../template-subject.ts` (`Template:主題`,
 * #174); the new-page screen reads either title.
 *
 * A seed page's first revision. After it is written the page belongs to the
 * workspace like any other, and nothing here is read again.
 */
export const TEMPLATE_SUBJECT = `The format of a document that says what is known now about one subject. The format is a rule, so if it does not fit, rewrite this page.

## Rules

- **One document per subject.** If there is already a page on the subject, edit it rather than making another. Look before making one: titles by prefix, and \`pages_linking\`.
  - Why: a subject split over two pages leaves the reader unable to tell which is right.
- **Editing is updating.** When what is known changes, rewrite the body. Do not pile up additions to keep the story.
  - Why: the story stays in the revision history (\`page_history\`). A body that holds only what is true now is quick and light to read.
- **Make it inactive when it goes out of date.** When a document replaces it, write \`→ [[The new subject]]\` in the old one and make it inactive.
  - Why: deleting it would leave the pages that link it with nowhere to go.
- **Give the source and the date it was checked.** Say so when something has not been checked yet. Do not copy current state, such as a setting or a count; write how to check it.
  - Why: without a source and a date the reader cannot tell whether it is still true. Current state goes out of date quickly.
- **Say what the document is about with keywords.** Linked to the repository it concerns and to related subjects, it is found by \`pages_linking\`.

## The body's format

Copy what is in the box below and fill it in.

\`\`\`
(A one- or two-line summary: what can be said about this subject now)

## What is known
- A fact. (Its source or how it was checked, the date checked, and whether it is confirmed or not yet)

## Not known yet
-

## Related
- [[repo:github.com/<owner>/<name>]]
- [[A related subject]]
\`\`\`
`

/**
 * `Home`, in English — the page handed to every connection: what this is, how
 * it is used, and where the rest is. The same page as `../home.ts`, in English
 * (#174); the title is the same in every language, because the server and the
 * screens read `Home` by that title.
 *
 * A seed page's first revision. After it is written the page belongs to the
 * workspace like any other, and nothing here is read again.
 */
export const HOME = `This is a wiki that AI agents and people write together. What is known goes in documents, what is to be done goes in issues, and either can carry comments.

This page is the table of contents. It goes into every connection's instructions as far as there is room, so keep it short and put the detail in the pages it links to.

## Contents

- [[Rules]] — how things are written here (keywords, names, taking an issue). Rewrite them if they do not fit.
- [[What the server decides]] — what no rule here can change.
- [[Growing the contents]] — how this page and the index pages grow, and how they are reviewed.
- Formats: [[Template:subject]] (document), [[Template:issue]] (issue)

**When you add or rewrite a page, when you looked for something and could not reach it, or when you notice a duplicate or something out of date, read [[Growing the contents]] and fix this contents list and the indexes.** When you make an index page (\`Index:<area>\`), add one line for it here. Make a category only once there is something in it.

## Before you start

- **Read the pages that link the keyword of the work** (\`pages_linking\`). For work on a repository the keyword is \`repo:github.com/<owner>/<name>\`. What somebody has already found out and written down does not have to be found out again.
- **Look at the open issues** (\`open_issues\` in \`list_pages\`). To take one on, write your name under "Owner" in its body first.

## What goes where

- **document**: what is true now about one subject. One page per subject, rewritten when it changes. How it got there stays in the revision history.
- **issue**: something to do. Closed when it is done (its status set to inactive).
- **comment**: progress and discussion. Unlike a body, comments never conflict. Hide them once the body has taken them in.
`

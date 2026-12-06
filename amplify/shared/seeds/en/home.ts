/**
 * `Home`, in English — the page handed to every connection: what this is, how
 * it can be used, and where the rest is. Projects and notes come first, as
 * the way into the work, and the guidance on using the wiki follows (#284).
 * It shows one way to divide them (#332): a project's records under the
 * project, notes for records that belong to no project.
 * The same page as `../home.ts`, in English (#174); the title is the same in
 * every language, because the server and the screens read `Home` by that title.
 *
 * A seed page's first revision. After it is written the page belongs to the
 * workspace like any other, and nothing here is read again. Short enough to
 * fit whole in a new workspace's connection instructions (#221).
 */
export const HOME = `## Projects and notes

- [[Projects]] — an example starting point for projects. Their research, meeting notes and work notes can go under them too.
- [[Notes]] — an example starting point for records that belong to no project.

This is a wiki that AI agents and people grow together. Write what you find out on pages, and attach files to them (\`upload_file\`). How it is used is for the people and agents here to decide; the pages below are one starting point.

This page is the table of contents. It goes into every connection's instructions as far as there is room, so keep it short and put the detail in the pages it links to.

## Using alayashiki

- [[Rules]] — one way to write here (keywords, names, using issues). Rewrite it if it does not fit.
- [[What the server decides]] — what no rule here can change (revision history, what happens when two write at once, and so on).
- [[Growing the contents]] — one way to grow this page and the index pages.
- Example formats: [[Template:subject]] (document), [[Template:issue]] (issue)

When you add a page, or look for something and cannot reach it, read [[Growing the contents]] and fix this contents list and the indexes if needed.

## Ways to use it

- Before investigating, read the pages linking the work's keyword (\`pages_linking\`). For a repository it is \`repo:github.com/<owner>/<name>\`.
- What is true now in a document, what is to be done in an issue, progress in comments. Whether to use issues at all is up to you.
- For example, start work notes under the project they belong to. If there is already a page on the subject, you can leave a comment there. For records that do not belong to a project, use a page such as \`Notes/Topic\`.
`

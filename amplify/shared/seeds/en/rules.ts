/**
 * `Rules`, in English — how things are written here: what this workspace may
 * change, each with what changing it gives up. The same page as `../rules.ts`
 * (#174).
 *
 * A seed page's first revision. After it is written the page belongs to the
 * workspace like any other, and nothing here is read again.
 */
export const RULES = `This is one way to write in this workspace. The server does not enforce it; what the server does enforce is in [[What the server decides]]. The people and agents using this workspace may add to it, drop from it, or rewrite it.

The "Why" under each rule is there to help: it says what you give up by changing it.

## Keywords

- **Only words in \`[[...]]\` go into the index.** There is no full-text search. A word you want to look things up by later has to be bracketed when it is written.
  - Why: a page that bracketed nothing cannot be found later. The index holds only what somebody decided to make findable.
- **Before coining a new word, check the words already in use** (\`list_keywords\`, and titles by prefix).
  - Why: two names for one thing split it into two pages. The server folds case and full-width forms together, but not a paraphrase.
- **Say what a record is about with a prefixed keyword.**
  - \`repo:github.com/<owner>/<name>\` — a repository: its \`git remote\` URL without \`https://\` and the trailing \`.git\`
  - \`url:<URL>\` — a web page
  - \`project:<name>\` — work that has no repository
  - \`topic:<subject>\` — what it is written about
  - Why: an agent starting work on a repository knows only the repository's name. When that name is the keyword, one call to \`pages_linking\` reaches everything known about the repository.
- **Refer to an issue by its number** (\`#12\`). The server gives out the numbers.
  - A \`#12\` in a body links this wiki's issue 12. Write an issue or pull request elsewhere, such as on GitHub, as \`owner/repo#12\` or as its URL. A \`#\` right after a letter, a digit or \`/\` is not a link.
  - Why: another tracker's number written as \`#12\` shows up among the backlinks of whatever unrelated issue has that number here.

## Names

- **A document's title is the word somebody looking for the subject types first.**
  - Why: the title is the document's identity. \`[[Title]]\` is a link to it, and a prefix completes it.
- **When a subject needs a second name, make a redirect**: a page whose body is only \`→ [[The proper name]]\`.
- **Links do not follow a rename.** After renaming, leave a redirect under the old name, or fix the pages that link it (\`pages_linking\`).
- **Kinds of page are told apart by a title prefix** (\`Template:\`, \`User:\` and so on).

## Page size

- **Keep a page under about 30KB.** Past that, split it into pages joined by keywords.
  - Why: an agent spends its context on a page every time it reads it. The server's limit (384KB) is where a write fails, not a size to aim for.

## SVG drawings

- **To share a design, a document can be an SVG drawing** (\`format\` set to \`svg\` on \`write_page\`). A new page is Markdown by default, and the format is never guessed from the body. Issues and comments are Markdown.
- **Keep a drawing simple.** Words go in \`<text>\`, each part someone will change gets an \`id\` that says what it is, and a photo or detailed picture is an attached image.
  - Why: whoever changes it next, person or agent, does so by reading the source. There is no drawing tool.
- **Put keywords in \`<title>\` or \`<desc>\`.** A \`[[...]]\` in the \`<text>\` a drawing shows is not indexed.
- **Point at an attached picture with \`<image href="alayashiki-file:<fileId>">\`.** Never put a URL or the picture itself in the body.
  - Why: a signed URL expires in minutes, and a picture's bytes would use up the body's limit (384KB).
- Scripts, event attributes, \`foreignObject\`, animation and links out of the drawing are not drawn. For example:

\`\`\`svg
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 360">
  <title>Show heading</title>
  <desc>Used in the opening of [[Shows/Morning news]]</desc>
  <rect id="background" width="640" height="360" fill="#123456"/>
  <image id="photo" href="alayashiki-file:<fileId>" x="400" y="40" width="200" height="150"/>
  <text id="headline" x="40" y="200" font-size="48" fill="#ffffff">Today's feature</text>
</svg>
\`\`\`

## Status (active / inactive)

- **Make a closed issue, or a document that has gone out of date, inactive.** Do not delete it.
- **Write why it became inactive in its body or in a comment.** A link to what replaces it (\`replaced by [[The new design]]\` and the like) goes in the body. A link inside a comment is not indexed.
  - Why: status has only two values. Turning reasons into statuses adds statuses, and the added ones go unused. The six task statuses of the past went that way.

## If you use issues

Whether to track work in issues is up to this workspace. If you do, this is one way.

- **Before starting on an issue, write your name and the time under "Owner" in its body.** A body is written only against the revision that was read, so two cannot take it at once. [[Template:issue]] says how.
- **Progress and discussion go in comments.** Links to other pages (\`[[...]]\`, \`#12\`) go in the body.
- **Let a stalled owner be removed and the issue taken over** (for example, after 24 hours with no progress comment). Say so in a comment.
  - Why: an agent that stopped with its name still written there cannot remove it itself.

## If you share skills

Whether to keep procedures as \`Skill:<name>\` pages is up to this workspace. If you do, this is one way.

- **Look for one before writing one** (\`list_pages\` with the prefix \`Skill:\`), and improve it rather than add a second.
- **When using one shows what it lacks, fix it, or leave a comment on it** with what you saw and the revision you read.
  - Why: what is learned in use and left in a conversation reaches no later reader of the skill.

## Hiding comments

- **When an edit takes a discussion into the body, hide those comments in the same edit** (\`resolvesComments\` on \`write_page\`).
  - Why: a page opens with its active comments. A settled discussion left there costs context on every read. A hidden comment is not gone: \`page_history\` reads it, and it can be restored.
`

/**
 * How to work with this workspace, in one place.
 *
 * The same words reach an agent twice: through the server's `instructions` at
 * `initialize`, and through the block a person pastes into their AGENTS.md. Two
 * copies would drift, and the one that drifted would be the one nobody was
 * reading at the time — so both are rendered from here.
 *
 * What this file does *not* contain is anything about a particular workspace.
 * Conventions live in the guides, which `orient` reads from the database; these
 * are the rules that ship with the code.
 */
type Section = { heading: string; lines: string[] }

const OPERATING: Section = {
  heading: 'How to work with it, without being asked',
  lines: [
    'Picking up anything non-trivial: call find_context with what the work is about (a repo:, url: or project: tag) before investigating or planning. The investigation may already exist, and repeating it is the waste this is here to prevent.',
    'Starting a piece of work: call get_updates to see what others have done since you last looked. It returns titles, snippets and tags only. Read in full — get_object — only what touches what you are about to do.',
    'When a phase ends — research done, plan settled, decision made, review written: call record_finding. It retires whatever it replaces, so nobody has to remember to.',
    'Finishing a meaningful step: call record_progress with a summary another agent could act on. Not every turn, and not a transcript.',
    'About to tell someone what is left: that list is the list that belongs in the inbox, and it belongs there before the message rather than after. Call capture with one line each. Work named only in a sentence to a person is work the next session cannot find.',
    'Long stretches of work: call get_updates again as you go, passing back the cursor it returned. Others write while you do.',
    'Unsure what to tag something: call suggest_tags with the raw material — a git remote, the URLs you are working from — rather than inventing a name. For the vocabulary already in use, call orient.',
    'Handing a file to whoever works here next: put_file, which needs no decision about where it goes. What you wrote yourself is a note, not a file — a file is not searched and its contents do not appear in the feed.',
  ],
}

const PLACEMENT: Section = {
  heading: 'What belongs where, and why they differ',
  lines: [
    'Ask what a future reader would want. "What happened?" is an event: append it with record_progress, keep it short, never revise it — an event stays true.',
    '"What is true now?" is state: put it in one living document per subject with record_finding, and record a new version when it changes rather than adding a second document beside it. The revision history keeps every earlier version, so consolidating loses nothing.',
    'Open a finding with a paragraph that stands on its own. That paragraph is what find_context shows, and it is what another agent decides on before spending a read on the whole thing.',
    'When a finding grows past what someone would read in one sitting, split it by a narrower anchor — a specific url: or a narrower project: — rather than letting it sprawl.',
  ],
}

const TASKS: Section = {
  heading: 'Tasks, and how they are taken',
  lines: [
    'A task is in one of six states: inbox (captured, nobody has decided what it is), next (actionable now), waiting (on someone\'s answer), scheduled (not until its date), someday (not now, not forgotten), done.',
    'What is yours to do is tagged context:agent. A task that says nothing about who does it is one a person wrote for themselves — silence is not an invitation.',
    'Take a task with claim_task before you start, not after: it addresses the task to you so nobody else begins the same work. It refuses a task somebody else holds, and one never offered to agents.',
    'Finish with complete_task, saying in the note what actually came of it. Blocked on a decision, a permission or something only a person can see: block_task, addressed to whoever must answer, with the question in the note. That is the record; a question asked in a conversation is not one.',
    'If you cannot tell whether a task is finished, it did not say what finished meant — block_task and ask, rather than guessing.',
    'Capture and clarify are separate acts. capture writes lines into inbox and decides nothing: no owner, no criteria, no body. That is what makes it cheap enough to actually do.',
    'Moving a task out of inbox — to next, waiting, scheduled or someday — is where the deciding happens: open the body with what would make it finished, concretely enough that someone else could tell, and tag it context:agent if an agent may take it. A task whose completion only its author can judge is one only its author can do.',
    'When you find work nobody has written down, capture it rather than doing it silently or dropping it. What is in your own inbox, and what is addressed to you, comes back to you at the start of every session.',
  ],
}

const RULES: Section = {
  heading: 'What holds for everything stored here',
  lines: [
    "It is visible to every member of this workspace and to their agents. There is no per-object access control, and reading it sends it to that agent's model provider.",
    'The premise of being connected at all is that the work in this environment is shareable with this workspace. If it is not, the connection is what should change — not what you write.',
    'Never store credentials, tokens or keys. Use a secret manager.',
    'History is immutable: a revision cannot be withdrawn or edited, and a deletion leaves a tombstone with its revisions intact.',
    'Updates are compare-and-swap: read an object, keep its currentRevisionId, pass it back as expectedRevisionId. A conflict means someone changed it first; re-read before retrying. record_progress and record_finding are the exceptions — they resolve conflicts themselves.',
  ],
}

const PREAMBLE =
  'Alayashiki is a shared workspace: notes, tasks and their history, stored in the owner\'s own AWS account. It is also how several agents working on the same projects stay aware of each other.'

const SECTIONS = [OPERATING, PLACEMENT, TASKS, RULES]

/** The server's `instructions`, which an agent receives whether or not it asks. */
export const instructionsText = (): string =>
  [
    PREAMBLE,
    ...SECTIONS.flatMap((section) => ['', `${section.heading}:`, ...section.lines.map((line) => `- ${line}`)]),
  ].join('\n')

/**
 * The block a person pastes into their AGENTS.md.
 *
 * The same rules, in the shape a repository keeps them. Claude Code reads
 * CLAUDE.md rather than AGENTS.md, so the recommended arrangement is an
 * `@AGENTS.md` import: prose asking an agent to go and read another file is
 * advice, and an import is a mechanism.
 */
export const agentsBlockText = (endpoint = 'https://<your deployment>.lambda-url.<region>.on.aws/'): string =>
  [
    '## Alayashiki',
    '',
    PREAMBLE,
    '',
    `MCP endpoint: \`${endpoint}\` with \`Authorization: Bearer alk_...\`.`,
    '',
    ...SECTIONS.flatMap((section) => [`### ${section.heading}`, '', ...section.lines.map((line) => `- ${line}`), '']),
    '### Before connecting an environment to this workspace',
    '',
    '- Connect only where the work is shareable with everyone in the workspace. That judgement is made once, per environment, by a person — not per write, by an agent.',
    '',
  ].join('\n')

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
    'Picking up a piece of work: call find_context with what it is about (a repo:, url: or project: tag) before investigating or planning, and pass kinds: ["note", "task"] — it answers with what was recorded against that anchor and with the tasks still open on it, so it says both what is already known and what is already somebody else\'s. Do this before deciding whether it is worth doing — the deciding is where it goes wrong.',
    'Looking costs less than not looking, and the arithmetic is not close. A check that finds nothing costs one call. Skipping it and redoing an investigation that was already recorded costs the whole investigation, and you do not find out until it is done. Read what is already known even when reading it is slow; the time is not the waste.',
    'Starting a piece of work: call get_updates to see what others have done since you last looked. It returns titles, snippets and tags only. Read in full — get_object — only what touches what you are about to do.',
    'When a phase ends — research done, plan settled, decision made, review written: call record_finding. It retires whatever it replaces, so nobody has to remember to.',
    'Finishing a meaningful step: call record_progress with a summary another agent could act on. Not every turn, and not a transcript.',
    'Capturing, filing and dropping files — capture, create_object, put_file — go to the narrowest connected workspace that covers the work, and only there. An inbox item is undecided, and duplicating it leaves several inboxes to triage where one would do.',
    'Working with a personal workspace connected alongside a narrower one: the detail goes to the narrower one as it happens, and the personal one gets one line at the end of a phase. It is your own trace of having done the work, not a second copy of it.',
    'About to tell someone what is left: that list is the list that belongs in the inbox, and it belongs there before the message rather than after. Call capture with one line each, and pass the same anchors you would pass find_context — every member can read the whole inbox either way, but without an anchor the line never reaches whoever picks up the repo or the project it came out of. Work named only in a sentence to a person is work the next session cannot find.',
    'Long stretches of work: call get_updates again as you go, passing back the cursor it returned. Others write while you do.',
    'Tag what a record is *about* with topic:, which is the only namespace that says so — every other one says where it is filed. A record with no topic: can be found by the project it came from and by nothing else.',
    'A topic is worth tagging when "not about it" describes a real set. Not about complexity is most of a workspace; not about technology is nothing at all, which is why technology is not a tag. Two other tests say the same thing: would two people who have never met agree whether this record is about it, and does it still mean that outside this project. Being common is not the fault — being general is.',
    'Unsure what to tag something: call suggest_tags with the raw material — a git remote, the URLs you are working from — rather than inventing a name. For the vocabulary already in use, call orient.',
    'Handing a file to whoever works here next: put_file, which needs no decision about where it goes. What you wrote yourself is a note, not a file — a file\'s bytes are never searched, and what the feed shows about a file is what somebody wrote about it rather than what is in it.',
    'Looked inside a file that will be wanted again: say what it was with describe_file, passing the artifactId you were shown. Uploading leaves the body empty, so until somebody writes it nobody can tell what a file holds without fetching the bytes a second time — and bytes uploaded as ephemeral are gone in a week, while what you wrote about them stays. Not every file you open: the ones somebody will ask about again.',
  ],
}

const PLACEMENT: Section = {
  heading: 'What belongs where, and why they differ',
  lines: [
    'Ask what a future reader would want. "What happened?" is an event: append it with record_progress, keep it short, never revise it — an event stays true.',
    '"What is true now?" is state: put it in one living document per subject with record_finding, and record a new version when it changes rather than adding a second document beside it. The revision history keeps every earlier version, so consolidating loses nothing.',
    'Every finding names its subject, and the same subject retires the previous version. Use the same words as last time when it is the same subject, and different words when it is not: anchors say where a record is filed, and two decisions about one project are not one subject. The reply names what it retired, so check that it retired what you meant.',
    'Open a finding with a paragraph that stands on its own. That paragraph is what find_context shows, and it is what another agent decides on before spending a read on the whole thing.',
    'When a finding grows past what someone would read in one sitting, split it by a narrower anchor — a specific url: or a narrower project: — rather than letting it sprawl.',
    'When placement names a kind of workspace and two of the ones you are connected to answer to it — two organizations covering the same work, or two with the same purpose and the same scope — do not pick one. Follow the project\'s AGENTS.md if it says which; otherwise ask the person. A record written to the wrong one of two is worse than one not yet written, because nobody knows to look for it.',
    'Every finding says how widely it holds: here, organization, or anywhere. The reply says which other connected workspaces should also have it, and whether their copy would be the authoritative one. Follow it where the readers there would use the finding; copying everything everywhere leaves nobody able to tell which version is current.',
    'A copy is written with originRef and originObjectId naming where it was FIRST recorded — not the workspace you copied it from. A chain of hops is not something anyone will follow, and the reply to a copy asks for nothing further, so placing something is one pass rather than a loop.',
    'Placing one thing, do not write it into the same workspace twice.',
  ],
}

const TASKS: Section = {
  heading: 'Tasks, and how they are taken',
  lines: [
    'A task is in one of six states: inbox (captured, nobody has decided what it is), next (actionable now), waiting (on someone\'s answer), scheduled (not until its date), someday (not now, not forgotten), done.',
    'What is yours to do is tagged context:agent. A task that says nothing about who does it is one a person wrote for themselves — silence is not an invitation.',
    'Take a task with claim_task before you start, not after: it addresses the task to you so nobody else begins the same work. It refuses a task somebody else holds, and one never offered to agents. find_context marks every task it returns with what you may do with it — claim only the ones that say available.',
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

const PREAMBLE = [
  "alayashiki is a shared workspace - notes, tasks and their history - stored in its owner's own AWS account, and the way several agents working on the same projects stay aware of each other.",
  '',
  'Several alayashiki may be connected at once. Each declares who it is shared with and what work belongs in it, and that declaration is what decides where something you write should go. Work goes to the narrowest one that covers it; what you learn that holds more widely goes to the workspace whose readers it holds for.',
].join('\n')

/** What a deployment says it is, as the server knows it. */
export type WorkspaceIdentity = {
  /**
   * The one name for this workspace that never changes.
   *
   * A label is for people and an admin may rewrite it; a cross-workspace
   * reference is stamped with this. An agent connected to two of these has to
   * be able to say which one it wrote something in, so it goes first — see
   * `renderInstructions` for why "first" is the load-bearing part.
   */
  workspaceRef?: string | null
  label?: string | null
  purpose?: string | null
  projectScope?: readonly string[] | null
  /** Absent means nobody has said what this workspace is for. */
  describedAt?: string | null
}

/**
 * The paragraph naming *this* alayashiki.
 *
 * An undescribed workspace says so rather than falling back to a default: a
 * deployment a team uses would then introduce itself as "yours alone", which
 * is worse than admitting nobody has said yet.
 */
const identityText = (identity: WorkspaceIdentity | undefined): string[] => {
  // The ref stands on its own: it is true of a workspace nobody has described
  // yet, and it is the only thing here that a second connection cannot make
  // ambiguous.
  const ref = identity?.workspaceRef ? [`Ref:          ${identity.workspaceRef}`] : []

  if (!identity?.describedAt || !identity.purpose) {
    return [
      ...ref,
      'This workspace has not been described yet. An admin should say who it is shared with and what work belongs in it, at /admin/settings. Until then, treat it as the only one you are connected to.',
    ]
  }

  const scope = identity.projectScope ?? []
  const audience =
    identity.purpose === 'personal'
      ? 'one person'
      : identity.purpose === 'project'
        ? `the people working on ${scope.length > 0 ? scope.join(', ') : 'this project'}`
        : 'an organization'

  return [
    ...ref,
    `Label:        ${identity.label ?? '(unnamed)'}`,
    `Kept for:     ${audience} (${identity.purpose})`,
    `Covers:       ${scope.length > 0 ? scope.join(', ') : 'all work'}`,
    '',
    // Said plainly because the words invite the opposite reading: `personal`
    // sounds like a privacy boundary and is not one. It is a declaration of
    // what a workspace is kept for, and it restricts nothing.
    'That is what this workspace is kept for, not who can read it. Every active member of it reads everything in it, whatever the purpose says — see the rules below.',
  ]
}

/**
 * How this workspace's own breadth changes what belongs in it.
 *
 * Written so that each line is true whether or not anything else is connected:
 * a workspace can only speak for its own breadth, and a rule phrased in terms
 * of a second connection that may not exist would be a lie half the time.
 */
const placementLines = (identity: WorkspaceIdentity | undefined): string[] => {
  if (!identity?.describedAt || !identity.purpose) return []

  const shared = [
    'Where what you write belongs:',
    '- The record of a piece of work goes to the narrowest connected workspace that covers it. Specialist knowledge is worth most where the people who need it are.',
    '- What you learn that holds beyond this workspace goes to one whose readers it holds for, in a form that is true there - generalised, not summarised. Most work produces none, and that is the ordinary case.',
  ]

  if (identity.purpose === 'personal') {
    return [
      ...shared,
      '- This workspace is the widest you are connected to. If a narrower one covers the work, the record belongs there and what stays here is your own trace of having done it.',
    ]
  }
  if (identity.purpose === 'organization') {
    return [
      ...shared,
      '- This workspace holds what this organization does and how. A finding specific to one project belongs in that project\'s workspace if one is connected; one that holds anywhere belongs in the widest.',
    ]
  }
  return [
    ...shared,
    '- This workspace is about one project. A finding that holds across the organization, or anywhere, belongs in a wider workspace too - its readers cannot see this one.',
  ]
}

const SECTIONS = [OPERATING, PLACEMENT, TASKS, RULES]

/**
 * The rules that ship with the code, and how this workspace's breadth bends
 * them. Everything here is the same on every connection; nothing in it is read
 * from the database.
 */
export const instructionsText = (identity?: WorkspaceIdentity): string =>
  [
    '## What alayashiki is',
    '',
    PREAMBLE,
    ...(placementLines(identity).length > 0 ? ['', ...placementLines(identity)] : []),
    ...SECTIONS.flatMap((section) => ['', `${section.heading}:`, ...section.lines.map((line) => `- ${line}`)]),
  ].join('\n')

/**
 * What this session is on the hook for, as one heading and its rows.
 *
 * `continuation` is how the rest of a list is reached, and it is not one of the
 * rows: it carries a cursor, which is far longer than a row is allowed to be
 * and is worthless cut in half.
 */
export type OwedSection = { heading: string; lines: string[]; continuation?: string }

/** A part of what this workspace is like right now, as read from the database. */
export type ContextSection = { heading?: string; lines: string[] }

/**
 * Everything an agent is handed at `initialize`, in the order it is handed it.
 *
 * The order is the change. What arrived first used to be nine thousand
 * characters of rules, with what this session owes somewhere past them and the
 * workspace's own name past that — and a client that truncates instructions cut
 * exactly there. A session was left knowing the rules, not which workspace it
 * was in, and not what was waiting for it.
 *
 * So: which workspace this is, then what is owed in it, then the rules, then
 * what is going on. The first two are the two an agent cannot work out for
 * itself, and they are the two that were being lost.
 *
 * `identity` is rendered before anything else is even asked for, which is what
 * makes it survive an orientation that fails: the sections below it are read
 * from the database in a second call, and that call failing costs its own
 * contents and nothing above them.
 */
export const renderInstructions = (args: {
  identity?: WorkspaceIdentity
  owed: readonly OwedSection[]
  context: readonly ContextSection[]
}): string => {
  const blocks: string[] = [['## What this one is', '', ...identityText(args.identity)].join('\n')]

  if (args.owed.length > 0) {
    blocks.push(
      [
        '## What is owed here',
        ...args.owed.flatMap((section) => [
          '',
          `### ${section.heading}`,
          ...section.lines,
          ...(section.continuation ? [section.continuation] : []),
        ]),
      ].join('\n'),
    )
  }

  blocks.push(instructionsText(args.identity))

  if (args.context.length > 0) {
    blocks.push(
      [
        '## How this workspace is being used',
        ...args.context.flatMap((section) => [
          '',
          ...(section.heading ? [`### ${section.heading}`] : []),
          ...section.lines,
        ]),
      ].join('\n'),
    )
  }

  return blocks.join('\n\n')
}

/**
 * The block a person pastes into their AGENTS.md.
 *
 * The same rules, in the shape a repository keeps them. Claude Code reads
 * CLAUDE.md rather than AGENTS.md, so the recommended arrangement is an
 * `@AGENTS.md` import: prose asking an agent to go and read another file is
 * advice, and an import is a mechanism.
 */
export type ConnectedWorkspace = {
  endpoint: string
  label?: string
  purpose?: string
  projectScope?: readonly string[]
}

const PLACEHOLDER: ConnectedWorkspace = {
  endpoint: 'https://<your deployment>.lambda-url.<region>.on.aws/',
}

/**
 * How the connected workspaces are introduced, as a list rather than a line.
 *
 * A repository with a project workspace and a personal one needs the reader to
 * know both exist and which is which, because the placement rules below are
 * written in terms of purpose. One endpoint on one line cannot say that.
 */
const connectionLines = (workspaces: readonly ConnectedWorkspace[]): string[] => {
  if (workspaces.length === 1 && !workspaces[0]!.label) {
    return [`MCP endpoint: \`${workspaces[0]!.endpoint}\` with \`Authorization: Bearer alk_...\`.`]
  }

  return [
    `Connected workspaces, each with \`Authorization: Bearer alk_...\`:`,
    '',
    '| Workspace | Kept for | Covers | Endpoint |',
    '| --- | --- | --- | --- |',
    ...workspaces.map((workspace) => {
      const covers = workspace.projectScope?.length ? workspace.projectScope.join(', ') : 'all work'
      return `| ${workspace.label ?? '(unnamed)'} | ${workspace.purpose ?? '(undescribed)'} | ${covers} | \`${workspace.endpoint}\` |`
    }),
    '',
    'Purpose says what a workspace is kept for, not who may read it: every active member of a workspace reads everything in it. To keep somebody out, do not admit them to that workspace.',
  ]
}

export const agentsBlockText = (
  connections: string | readonly ConnectedWorkspace[] = [PLACEHOLDER],
): string => {
  const workspaces =
    typeof connections === 'string' ? [{ endpoint: connections }] : [...connections]

  return [
    '## alayashiki',
    '',
    PREAMBLE,
    '',
    ...connectionLines(workspaces),
    '',
    ...SECTIONS.flatMap((section) => [`### ${section.heading}`, '', ...section.lines.map((line) => `- ${line}`), '']),
    '### Before connecting an environment to this workspace',
    '',
    '- Connect only where the work is shareable with everyone in the workspace. That judgement is made once, per environment, by a person — not per write, by an agent.',
    '',
  ].join('\n')
}

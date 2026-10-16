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
import {
  MAX_INSTRUCTIONS_BYTES,
  MAX_OWED_BYTES,
  MAX_OWED_CONTINUATION_BYTES,
  MAX_OWED_LINE_BYTES,
  MAX_WORKSPACE_DESCRIPTION_BYTES,
} from './constants'
import { clampBytes, utf8ByteLength } from './content'
import { descriptionOversize, memberCountPhrase } from './decisions'
import type { MemberCount } from './decisions'

type Section = { heading: string; lines: string[] }

const OPERATING: Section = {
  heading: 'How to work with it, without being asked',
  lines: [
    'Before investigating or planning, call find_context with what the work is about — a repo:, url: or project: tag. A call that finds nothing costs one call; repeating an investigation somebody already recorded costs the investigation, and you find that out afterwards.',
    'Tag what a record is *about* with topic:, the only namespace that says so — every other one says where it is filed. A topic is worth tagging when "not about it" describes a real set: not about technology is nothing at all.',
    'Take tags from the vocabulary orient reports rather than minting a second name for something already named.',
    'Looked inside a file somebody will ask about again: say what it was, with describe_file. Nothing else writes that down, so until you do the next reader has to fetch the bytes to find out what they are.',
    'Files are answered only when asked for: find_context with kinds: ["file"] and an anchor shows what was put there, and what it is.',
    'record_finding, record_progress, capture, create_object, update_object, the four task moves and find_context answer with a lately block: what anyone here touched most recently, each with the objectId that reads it, and the tags in use. Read it when it arrives — nothing sends it twice. A true cutShort means short for a reason other than a quiet workspace.',
  ],
}

const PLACEMENT: Section = {
  heading: 'What belongs where, and why they differ',
  lines: [
    '"What happened?" is an event: record_progress, kept short and never revised. "What is true now?" is state: record_finding, one living document per subject, a new version when it changes rather than a second document beside it.',
    'Everything you write goes to the narrowest connected workspace that covers the work, and only there. What you learn that holds more widely goes to one whose readers it holds for, generalised rather than summarised — most work produces none, and that is the ordinary case.',
    'A personal workspace connected beside a narrower one gets one line at the end of a phase: your own trace of having done the work, not a second copy of it.',
    'When two connected workspaces both answer to where something belongs, do not pick one: follow the project\'s AGENTS.md if it says which, otherwise ask the person. A record in the wrong one of two is worse than one not yet written, because nobody knows to look for it.',
    'Placing one thing, do not write it into the same workspace twice.',
  ],
}

const TASKS: Section = {
  heading: 'Tasks, and how they are taken',
  lines: [
    'A task is in one of six states: inbox (captured, undecided), next (actionable now), waiting (on someone\'s answer), scheduled (not until its date), someday (not now, not forgotten), done.',
    'Deciding what a task is belongs to the moment it is written: capture takes decided lines — what would finish one, concretely enough that someone else could tell, and forAgent when an agent may take it — and those land in next. clarify_task is that decision made later. Until one of them, claim_task refuses it.',
    'Finishing one is part of the report: record_progress and record_finding name what is still open under the same anchors, and completes closes what that write finished.',
    'Where whoever starts that work will certainly read it — the finding on the same subject — write it there. A task is for what has no such place.',
    'Work nobody has written down: capture it rather than doing it silently or dropping it. Every member reads the whole inbox; what an anchor adds is the route back to the repo or project it came out of.',
    'Nothing stays in the inbox for ever: a task nothing has written to for thirty days is moved to someday, which list_tasks finds and clarify_task brings back into play.',
    'A waiting task says what it waits for: block_task takes until for the event — a sentence or a URL — and waitingOn for the person who can answer. An event in waitingOn invents a member and hands them the task.',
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
  'Several alayashiki may be connected at once. Each declares who it is shared with and what work belongs in it, and that declaration is what decides where something you write should go.',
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
  /**
   * How many people are in it, counted when this was read.
   *
   * Absent means unknown — the count failed, or this identity came from
   * somewhere that does not carry one — and unknown renders as silence rather
   * than as a number. The same name in `data/resource.ts` is the wire type;
   * this one is what the renderer needs and nothing more.
   */
  members?: MemberCount | null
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
  // Fixed wording rather than the project list. `Kept for` and `Covers` used to
  // print the same fifty names twice, which is 4,279 bytes of a 2,560 byte
  // block for one list said once.
  const audience =
    identity.purpose === 'personal'
      ? 'one person'
      : identity.purpose === 'project'
        ? 'the people working on this project'
        : 'an organization'

  /*
   * A description too large to show is shown as absent, and closes what it
   * would have decided.
   *
   * Trimming the list to what fits reads as a complete list that happens to be
   * short, and every project it dropped then looks like one this workspace does
   * not cover — so work about it gets written somewhere else, silently. Saying
   * nothing about the scope is the only honest option, and it makes every
   * decision that rests on the scope a decision for a person.
   *
   * Deliberately not the undescribed wording, which says to treat this as the
   * only workspace you are connected to. That is the opposite instruction, and
   * with two connected it misfiles things rather than referring them.
   */
  const oversize = descriptionOversize(identity)

  /*
   * The size of the audience, when it is known.
   *
   * It sits on the `Kept for:` line because it is the same fact said in the
   * other direction — what the workspace is declared for, and who is actually
   * in it — and the two disagreeing is worth noticing at a glance. It is
   * deliberately not part of any routing rule: purpose decides where something
   * belongs, and a number that changes when somebody is hired would move the
   * answer without anyone deciding to.
   *
   * Absent when unknown, on the reasoning `descriptionOversize` is already
   * decided by: a number is read as a fact, so a number that is not one must
   * not be printed at all.
   */
  const people = memberCountPhrase(identity.members)

  return [
    ...ref,
    `Label:        ${identity.label ?? '(unnamed)'}`,
    `Kept for:     ${audience} (${identity.purpose})${people ? ` — ${people}` : ''}`,
    oversize
      ? `Covers:       not shown — this workspace's description is over the ${MAX_WORKSPACE_DESCRIPTION_BYTES}-byte limit`
      : `Covers:       ${scope.length > 0 ? scope.join(', ') : 'all work'}`,
    '',
    ...(oversize
      ? [
          'Because you cannot see what this workspace covers, do not decide from its scope: until an admin shortens the description at /admin/settings, ask a person before writing, copying or capturing anything here on the strength of what it is for.',
          '',
        ]
      : []),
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

  // Only the line that depends on *this* workspace's breadth. The two general
  // ones that stood here are in the placement rules below, where they are said
  // once for every deployment rather than again for each.
  const shared = ['Where what you write belongs, given what this one is:']

  if (identity.purpose === 'personal') {
    return [
      ...shared,
      '- This workspace is the widest you are connected to. If a narrower one covers the work, the record belongs there and what stays here is your own trace of having done it.',
    ]
  }
  if (identity.purpose === 'organization') {
    return [
      ...shared,
      '- This workspace holds what this organization does and how. A finding specific to one project belongs in that project\'s workspace if one is connected.',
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
 * Everything an agent is handed at `initialize`, in the order it is handed it,
 * and inside a budget.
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
 *
 * The budget is applied here rather than left to whoever writes the parts,
 * because none of them can see the total. Titles and tags are written by
 * whoever wrote them and `create_object` does not hold a title to `capture`'s
 * two hundred characters, so a payload trusted to stay small is one that stays
 * small until somebody pastes something.
 *
 * What gives way, in order: whole sections of `context` from the end
 * (vocabulary, then recent activity, then the guides), and then owed rows from
 * the end. Continuation lines are never dropped — they are the only route to
 * the rows that were, and a cursor cut in half reaches nothing. `identity` and
 * `rules` are never touched: which workspace this is, and what is unsafe to
 * store in it.
 */
export const renderInstructions = (args: {
  identity?: WorkspaceIdentity
  owed: readonly OwedSection[]
  context: readonly ContextSection[]
}): string => {
  const identity = ['## What this one is', '', ...identityText(args.identity)].join('\n')
  const rules = instructionsText(args.identity)

  const owed = args.owed.map((section) => ({
    heading: `### ${section.heading}`,
    lines: section.lines.map((line) => clampBytes(line, MAX_OWED_LINE_BYTES)),
    continuation: section.continuation
      ? clampBytes(section.continuation, MAX_OWED_CONTINUATION_BYTES)
      : undefined,
  }))
  const context = [...args.context]

  const owedText = (): string =>
    owed.length === 0
      ? ''
      : [
          '## What is owed here',
          ...owed.flatMap((section) => [
            '',
            section.heading,
            ...section.lines,
            ...(section.continuation ? [section.continuation] : []),
          ]),
        ].join('\n')

  const contextText = (): string =>
    context.length === 0
      ? ''
      : [
          '## How this workspace is being used',
          ...context.flatMap((section) => [
            '',
            ...(section.heading ? [`### ${section.heading}`] : []),
            ...section.lines,
          ]),
        ].join('\n')

  /*
   * Drops one row from whichever list is currently longest, and says whether
   * there was one to drop.
   *
   * From the tail of that list, and a turn each rather than one list at a time.
   * Each of the three is already in the order that puts its most valuable row
   * first — most recently touched for what is addressed to you and what is
   * offered, longest-waiting for the inbox — so the tail is the row worth least
   * in every one of them, and taking turns stops one list being emptied while
   * another keeps ten.
   *
   * A heading whose rows have all gone is kept: its continuation line is how
   * they are read back.
   */
  const dropLastRow = (): boolean => {
    let longest = -1
    for (let i = 0; i < owed.length; i += 1) {
      if (longest < 0 || owed[i]!.lines.length > owed[longest]!.lines.length) longest = i
    }
    if (longest < 0 || owed[longest]!.lines.length === 0) return false
    owed[longest]!.lines.pop()
    return true
  }

  while (utf8ByteLength(owedText()) > MAX_OWED_BYTES && dropLastRow()) {
    // Bounded by the number of rows; `dropLastRow` returning false ends it.
  }

  const assemble = (): string =>
    [identity, owedText(), rules, contextText()].filter((block) => block !== '').join('\n\n')

  while (utf8ByteLength(assemble()) > MAX_INSTRUCTIONS_BYTES && context.length > 0) context.pop()
  while (utf8ByteLength(assemble()) > MAX_INSTRUCTIONS_BYTES && dropLastRow()) {
    // Same bound, and what is left after it is identity and rules, which the
    // budgets above are chosen to fit.
  }

  return assemble()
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

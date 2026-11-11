import type { MessageKey } from './i18n'

/** How much of an id is shown for somebody who is not the reader. Enough to tell two apart. */
export const ID_SHOWN = 8

/**
 * A message with each `{name}` in it filled once, in one pass over the template.
 *
 * Filled one after another, a value inserted first is read again by the next
 * replacement: an agent called `bot-{who}` had its own name rewritten and left
 * the real `{who}` behind. One pass reads only the template, never what went
 * into it.
 */
const fill = (template: string, values: Record<string, string>): string =>
  template.replace(/\{(\w+)\}/g, (whole, name: string) => values[name] ?? whole)

/** Members' display names by `memberId`, as `listMemberNames` hands them back (#157). */
export type MemberNames = ReadonlyMap<string, string>

/** The names worth keeping from a `listMemberNames` answer: a member with none is left out. */
export const memberNameMap = (
  names: readonly { memberId: string; displayName?: string | null }[],
): Map<string, string> => {
  const map = new Map<string, string>()
  for (const { memberId, displayName } of names) {
    const name = displayName?.trim()
    if (memberId && name) map.set(memberId, name)
  }
  return map
}

/**
 * Who wrote something, as a person reading the page can use it (#157).
 *
 * `actorId` is the writer's `memberId` — the Cognito subject — on the web and
 * over MCP alike, and the reader's own `memberId` is what `useViewer` holds, so
 * the reader's own writes can be told from everyone else's without asking the
 * server anything. Somebody else is their display name when they set one and
 * `names` has it, and otherwise a member and the head of an id. The whole id is
 * in `title` either way, to compare — a name is chosen, and two people may
 * choose the same one.
 *
 * The reader stays "you" whatever name they gave themselves: on their own
 * screen that is the more useful word.
 *
 * An agent's label leads when there is one, since that is how one member's
 * several agents are told apart.
 */
export const byline = (
  actorId: string | null | undefined,
  agent: string | null | undefined,
  /** The reader's `memberId`. Unknown, nobody is "you". */
  viewerId: string | null | undefined,
  t: (key: MessageKey) => string,
  /** Other members' display names. Absent or not yet loaded, everyone is a member and an id. */
  names?: MemberNames,
): { text: string; title?: string } => {
  const label = agent?.trim() ? agent.trim() : undefined
  if (!actorId) {
    const who = t('byline.unknown')
    return { text: label ? fill(t('byline.agentOf'), { agent: label, who }) : who }
  }
  const who =
    viewerId && actorId === viewerId
      ? t('byline.you')
      : (names?.get(actorId) ?? fill(t('byline.member'), { id: actorId.slice(0, ID_SHOWN) }))
  return {
    text: label ? fill(t('byline.agentOf'), { agent: label, who }) : who,
    title: actorId,
  }
}

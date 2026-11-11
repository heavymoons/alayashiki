import type { MessageKey } from './i18n'

/** How much of an id is shown for somebody who is not the reader. Enough to tell two apart. */
export const ID_SHOWN = 8

/**
 * Who wrote something, as a person reading the page can use it (#157).
 *
 * `actorId` is the writer's `memberId` — the Cognito subject — on the web and
 * over MCP alike, and the reader's own `memberId` is what `useViewer` holds, so
 * the reader's own writes can be told from everyone else's without asking the
 * server anything. Other people have no name the reader can see: `displayName`
 * is never written, and the member list is an administrator's. So they are a
 * member and the head of an id, and the whole id is in `title`, to compare.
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
): { text: string; title?: string } => {
  const label = agent?.trim() ? agent.trim() : undefined
  if (!actorId) {
    const who = t('byline.unknown')
    return { text: label ? t('byline.agentOf').replace('{agent}', () => label).replace('{who}', () => who) : who }
  }
  const who =
    viewerId && actorId === viewerId ? t('byline.you') : t('byline.member').replace('{id}', () => actorId.slice(0, ID_SHOWN))
  return {
    text: label ? t('byline.agentOf').replace('{agent}', () => label).replace('{who}', () => who) : who,
    title: actorId,
  }
}

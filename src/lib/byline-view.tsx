'use client'

import { byline } from './byline'
import { useT } from './locale'
import { useViewer } from './viewer'

/** Who wrote something, said for the reader: "you", or a member and the head of their id (#157). */
export const Byline = ({ actorId, agent }: { actorId?: string | null; agent?: string | null }) => {
  const t = useT()
  const viewer = useViewer()
  const { text, title } = byline(actorId, agent, viewer?.memberId, t)
  return <span title={title}>{text}</span>
}

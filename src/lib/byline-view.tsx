'use client'

import { byline } from './byline'
import { useT } from './locale'
import { useMemberNames } from './member-names'
import { useViewer } from './viewer'

/** Who wrote something, said for the reader: "you", their display name, or a member and the head of their id (#157). */
export const Byline = ({ actorId, agent }: { actorId?: string | null; agent?: string | null }) => {
  const t = useT()
  const viewer = useViewer()
  const { names } = useMemberNames()
  const { text, title } = byline(actorId, agent, viewer?.memberId, t, names)
  return <span title={title}>{text}</span>
}

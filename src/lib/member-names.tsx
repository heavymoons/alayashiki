'use client'

import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react'
import type { ReactNode } from 'react'

import { memberNameMap, type MemberNames } from './byline'
import { client } from './client'
import { useViewer } from './viewer'

type MemberNamesState = {
  names: MemberNames
  /** What the reader just saved for themselves, shown without asking the server again. */
  setName: (memberId: string, displayName: string | null) => void
}

const empty: MemberNames = new Map()
const MemberNamesContext = createContext<MemberNamesState>({ names: empty, setName: () => {} })

/**
 * The members' display names, read once per load of the app (#157).
 *
 * Asked only once there is a viewer: `listMemberNames` refuses anybody who is
 * not an active member, and asking for them would only log a refusal. A
 * failure leaves the map empty, which is the display from before names existed
 * — a member and the head of an id — rather than an error on every page.
 *
 * What the reader saves is kept beside what was loaded rather than written into
 * it, so a load that answers after a save cannot put the old name back.
 */
export const MemberNamesProvider = ({ children }: { children: ReactNode }) => {
  const viewer = useViewer()
  const viewerId = viewer?.memberId
  const [loaded, setLoaded] = useState<MemberNames>(empty)
  const [saved, setSaved] = useState<ReadonlyMap<string, string | null>>(new Map())

  useEffect(() => {
    if (!viewerId) return
    let cancelled = false
    void (async () => {
      try {
        const { data, errors } = await client.queries.listMemberNames()
        // AppSync reports failures in `errors` rather than throwing.
        if (errors?.length) {
          console.error('listMemberNames failed', errors)
          return
        }
        if (!cancelled && data) {
          setLoaded(memberNameMap(data.names.filter((name) => name != null)))
        }
      } catch (cause) {
        console.error('listMemberNames failed', cause)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [viewerId])

  const setName = useCallback((memberId: string, displayName: string | null) => {
    setSaved((previous) => new Map(previous).set(memberId, displayName))
  }, [])

  const names = useMemo(() => {
    if (saved.size === 0) return loaded
    const merged = new Map(loaded)
    for (const [memberId, displayName] of saved) {
      if (displayName) merged.set(memberId, displayName)
      else merged.delete(memberId)
    }
    return merged
  }, [loaded, saved])

  const value = useMemo(() => ({ names, setName }), [names, setName])
  return <MemberNamesContext.Provider value={value}>{children}</MemberNamesContext.Provider>
}

export const useMemberNames = (): MemberNamesState => useContext(MemberNamesContext)

'use client'

import { useEffect, useState, type Dispatch, type SetStateAction } from 'react'

import { decodeDraft, drafts, ownsDraft, thisTab, type StoredDraft } from './edit'

/**
 * What another tab does to the draft this screen keeps (#271).
 *
 * A draft in `localStorage` is every tab's, so two tabs open on one page would
 * each write their own over the other's on every keystroke, and the one typed
 * into last would win without anybody seeing the other go. The browser says
 * when another tab writes the key — `storage` fires in every tab of the origin
 * but the one that wrote — and that is all this listens to:
 *
 * - Another tab wrote the draft: this tab stops keeping its own (`elsewhere`)
 *   and says so, with a way to take it back (`setElsewhere(false)`). Its edit
 *   is still on screen and still saveable; only keeping it is paused.
 * - Another tab dropped it — saved, or had nothing left — and this tab may
 *   keep its own again, so it carries on by itself.
 * - A draft on offer and not yet taken follows what is stored, so restoring it
 *   takes what the other tab last wrote, and a draft gone is offered no more.
 *
 * A `sessionStorage` fallback (`drafts`) is one tab's, and fires nothing here.
 */
export const useDraftTabs = (
  key: string,
  setOffer: Dispatch<SetStateAction<StoredDraft | null>>,
): { elsewhere: boolean; setElsewhere: (elsewhere: boolean) => void } => {
  const [elsewhere, setElsewhere] = useState(false)

  useEffect(() => {
    setElsewhere(false)
    const storage = drafts()
    if (!storage) return
    const tabId = thisTab()
    const heard = (event: StorageEvent) => {
      // A null key is the whole storage cleared, which drops this draft too.
      if (event.storageArea !== storage || (event.key !== null && event.key !== key)) return
      const stored = event.key === null ? null : decodeDraft(event.newValue)
      setOffer((before) => (before ? stored : before))
      setElsewhere(!ownsDraft(stored, tabId))
    }
    window.addEventListener('storage', heard)
    return () => window.removeEventListener('storage', heard)
  }, [key, setOffer])

  return { elsewhere, setElsewhere }
}

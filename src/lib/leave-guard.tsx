'use client'

import Link from 'next/link'
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  type ComponentProps,
  type RefObject,
  type ReactNode,
} from 'react'

import { useT } from './locale'

/**
 * Whether leaving the screen now would lose an edit (#129 §1b-2 8).
 *
 * Three ways out, three answers:
 *
 * - Closing or reloading the tab unloads the document, and `beforeunload` is
 *   the browser's own question.
 * - A link inside the app unloads nothing — the App Router swaps the screen —
 *   so `beforeunload` never fires. Each link that can be reached from an edit
 *   (the header, the menu, a link in the preview) asks here first, through
 *   `Link`'s `onNavigate`, and is cancelled if the person says no.
 * - Back and forward cannot be stopped in the App Router at all. The edit
 *   screen keeps its draft in the browser's storage instead (`drafts` in
 *   `edit.ts`), which also outlives a tab closed without asking (#271).
 *
 * A ref rather than state: nothing is drawn differently for being dirty, and
 * the header should not re-render on every keystroke of the editor.
 */
const GuardContext = createContext<RefObject<boolean> | null>(null)

export const LeaveGuardProvider = ({ children }: { children: ReactNode }) => {
  const dirty = useRef(false)
  return <GuardContext.Provider value={dirty}>{children}</GuardContext.Provider>
}

/**
 * Marks the screen as holding unsaved work while `dirty` is true. Returns
 * `release`, called once a save has succeeded and before navigating, so the
 * screen it goes to is reached without a question.
 */
export const useLeaveGuard = (dirty: boolean): (() => void) => {
  const guard = useContext(GuardContext)
  const released = useRef(false)

  useEffect(() => {
    if (!guard) return
    guard.current = dirty && !released.current
    return () => {
      guard.current = false
    }
  }, [guard, dirty])

  useEffect(() => {
    if (!dirty) return
    const warn = (event: BeforeUnloadEvent) => {
      if (released.current) return
      event.preventDefault()
      // Older browsers ask only when this is set; the text is not shown.
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [dirty])

  return useCallback(() => {
    released.current = true
    if (guard) guard.current = false
  }, [guard])
}

/** What a link does before it navigates: ask, and cancel if the answer is no. */
export const useConfirmLeave = (): ((event: { preventDefault: () => void }) => void) => {
  const guard = useContext(GuardContext)
  const t = useT()
  return useCallback(
    (event) => {
      if (guard?.current && !window.confirm(t('edit.leaveConfirm'))) event.preventDefault()
    },
    [guard, t],
  )
}

/** `Link`, asking first when the screen holds unsaved work. */
export const GuardedLink = ({ onNavigate, ...props }: ComponentProps<typeof Link>) => {
  const confirmLeave = useConfirmLeave()
  return (
    <Link
      {...props}
      onNavigate={(event) => {
        confirmLeave(event)
        onNavigate?.(event)
      }}
    />
  )
}

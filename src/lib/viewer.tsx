'use client'

import { createContext, useContext } from 'react'
import type { ReactNode } from 'react'
import { usePathname } from 'next/navigation'

import type { Viewer } from './client'
import { useT } from './locale'

/**
 * The viewer the server already resolved.
 *
 * A page reads this rather than asking again. What it holds is identity, not
 * permission: `role` decides which links are worth showing, and never whether a
 * request is allowed — the API answers that, for the web and for MCP alike.
 */
const ViewerContext = createContext<Viewer | null>(null)

export const ViewerProvider = ({
  viewer,
  unavailable,
  children,
}: {
  viewer: Viewer | null
  unavailable: boolean
  children: ReactNode
}) => {
  const pathname = usePathname()
  const t = useT()
  const showFailure = unavailable && pathname !== '/'
  return (
    <ViewerContext.Provider value={viewer}>
      <div hidden={showFailure} style={{ display: showFailure ? 'none' : 'contents' }}>{children}</div>
      {showFailure && (
        <main className="shell">
          <p>{t('common.viewerUnavailable')}</p>
          <button type="button" onClick={() => window.location.reload()}>{t('common.retry')}</button>
        </main>
      )}
    </ViewerContext.Provider>
  )
}

export const useViewer = (): Viewer | null => useContext(ViewerContext)

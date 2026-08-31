'use client'

import { createContext, useContext } from 'react'
import type { ReactNode } from 'react'

import type { Viewer } from './client'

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
  children,
}: {
  viewer: Viewer | null
  children: ReactNode
}) => <ViewerContext.Provider value={viewer}>{children}</ViewerContext.Provider>

export const useViewer = (): Viewer | null => useContext(ViewerContext)

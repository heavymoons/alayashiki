'use client'

import { getCurrentUser } from 'aws-amplify/auth'

import { fetchViewer } from './client'
import type { Viewer } from './client'

/**
 * Why a screen has no viewer, kept apart on purpose.
 *
 * "Not signed in" and "the membership lookup failed" look identical to a user
 * and mean opposite things to whoever has to fix it, so they are never
 * collapsed into one state here.
 */
export type Session =
  | { kind: 'loading' }
  | { kind: 'anonymous' }
  | { kind: 'failed'; message: string }
  | { kind: 'signedIn'; viewer: Viewer | null }

/**
 * A session lives in the tab: a reload keeps it, closing the tab ends it, and a
 * new tab starts without one.
 */
export const loadSession = async (): Promise<Session> => {
  try {
    await getCurrentUser()
  } catch {
    return { kind: 'anonymous' }
  }

  try {
    return { kind: 'signedIn', viewer: await fetchViewer() }
  } catch (cause) {
    return { kind: 'failed', message: cause instanceof Error ? cause.message : String(cause) }
  }
}

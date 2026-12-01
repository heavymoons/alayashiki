import type { Metadata } from 'next'
import type { ReactNode } from 'react'

import { LeaveGuardProvider } from '@/lib/leave-guard'
import { localeOnServer } from '@/lib/locale-server'
import { LocaleProvider } from '@/lib/locale'
import { MemberNamesProvider } from '@/lib/member-names'
import { viewerOnServer } from '@/lib/viewer-server'
import { ViewerProvider } from '@/lib/viewer'

import './globals.css'

export const metadata: Metadata = {
  title: 'alayashiki',
  description: 'Your serverless backend for AI agents',
}

/**
 * Who is asking is resolved here, once, and handed down.
 *
 * The alternative — every page asking for itself — is a rule each new page has
 * to remember, and the page that forgets is the one that renders as though
 * nobody is signed in.
 *
 * What is handed down is identity. Nothing below decides access from it: the
 * data API refuses what must be refused, for this app and for the MCP tools
 * with the same code.
 */
export default async function RootLayout({ children }: { children: ReactNode }) {
  const { viewer, unavailable } = await viewerOnServer()
  const locale = await localeOnServer(viewer)

  return (
    <html lang={locale}>
      <body>
        <LocaleProvider locale={locale}>
          <ViewerProvider viewer={viewer} unavailable={unavailable}>
            <MemberNamesProvider>
              <LeaveGuardProvider>{children}</LeaveGuardProvider>
            </MemberNamesProvider>
          </ViewerProvider>
        </LocaleProvider>
      </body>
    </html>
  )
}

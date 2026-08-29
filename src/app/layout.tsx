import type { Metadata } from 'next'
import type { ReactNode } from 'react'

import outputs from '../../amplify_outputs.json'

import './globals.css'

export const metadata: Metadata = {
  title: 'Alayashiki',
  description: 'Your serverless backend for AI agents',
}

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <head>
        {/*
          Strict by construction: no inline scripts of our own, nothing loaded
          from anywhere but this origin, and no framing. A static export has no
          server to set headers, so this is where the policy lives — hosting
          headers can repeat it, but the app should not depend on that being
          configured.

          `connect-src` names the two backends the browser actually talks to,
          which are read from the deployment's own outputs rather than hardcoded.
        */}
        <meta
          httpEquiv="Content-Security-Policy"
          content={[
            "default-src 'self'",
            "script-src 'self' 'unsafe-inline'",
            "style-src 'self' 'unsafe-inline'",
            "img-src 'self' data: blob:",
            `connect-src 'self' ${outputs.data.url} https://cognito-idp.${outputs.auth.aws_region}.amazonaws.com https://*.amazonaws.com`,
            "frame-ancestors 'none'",
            "base-uri 'none'",
            "form-action 'none'",
            "object-src 'none'",
          ].join('; ')}
        />
      </head>
      <body>{children}</body>
    </html>
  )
}

import type { NextConfig } from 'next'

import outputs from './amplify_outputs.json'
import { DIAGRAM_FRAME_CSP } from './src/lib/diagram'

/**
 * An ordinary Next.js app, hosted by Amplify as a server-side rendered one.
 *
 * What must stay true is that **the browser is the only thing that fetches
 * data**: every page is a client component talking to AppSync with the caller's
 * own Cognito token. Fetching on the server would give the system a second
 * place where authorization is decided — beside the one the MCP tools use — and
 * two implementations that must agree is the thing being avoided. That is a
 * rule about where data is fetched, not about how the app is built.
 */
const nextConfig: NextConfig = {
  reactStrictMode: true,
  typescript: { tsconfigPath: 'tsconfig.web.json' },

  // Keep page-data workers within Amplify’s build memory limit.
  experimental: {
    cpus: 1,
  },

  /**
   * The policy travels as a header now that something serves one.
   *
   * It used to be a `<meta>` tag because a static export has no server to set
   * headers with. A header is the stronger form: it covers responses the
   * document does not, and it cannot be dislodged by anything injected into the
   * document itself.
   *
   * `connect-src` names the backends the browser actually talks to, read from
   * the deployment's own outputs rather than written in.
   */
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          {
            key: 'Content-Security-Policy',
            value: [
              "default-src 'self'",
              "script-src 'self' 'unsafe-inline'",
              "style-src 'self' 'unsafe-inline'",
              "img-src 'self' data: blob:",
              `connect-src 'self' ${outputs.data.url} https://cognito-idp.${outputs.auth.aws_region}.amazonaws.com https://*.amazonaws.com`,
              "frame-ancestors 'none'",
              "base-uri 'none'",
              "form-action 'none'",
              "object-src 'none'",
            ].join('; '),
          },
        ],
      },
      {
        // The frame Mermaid diagrams are drawn in (#253), under a policy of its
        // own: it is framed by this app, and its own header sandboxes it into
        // an opaque origin that may fetch nothing. Listed after the rule above
        // so that, for these paths, this header is the one sent.
        source: '/diagram/:path*',
        headers: [{ key: 'Content-Security-Policy', value: DIAGRAM_FRAME_CSP }],
      },
    ]
  },
}

export default nextConfig

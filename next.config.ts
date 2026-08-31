import type { NextConfig } from 'next'

// Static export: there is no public surface and no SEO, so nothing needs SSR.
// The browser holds a Cognito token and never AWS credentials.
const nextConfig: NextConfig = {
  output: 'export',
  reactStrictMode: true,
  images: { unoptimized: true },
}

export default nextConfig

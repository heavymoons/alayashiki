import { NextRequest, NextResponse } from 'next/server'
import { afterEach, describe, expect, it, vi } from 'vitest'

const { getCurrentUser, adapter } = vi.hoisted(() => ({
  getCurrentUser: vi.fn(),
  adapter: { refreshedCookie: false },
}))

vi.mock('aws-amplify/auth/server', () => ({ getCurrentUser }))
// Stands in for the adapter: on a refresh it writes the new tokens to the
// response it was handed, which is all this test needs of it.
vi.mock('@/lib/amplify-server', () => ({
  runWithAmplifyServerContext: async ({
    nextServerContext,
    operation,
  }: {
    nextServerContext: { response: NextResponse }
    operation: (spec: unknown) => Promise<boolean>
  }) => {
    if (adapter.refreshedCookie) {
      nextServerContext.response.cookies.set('refreshed', 'new-token')
    }
    return operation({})
  },
}))

import { DIAGRAM_FRAME_PATH } from './lib/diagram'
import { config, middleware } from './middleware'

const request = (path: string) => new NextRequest(`https://wiki.example.com${path}`)

afterEach(() => {
  vi.restoreAllMocks()
  getCurrentUser.mockReset()
  adapter.refreshedCookie = false
})

describe('the gate', () => {
  it('lets a signed-in request through with the cookies the refresh wrote (#200)', async () => {
    getCurrentUser.mockResolvedValue({ username: 'member', userId: 'user' })
    adapter.refreshedCookie = true

    const response = await middleware(request('/pages'))

    expect(response.headers.get('location')).toBeNull()
    expect(response.cookies.get('refreshed')?.value).toBe('new-token')
  })

  it('sends an anonymous request to the front door without logging', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    getCurrentUser.mockRejectedValue(Object.assign(new Error('No session'), { name: 'UserUnAuthenticatedException' }))

    const response = await middleware(request('/page?title=Home'))

    const location = new URL(response.headers.get('location')!)
    expect(location.pathname).toBe('/')
    expect(location.searchParams.get('next')).toBe('/page?title=Home')
    expect(error).not.toHaveBeenCalled()
  })

  it('logs a failed session check, then keeps the gate closed', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    getCurrentUser.mockRejectedValue(
      Object.assign(new Error('Rate exceeded'), { name: 'TooManyRequestsException' }),
    )

    const response = await middleware(request('/page?title=secret'))

    const location = new URL(response.headers.get('location')!)
    expect(location.searchParams.get('next')).toBe('/page?title=secret')
    expect(error).toHaveBeenCalledTimes(1)
    expect(error).toHaveBeenCalledWith(JSON.stringify({ event: 'middleware.session_failed', kind: 'throttled' }))
  })

  it('logs nothing of an error or a request that carries secrets, only a fixed kind (#200 review)', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const token = 'eyJraWQiOiJzZWNyZXQifQ.eyJzdWIiOiJ1c2VyIn0.c2lnbmF0dXJl'
    const leaky = Object.assign(
      new Error(`refresh failed for https://cognito-idp.example.com/?refresh_token=${token} cookie=${token}`),
      { name: `NotAuthorizedException: ${token}`, cause: { token } },
    )
    getCurrentUser.mockRejectedValue(leaky)

    await middleware(request(`/${token}/page?title=secret&access_token=${token}`))
    // And a thrown value that is not an Error at all.
    getCurrentUser.mockRejectedValue(`raw ${token}`)
    await middleware(request('/pages'))

    expect(error).toHaveBeenCalledTimes(2)
    const logged = error.mock.calls.map((call) => call.map(String).join(' '))
    for (const line of logged) {
      expect(line).not.toContain(token)
      expect(line).not.toContain('cognito-idp')
      expect(line).not.toContain('secret')
      expect(line).not.toContain('refresh_token')
    }
    expect(logged).toEqual([
      JSON.stringify({ event: 'middleware.session_failed', kind: 'notAuthorized' }),
      JSON.stringify({ event: 'middleware.session_failed', kind: 'other' }),
    ])
  })
})

describe('what the gate stands in front of', () => {
  // Next reads the matcher as a path pattern; this one is a single group, which
  // reads the same as a regular expression anchored at both ends.
  const gated = (path: string) => path === '/page' || path.startsWith('/page/') || new RegExp(`^${config.matcher[1]}$`).test(path)

  it('leaves the diagram frame and its scripts outside it (#253)', () => {
    expect(DIAGRAM_FRAME_PATH.startsWith('/diagram/')).toBe(true)
    for (const path of [DIAGRAM_FRAME_PATH, '/diagram/frame.js', '/diagram/mermaid.min.js']) {
      expect(gated(path), path).toBe(false)
    }
  })

  it('still stands in front of every page, including ones whose names start alike', () => {
    for (const path of ['/pages', '/page', '/page/edit', '/page/photo.png', '/diagrams', '/diagram', '/admin/diagram/x']) {
      expect(gated(path), path).toBe(true)
    }
    expect(gated('/')).toBe(false)
  })
})

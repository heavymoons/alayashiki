import { afterEach, expect, it, vi } from 'vitest'

const { getViewer, getCurrentUser } = vi.hoisted(() => ({ getViewer: vi.fn(), getCurrentUser: vi.fn() }))
vi.mock('next/headers', () => ({ cookies: vi.fn() }))
vi.mock('aws-amplify/auth/server', () => ({ getCurrentUser }))
vi.mock('./amplify-server', () => ({
  runWithAmplifyServerContext: ({ operation }: { operation: (context: unknown) => unknown }) => operation({}),
}))
vi.mock('@aws-amplify/adapter-nextjs/data', () => ({
  generateServerClientUsingCookies: () => ({ queries: { getViewer } }),
}))

import { viewerOnServer } from './viewer-server'

afterEach(() => {
  getViewer.mockReset()
  getCurrentUser.mockReset()
  vi.restoreAllMocks()
})

it('distinguishes a member and a successful non-member lookup', async () => {
  const viewer = { role: 'member' }
  getViewer.mockResolvedValueOnce({ data: viewer }).mockResolvedValueOnce({ data: null })
  expect(await viewerOnServer()).toEqual({ viewer, unavailable: false })
  expect(await viewerOnServer()).toEqual({ viewer: null, unavailable: false })
})

it('marks GraphQL failures unavailable without logging their contents', async () => {
  const error = vi.spyOn(console, 'error').mockImplementation(() => {})
  getViewer.mockResolvedValue({ data: null, errors: [{ message: 'private-token' }] })
  expect(await viewerOnServer()).toEqual({ viewer: null, unavailable: true })
  expect(error).toHaveBeenCalledWith(JSON.stringify({ event: 'viewer.server_unavailable', stage: 'graphql' }))
  expect(JSON.stringify(error.mock.calls)).not.toContain('private-token')
})

it('marks a response without data unavailable', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  getViewer.mockResolvedValue({})
  expect(await viewerOnServer()).toEqual({ viewer: null, unavailable: true })
})

it('marks thrown failures unavailable without logging their contents', async () => {
  const error = vi.spyOn(console, 'error').mockImplementation(() => {})
  getViewer.mockRejectedValue(new Error('private-token'))
  expect(await viewerOnServer()).toEqual({ viewer: null, unavailable: true })
  expect(error).toHaveBeenCalledWith(JSON.stringify({ event: 'viewer.server_unavailable', stage: 'thrown' }))
  expect(JSON.stringify(error.mock.calls)).not.toContain('private-token')
})

it('does not report an anonymous front-door visit as a service failure', async () => {
  const error = vi.spyOn(console, 'error').mockImplementation(() => {})
  getViewer.mockRejectedValue(new Error('no tokens'))
  getCurrentUser.mockRejectedValue(Object.assign(new Error('no session'), { name: 'UserUnAuthenticatedException' }))
  expect(await viewerOnServer()).toEqual({ viewer: null, unavailable: false })
  expect(error).not.toHaveBeenCalled()
})

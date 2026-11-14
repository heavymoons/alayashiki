import { afterEach, describe, expect, it, vi } from 'vitest'

import { onlyWhileCurrent, sendFile } from './file-upload'
import type { UploadSteps } from './file-upload'

/**
 * What each answer of an upload's three steps leaves the screen to do (#208,
 * #209 review), with the steps faked: no browser, bucket or server.
 */
const WORDS = { uploadFailed: 'did not go through', unconfirmed: 'sent, but confirming failed: {reason}.' }
const GRANTED = { data: { fileId: 'f-1', uploadUrl: 'https://bucket.example/put', uploadHeaders: [] } }

const steps = (overrides: Partial<UploadSteps> = {}) => {
  const calls: string[] = []
  const all: UploadSteps = {
    request: async () => (calls.push('request'), GRANTED),
    put: async () => (calls.push('put'), { ok: true, status: 200 }),
    confirm: async () => (calls.push('confirm'), {}),
    ...overrides,
  }
  return { calls, all }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('an upload, step by step', () => {
  it('reads the page again with nothing to say when every step answered', async () => {
    const { calls, all } = steps()
    expect(await sendFile(all, WORDS)).toEqual({ kind: 'sent', notice: null })
    expect(calls).toEqual(['request', 'put', 'confirm'])
  })

  it('stops, and says why, when the row could not be written — sending nothing', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const put = vi.fn()
    const { all } = steps({ request: async () => ({ errors: [{ message: 'invalid: too large' }] }), put })
    expect(await sendFile(all, WORDS)).toEqual({ kind: 'stopped', message: 'invalid: too large' })
    expect(put).not.toHaveBeenCalled()
  })

  it('stops with the status when the bucket refused the bytes — confirming nothing', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const confirm = vi.fn()
    const { all } = steps({ put: async () => ({ ok: false, status: 403 }), confirm })
    expect(await sendFile(all, WORDS)).toEqual({ kind: 'stopped', message: 'did not go through (403)' })
    expect(confirm).not.toHaveBeenCalled()
  })

  it('stops when the bytes never left, the connection gone during the PUT', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const { all } = steps({ put: async () => Promise.reject(new TypeError('Failed to fetch')) })
    expect(await sendFile(all, WORDS)).toEqual({ kind: 'stopped', message: 'Failed to fetch' })
  })

  it('reads the page again and says why when the bytes went but confirming answered with errors', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const { all } = steps({ confirm: async () => ({ errors: [{ message: 'Rate exceeded' }] }) })
    expect(await sendFile(all, WORDS)).toEqual({ kind: 'sent', notice: 'sent, but confirming failed: Rate exceeded.' })
  })

  it('reads the page again and says why when the bytes went but confirming never answered (#209 review)', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const { all } = steps({ confirm: async () => Promise.reject(new TypeError('Failed to fetch')) })
    expect(await sendFile(all, WORDS)).toEqual({ kind: 'sent', notice: 'sent, but confirming failed: Failed to fetch.' })
  })

  it('still says the confirmation failed when what it threw carries no message', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const { all } = steps({ confirm: async () => Promise.reject('gone') })
    expect(await sendFile(all, WORDS)).toEqual({ kind: 'sent', notice: 'sent, but confirming failed: fileUrl failed.' })
  })
})

describe('an answer that comes after the page was left (#209 review)', () => {
  it('is acted on while the page it started on is still shown', () => {
    const shown = 1
    const seen: (string | null)[] = []
    const onChanged = onlyWhileCurrent(() => shown, shown, (notice: string | null) => seen.push(notice))
    onChanged('from page one')
    expect(seen).toEqual(['from page one'])
  })

  it('does nothing once another page has been opened, however late it comes', () => {
    let shown = 1
    const seen: (string | null)[] = []
    // Made while page one was shown, as the files section's callback is.
    const fromPageOne = onlyWhileCurrent(() => shown, shown, (notice: string | null) => seen.push(notice))
    shown += 1
    fromPageOne('from page one')
    fromPageOne(null)
    expect(seen).toEqual([])
    // Page two's own callback is unaffected.
    onlyWhileCurrent(() => shown, shown, (notice: string | null) => seen.push(notice))('from page two')
    expect(seen).toEqual(['from page two'])
  })
})

import { afterEach, describe, expect, it, vi } from 'vitest'

import { onlyWhileCurrent, sendFile, uploadStarter } from './file-upload'
import type { UploadSteps } from './file-upload'
import { translate } from './i18n'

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

describe('what the screen says when confirming went unanswered, in each language (#209 review)', () => {
  // `fileUrl` may have marked the file ready before its answer was lost, so
  // the notice says the outcome is unknown — not that the file stays pending —
  // and still names why the answer did not come.
  const words = (locale: 'en' | 'ja') => ({
    uploadFailed: translate('files.uploadFailed', locale),
    unconfirmed: translate('files.unconfirmed', locale),
  })

  it.each([
    ['en', 'not known', 'stays “not uploaded yet”'],
    ['ja', '分かりません', '確認できるまで'],
  ] as const)('in %s, keeps the reason and does not say the file stays pending', async (locale, unknown, claim) => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const lost = steps({ confirm: async () => Promise.reject(new TypeError('Failed to fetch')) })
    const refused = steps({ confirm: async () => ({ errors: [{ message: 'Rate exceeded' }] }) })
    for (const [all, reason] of [
      [lost.all, 'Failed to fetch'],
      [refused.all, 'Rate exceeded'],
    ] as const) {
      const outcome = await sendFile(all, words(locale))
      expect(outcome.kind).toBe('sent')
      const notice = outcome.kind === 'sent' ? outcome.notice : null
      expect(notice).toContain(reason)
      expect(notice).toContain(unknown)
      expect(notice).toContain(translate('files.pending', locale))
      expect(notice).not.toContain(claim)
      expect(notice).not.toContain('{reason}')
    }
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

describe('the notice an upload leaves, as the page keeps it (#209 review)', () => {
  // The page, faked: the notice it keeps, how often it was read again, which
  // address it shows, and the uploads it has counted. Each read takes the
  // files section down, so what the section draws after one is only what the
  // page hands it: `drawn`. `render` is the starter the page makes on every
  // render, as page.tsx does — one read later, it is a new one.
  const page = () => {
    const state = { notice: null as string | null, reads: 0, shown: 1 }
    const uploads = { current: 0 }
    const render = () =>
      uploadStarter(() => state.shown, state.shown, {
        setNotice: (notice) => {
          state.notice = notice
        },
        reload: () => {
          state.reads += 1
        },
        uploads,
      })
    const drawn = () => state.notice
    return { state, render, drawn }
  }

  it('keeps what an upload said across the read that follows it', () => {
    const { state, render, drawn } = page()
    render()()('sent, but confirming failed: Rate exceeded.')
    expect(state.reads).toBe(1)
    expect(drawn()).toBe('sent, but confirming failed: Rate exceeded.')
  })

  it('drops it when another upload starts, and it stays dropped through a later read', () => {
    const { state, render, drawn } = page()
    render()()('sent, but confirming failed: Rate exceeded.')
    // The next upload stops before sending anything — an empty file, one too
    // large, requestFileUpload refused — so only its start reached the page.
    render()()
    // A comment posted afterwards reads the page again, and the section is
    // drawn anew from what the page keeps.
    state.reads += 1
    expect(drawn()).toBeNull()
  })

  it('keeps the latest upload’s notice when an earlier one, outrun by a read of the page, answers after it', () => {
    const { state, render, drawn } = page()
    // A starts; a comment posted meanwhile reads the page again, and the
    // section drawn anew is no longer busy, so B starts while A is out.
    const sentA = render()()
    state.reads += 1
    const sentB = render()()
    sentB('B: confirming failed: Rate exceeded.')
    sentA('A: confirming failed: Failed to fetch.')
    expect(drawn()).toBe('B: confirming failed: Rate exceeded.')
    // A's file is still listed: its answer reads the page again.
    expect(state.reads).toBe(3)
  })

  it('leaves the notice to the latest upload when an earlier one answers while it is still out', () => {
    const { render, drawn } = page()
    const sentA = render()()
    const sentB = render()()
    sentA('A: confirming failed: Failed to fetch.')
    expect(drawn()).toBeNull()
    sentB(null)
    expect(drawn()).toBeNull()
  })

  it('touches nothing on the page opened since, from an upload begun on the one before', () => {
    const { state, render, drawn } = page()
    const onPageOne = render()
    const sentOnPageOne = onPageOne()
    state.shown += 1
    render()()('about page two')
    onPageOne()('started on page one, late')
    sentOnPageOne('about page one')
    expect(state.reads).toBe(1)
    expect(drawn()).toBe('about page two')
  })
})

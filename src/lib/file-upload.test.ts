import { afterEach, describe, expect, it, vi } from 'vitest'

import { NO_UPLOAD, onlyWhileCurrent, sendFile, uploadStarter } from './file-upload'
import type { UploadOutcome, UploadSteps } from './file-upload'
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

describe('an upload, as the page keeps it across its reads (#208, #209 review)', () => {
  // The page, faked as page.tsx keeps it: what it shows of its upload, how
  // often it was read again, and which address it shows. Every read takes the
  // files section down and draws it anew from what the page hands it, so
  // `section` is all the section shows: the input, closed while an upload is
  // out, and the notice. `render` is the starter the page makes on each render.
  const UNCONFIRMED: UploadOutcome = { kind: 'sent', notice: 'sent, but confirming failed: Failed to fetch.' }
  const page = () => {
    const state = { upload: NO_UPLOAD, reads: 0, shown: 1 }
    const render = () =>
      uploadStarter(() => state.shown, state.shown, {
        show: (upload) => {
          state.upload = upload
        },
        reload: () => {
          state.reads += 1
        },
      })
    // A comment posted, a status changed: the page is read again.
    const readAgain = () => {
      state.reads += 1
    }
    // Another page opened: page.tsx moves the address on and starts over.
    const open = () => {
      state.shown += 1
      state.upload = NO_UPLOAD
    }
    const section = () => ({ inputClosed: state.upload.busy, notice: state.upload.notice })
    return { state, render, readAgain, open, section }
  }

  it('keeps the input closed through a read made while a file is going up, so a second one cannot start', () => {
    const { render, readAgain, section } = page()
    render()()
    expect(section()).toEqual({ inputClosed: true, notice: null })
    readAgain()
    expect(section()).toEqual({ inputClosed: true, notice: null })
  })

  it('shows why confirming failed even when the page was read meanwhile, and keeps it through later reads', () => {
    const { state, render, readAgain, section } = page()
    const finishedA = render()()
    readAgain()
    finishedA(UNCONFIRMED)
    // Its own read, to list the file, then a comment's.
    expect(state.reads).toBe(2)
    readAgain()
    expect(section()).toEqual({ inputClosed: false, notice: 'sent, but confirming failed: Failed to fetch.' })
  })

  it.each([
    ['refused by the server', { kind: 'stopped', message: 'invalid: too large' }],
    ['refused before sending', { kind: 'stopped', message: 'A file may be at most 25 MiB.' }],
  ] as const)('shows why it stopped (%s) across a read, reading nothing itself', (_why, outcome) => {
    const { state, render, readAgain, section } = page()
    const finished = render()()
    readAgain()
    finished(outcome)
    readAgain()
    expect(state.reads).toBe(2)
    expect(section()).toEqual({ inputClosed: false, notice: outcome.message })
  })

  it('drops the last notice when the next upload starts, however that one then ends', () => {
    const { render, readAgain, section } = page()
    render()()(UNCONFIRMED)
    const finishedB = render()()
    expect(section()).toEqual({ inputClosed: true, notice: null })
    finishedB({ kind: 'sent', notice: null })
    readAgain()
    expect(section()).toEqual({ inputClosed: false, notice: null })
  })

  it('starts the page opened next with the input open, and an upload from the one before touches nothing there', () => {
    const { state, render, open, section } = page()
    const onPageOne = render()
    const finishedOnPageOne = onPageOne()
    open()
    expect(section()).toEqual({ inputClosed: false, notice: null })
    const finishedOnPageTwo = render()()
    finishedOnPageOne(UNCONFIRMED)
    onPageOne()
    expect(section()).toEqual({ inputClosed: true, notice: null })
    expect(state.reads).toBe(0)
    finishedOnPageTwo({ kind: 'sent', notice: 'about page two' })
    expect(section()).toEqual({ inputClosed: false, notice: 'about page two' })
    expect(state.reads).toBe(1)
  })
})

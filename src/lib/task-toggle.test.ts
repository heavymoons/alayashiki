import { describe, expect, it, vi } from 'vitest'

import type { EditArguments } from './edit'
import { runTaskToggle, saveTaskToggle, toggleTask, type ShownPage, type ToggleOutcome, type WritePage } from './task-toggle'

describe('flipping one task marker', () => {
  const body = '# Plan\n- [ ] one\n- [x] two\n- [X] three\n- [ ] four'
  const at = (text: string, line: string) => text.indexOf(line)

  it('flips the marker at the offset, and only that one', () => {
    expect(toggleTask(body, at(body, '[ ] four'), false)).toBe('# Plan\n- [ ] one\n- [x] two\n- [X] three\n- [x] four')
    expect(toggleTask(body, at(body, '[x] two'), true)).toBe('# Plan\n- [ ] one\n- [ ] two\n- [X] three\n- [ ] four')
    expect(toggleTask(body, at(body, '[ ] one'), false)).toBe('# Plan\n- [x] one\n- [x] two\n- [X] three\n- [ ] four')
  })

  it('reads [X] as ticked, and unticks it to [ ]', () => {
    expect(toggleTask(body, at(body, '[X] three'), true)).toBe('# Plan\n- [ ] one\n- [x] two\n- [ ] three\n- [ ] four')
  })

  it('refuses when the text at the offset is not the marker drawn', () => {
    // Ticked where the box said unticked, and the other way round.
    expect(toggleTask(body, at(body, '[x] two'), false)).toBeNull()
    expect(toggleTask(body, at(body, '[ ] one'), true)).toBeNull()
    // Not a marker at all, past the end, or no place.
    expect(toggleTask(body, 0, false)).toBeNull()
    expect(toggleTask(body, at(body, '[ ] one') + 1, false)).toBeNull()
    expect(toggleTask(body, body.length, false)).toBeNull()
    expect(toggleTask(body, body.length - 2, false)).toBeNull()
    expect(toggleTask(body, -1, false)).toBeNull()
    expect(toggleTask(body, 1.5, false)).toBeNull()
  })

  it('leaves every other character as it was, CRLF line endings included', () => {
    const crlf = 'a\r\n\r\n- [ ] one\r\n- [x] two\r\n  trailing  \r\n'
    const flipped = toggleTask(crlf, crlf.indexOf('[x]'), true)
    expect(flipped).toBe('a\r\n\r\n- [ ] one\r\n- [ ] two\r\n  trailing  \r\n')
    expect(flipped!.length).toBe(crlf.length)
  })
})

describe('saving a ticked box', () => {
  const page: ShownPage = {
    pageId: 'p1',
    currentRevisionId: 'r7',
    content: '- [ ] one\n- [x] two',
    title: 'Plan',
    type: 'issue',
    status: 'active',
  }
  const answering = (answer: Awaited<ReturnType<WritePage>> | Error) => {
    const sent: EditArguments[] = []
    const write: WritePage = async (args) => {
      sent.push(args)
      if (answer instanceof Error) throw answer
      return answer
    }
    return { sent, write }
  }

  it('sends only the new content, against the revision shown, with no summary', async () => {
    const { sent, write } = answering({ data: { pageId: 'p1' } })
    expect(await saveTaskToggle({ page, offset: 2, checked: false, write })).toEqual({ kind: 'saved' })
    expect(sent).toEqual([{ pageId: 'p1', expectedRevisionId: 'r7', content: '- [x] one\n- [x] two' }])
  })

  it('is a conflict, and nothing more, when somebody wrote first', async () => {
    const { write } = answering({ errors: [{ message: 'conflict: the page changed since r7' }] })
    expect(await saveTaskToggle({ page, offset: 12, checked: true, write })).toEqual({ kind: 'conflict' })
  })

  it('sends nothing, and is a conflict, when the shown text has no such marker', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { sent, write } = answering({ data: {} })
    expect(await saveTaskToggle({ page, offset: 12, checked: false, write })).toEqual({ kind: 'conflict' })
    expect(sent).toEqual([])
    error.mockRestore()
  })

  it('is gone when the page was deleted or is being purged meanwhile', async () => {
    const { write } = answering({ errors: [{ message: 'gone: this page is being purged' }] })
    expect(await saveTaskToggle({ page, offset: 2, checked: false, write })).toEqual({ kind: 'gone' })
  })

  it('fails with the message for any other refusal, an empty answer or a throw, and logs it', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const refused = answering({ errors: [{ message: 'Rate exceeded' }] })
    expect(await saveTaskToggle({ page, offset: 2, checked: false, write: refused.write })).toEqual({
      kind: 'failed',
      message: 'Rate exceeded',
    })
    const empty = answering({ data: null })
    expect(await saveTaskToggle({ page, offset: 2, checked: false, write: empty.write })).toEqual({
      kind: 'failed',
      message: 'writePage answered nothing',
    })
    const thrown = answering(new Error('Network error'))
    expect(await saveTaskToggle({ page, offset: 2, checked: false, write: thrown.write })).toEqual({
      kind: 'failed',
      message: 'Network error',
    })
    expect(error).toHaveBeenCalledTimes(3)
    error.mockRestore()
  })
})

/**
 * The order of events around one tick (#276 review): a read of the same page
 * landing while the write is out — an upload finishing — must not drop the
 * answer, or the server is written and the screen stays on the older read.
 */
describe('runTaskToggle', () => {
  const harness = (save: () => Promise<ToggleOutcome>) => {
    const log: string[] = []
    let address = 1
    const run = runTaskToggle({
      save: async () => {
        log.push('save')
        return save()
      },
      stillHere: () => address === 1,
      hold: () => log.push('hold'),
      release: () => log.push('release'),
      notice: (outcome) => log.push(`notice:${outcome.kind}`),
      reload: () => log.push('reload'),
    })
    return { log, run, leave: () => (address = 2) }
  }

  it('reads the page again once saved, though an upload read it again while the write was out', async () => {
    let answer!: (outcome: ToggleOutcome) => void
    const { log, run } = harness(() => new Promise((resolve) => (answer = resolve)))
    // The upload's own read of the page, mid-write: same address, so not leaving.
    log.push('upload-reload')
    answer({ kind: 'saved' })
    expect(await run).toEqual({ kind: 'saved' })
    expect(log).toEqual(['hold', 'save', 'upload-reload', 'release', 'notice:saved', 'reload'])
  })

  it('says the page changed and reads it again on a conflict', async () => {
    const { log, run } = harness(async () => ({ kind: 'conflict' }))
    expect(await run).toEqual({ kind: 'conflict' })
    expect(log).toEqual(['hold', 'save', 'release', 'notice:conflict', 'reload'])
  })

  it('reads a page gone meanwhile again, so the screen says it is gone', async () => {
    const { log, run } = harness(async () => ({ kind: 'gone' }))
    await run
    expect(log.slice(-2)).toEqual(['notice:gone', 'reload'])
  })

  it('leaves the page as shown after a failure, releasing the hold and saying why', async () => {
    const { log, run } = harness(async () => ({ kind: 'failed', message: 'Network error' }))
    expect(await run).toEqual({ kind: 'failed', message: 'Network error' })
    expect(log).toEqual(['hold', 'save', 'release', 'notice:failed'])
  })

  it('drops the answer when another page was opened while the write was out', async () => {
    let answer!: (outcome: ToggleOutcome) => void
    const { log, run, leave } = harness(() => new Promise((resolve) => (answer = resolve)))
    leave()
    answer({ kind: 'saved' })
    expect(await run).toBeNull()
    expect(log).toEqual(['hold', 'save'])
  })
})

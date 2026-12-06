import { describe, expect, it, vi } from 'vitest'

import type { EditArguments } from './edit'
import {
  afterSaved,
  runTaskToggle,
  saveTaskToggle,
  toggleTask,
  type ShownPage,
  type ToggleOutcome,
  type WritePage,
} from './task-toggle'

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
    const { sent, write } = answering({ data: { pageId: 'p1', revisionId: 'r8', updatedAt: '2026-12-06T00:00:00.000Z' } })
    expect(await saveTaskToggle({ page, offset: 2, checked: false, write })).toEqual({
      kind: 'saved',
      content: '- [x] one\n- [x] two',
      revisionId: 'r8',
      updatedAt: '2026-12-06T00:00:00.000Z',
    })
    expect(sent).toEqual([{ pageId: 'p1', expectedRevisionId: 'r7', content: '- [x] one\n- [x] two' }])
  })

  it('answers with the body it sent and the revision the server made of it (#329)', async () => {
    // What the screen shows next without reading the page again: the next tick is written against r8.
    const first = await saveTaskToggle({ page, offset: 2, checked: false, write: answering({ data: { revisionId: 'r8' } }).write })
    expect(first).toMatchObject({ kind: 'saved', content: '- [x] one\n- [x] two', revisionId: 'r8', updatedAt: null })
    if (first.kind !== 'saved' || first.revisionId === null) throw new Error('not saved')
    const next = answering({ data: { revisionId: 'r9' } })
    const second = await saveTaskToggle({
      page: { ...page, content: first.content, currentRevisionId: first.revisionId },
      offset: 12,
      checked: true,
      write: next.write,
    })
    expect(next.sent).toEqual([{ pageId: 'p1', expectedRevisionId: 'r8', content: '- [x] one\n- [ ] two' }])
    expect(second).toMatchObject({ kind: 'saved', content: '- [x] one\n- [ ] two', revisionId: 'r9' })
  })

  it('is saved with no revision when the answer names none, so the page is read again', async () => {
    const { write } = answering({ data: { pageId: 'p1' } })
    expect(await saveTaskToggle({ page, offset: 2, checked: false, write })).toEqual({
      kind: 'saved',
      content: '- [x] one\n- [x] two',
      revisionId: null,
      updatedAt: null,
    })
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
 *
 * And what a saved tick does to the screen (#329): shown where the page
 * stands, with no read, unless a read of the page is out or has already put a
 * later revision there. The screen here is the revision it shows and the body
 * under it, changed the way the page screen changes them.
 */
describe('runTaskToggle', () => {
  const saved = (revisionId: string | null = 'r8'): ToggleOutcome => ({
    kind: 'saved',
    content: '- [x] one',
    revisionId,
    updatedAt: null,
  })

  const harness = (save: () => Promise<ToggleOutcome>) => {
    const log: string[] = []
    let address = 1
    // The page as read before the box was pressed: r7, unticked.
    const screen: { revision: string | null; content: string | null } = { revision: 'r7', content: '- [ ] one' }
    const run = runTaskToggle({
      save: async () => {
        log.push('save')
        return save()
      },
      stillHere: () => address === 1,
      hold: () => log.push('hold'),
      release: () => log.push('release'),
      notice: (outcome) => log.push(`notice:${outcome.kind}`),
      apply: (outcome) => {
        const next = afterSaved(screen.revision, 'r7', outcome.revisionId)
        log.push(next)
        if (next === 'apply') {
          screen.revision = outcome.revisionId
          screen.content = outcome.content
        }
        return next !== 'reload'
      },
      reload: () => log.push('reload'),
    })
    return {
      log,
      run,
      screen,
      leave: () => (address = 2),
      /** A read of the same page begins: the screen is taken down until it answers. */
      readBegins: () => {
        screen.revision = null
        screen.content = null
      },
      /** A read of the same page answers with what the server had. */
      readAnswers: (revision: string, content: string) => {
        screen.revision = revision
        screen.content = content
      },
    }
  }

  it('shows a saved tick where the page stands, without reading it again (#329)', async () => {
    const { log, run, screen } = harness(async () => saved())
    expect(await run).toEqual(saved())
    expect(log).toEqual(['hold', 'save', 'release', 'notice:saved', 'apply'])
    expect(screen).toEqual({ revision: 'r8', content: '- [x] one' })
  })

  it('reads the page again once saved, when an upload began reading it while the write was out', async () => {
    let answer!: (outcome: ToggleOutcome) => void
    const { log, run, screen, readBegins } = harness(() => new Promise((resolve) => (answer = resolve)))
    // The upload's own read of the page, mid-write and not yet answered: it may
    // be answered from before the write, so only a read begun now can be shown.
    readBegins()
    answer(saved())
    await run
    expect(log).toEqual(['hold', 'save', 'release', 'notice:saved', 'reload', 'reload'])
    expect(screen.revision).toBeNull()
  })

  it('shows the tick over a read answered mid-write from before it', async () => {
    let answer!: (outcome: ToggleOutcome) => void
    const { log, run, screen, readBegins, readAnswers } = harness(() => new Promise((resolve) => (answer = resolve)))
    readBegins()
    readAnswers('r7', '- [ ] one')
    answer(saved())
    await run
    expect(log.slice(-1)).toEqual(['apply'])
    expect(screen).toEqual({ revision: 'r8', content: '- [x] one' })
  })

  it('leaves a later revision a read already put on screen, rather than taking the page back', async () => {
    let answer!: (outcome: ToggleOutcome) => void
    const { log, run, screen, readBegins, readAnswers } = harness(() => new Promise((resolve) => (answer = resolve)))
    // Read after the write and after somebody else's edit on top of it.
    readBegins()
    readAnswers('r9', '- [x] one\nmore')
    answer(saved())
    await run
    expect(log.slice(-1)).toEqual(['keep'])
    expect(screen).toEqual({ revision: 'r9', content: '- [x] one\nmore' })
  })

  it('reads the page again when the answer named no revision', async () => {
    const { log, run, screen } = harness(async () => saved(null))
    await run
    expect(log.slice(-2)).toEqual(['reload', 'reload'])
    expect(screen).toEqual({ revision: 'r7', content: '- [ ] one' })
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
    const { log, run, screen, leave } = harness(() => new Promise((resolve) => (answer = resolve)))
    leave()
    answer(saved())
    expect(await run).toBeNull()
    // Nothing of it reaches the page now on screen: not the body, not a read, not a notice.
    expect(log).toEqual(['hold', 'save'])
    expect(screen).toEqual({ revision: 'r7', content: '- [ ] one' })
  })

  it('puts the box back after a failure: the body and revision on screen are untouched', async () => {
    const { run, screen } = harness(async () => ({ kind: 'failed', message: 'Network error' }))
    await run
    expect(screen).toEqual({ revision: 'r7', content: '- [ ] one' })
  })
})

describe('afterSaved', () => {
  it('applies only while the screen still shows the revision written against', () => {
    expect(afterSaved('r7', 'r7', 'r8')).toBe('apply')
  })

  it('keeps whatever a read put there since: this tick, or a revision after it', () => {
    expect(afterSaved('r8', 'r7', 'r8')).toBe('keep')
    expect(afterSaved('r9', 'r7', 'r8')).toBe('keep')
  })

  it('asks for a read while one is out, or when the write named no revision', () => {
    expect(afterSaved(null, 'r7', 'r8')).toBe('reload')
    expect(afterSaved('r7', 'r7', null)).toBe('reload')
  })
})

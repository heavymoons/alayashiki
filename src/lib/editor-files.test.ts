import { describe, expect, it } from 'vitest'

import { MAX_PAGE_CONTENT_BYTES, MAX_PAGE_FILE_BYTES } from '../../amplify/shared/constants'
import { sanitizeSvg } from '../../amplify/shared/svg'
import { createArguments, editArguments, type EditArguments, type Fields } from './edit'
import {
  attachAfterCreate,
  attachQueued,
  handOver,
  insertBlock,
  localIdsIn,
  lostPlaceholders,
  placeholderText,
  planInsert,
  queueState,
  replaceLocalId,
  suggestFile,
  svgImageText,
  takeHandover,
  takesPaste,
  unlinkLocalId,
  withoutLocalLinks,
  type FileUpload,
  type LocalFile,
} from './editor-files'
import { svgStarter } from './template'

const ID_A = '0f8fad5b-d9cb-469f-a165-70867728950e'
const ID_B = '7c9e6679-7425-40de-944b-e07fc1f90ae7'

/** The page as the server first gets it: the body with its placeholders taken out. */
const createdAs = (fields: Fields): Fields => ({ ...fields, content: withoutLocalLinks(fields.content) })

const png = (name = 'shot.png', size = 10): LocalFile => ({ name, size, type: 'image/png' })
const pdf = (name = 'spec.pdf', size = 10): LocalFile => ({ name, size, type: 'application/pdf' })

/** Ids handed out in order, so what is inserted can be written out in the test. */
const ids = (...made: string[]) => {
  let next = 0
  return () => made[next++]!
}

describe('the placeholder a dropped file becomes', () => {
  it('is a picture for an inline image type, and a link for anything else', () => {
    expect(placeholderText(png(), 'local-1')).toBe('![shot.png](alayashiki-file:local-1)')
    expect(placeholderText(pdf(), 'local-2')).toBe('[spec.pdf](alayashiki-file:local-2)')
    expect(placeholderText({ name: 'logo.svg', size: 1, type: 'image/svg+xml' }, 'local-3')).toBe(
      '[logo.svg](alayashiki-file:local-3)',
    )
  })

  it('has its name made harmless as a label, and a name when it had none', () => {
    expect(placeholderText(pdf('a [b]\nc.pdf'), 'local-1')).toBe('[a  b  c.pdf](alayashiki-file:local-1)')
    expect(placeholderText(png('  '), 'local-1')).toBe('![file](alayashiki-file:local-1)')
  })
})

describe('files dropped or pasted into the body', () => {
  it('go in at the caret, on a line of their own', () => {
    const plan = planInsert({ content: 'before after', selection: { start: 7, end: 7 }, files: [png()], makeId: ids('local-1') })
    expect(plan.kind).toBe('inserted')
    if (plan.kind !== 'inserted') return
    expect(plan.content).toBe('before \n![shot.png](alayashiki-file:local-1)\nafter')
    expect(plan.content.slice(0, plan.caret)).toBe('before \n![shot.png](alayashiki-file:local-1)')
    expect(plan.queued.map(([id]) => id)).toEqual(['local-1'])
  })

  it('replace the selection, one line each, with no extra lines where a line already ends', () => {
    const plan = planInsert({
      content: 'one\nSELECTED\ntwo',
      selection: { start: 4, end: 12 },
      files: [png('a.png'), pdf('b.pdf')],
      makeId: ids('local-1', 'local-2'),
    })
    if (plan.kind !== 'inserted') throw new Error(plan.kind)
    expect(plan.content).toBe('one\n![a.png](alayashiki-file:local-1)\n[b.pdf](alayashiki-file:local-2)\ntwo')
    expect(plan.caret).toBe(plan.content.length - '\ntwo'.length)
  })

  it('go into an empty body as they are', () => {
    const plan = planInsert({ content: '', selection: { start: 0, end: 0 }, files: [pdf()], makeId: ids('local-1') })
    if (plan.kind !== 'inserted') throw new Error(plan.kind)
    expect(plan.content).toBe('[spec.pdf](alayashiki-file:local-1)')
    expect(plan.caret).toBe(plan.content.length)
  })

  it('read a selection out of order or past the end as the nearest one that is not', () => {
    const plan = planInsert({ content: 'abc', selection: { start: 9, end: 1 }, files: [pdf()], makeId: ids('local-1') })
    if (plan.kind !== 'inserted') throw new Error(plan.kind)
    expect(plan.content).toBe('a\n[spec.pdf](alayashiki-file:local-1)')
  })

  it('leave out an empty file and one over the size a page file may be, and still take the rest', () => {
    const plan = planInsert({
      content: '',
      selection: { start: 0, end: 0 },
      files: [pdf('empty.pdf', 0), png('big.png', MAX_PAGE_FILE_BYTES + 1), png('ok.png', MAX_PAGE_FILE_BYTES)],
      makeId: ids('local-1'),
    })
    if (plan.kind !== 'inserted') throw new Error(plan.kind)
    expect(plan.content).toBe('![ok.png](alayashiki-file:local-1)')
    expect(plan.rejected).toEqual([
      { name: 'empty.pdf', reason: 'empty' },
      { name: 'big.png', reason: 'tooLarge' },
    ])
  })

  it('insert nothing when every file is refused', () => {
    expect(planInsert({ content: 'x', selection: { start: 0, end: 0 }, files: [pdf('e', 0)] })).toEqual({
      kind: 'none',
      rejected: [{ name: 'e', reason: 'empty' }],
    })
  })

  it('insert nothing when the body would go over what a page may hold', () => {
    const content = 'x'.repeat(MAX_PAGE_CONTENT_BYTES - 10)
    const plan = planInsert({ content, selection: { start: 0, end: 0 }, files: [pdf()] })
    expect(plan.kind).toBe('overLimit')
  })
})

describe('a paste', () => {
  it('is taken as files only when it carries files and no text', () => {
    expect(takesPaste({ fileCount: 1, text: '' })).toBe(true)
    expect(takesPaste({ fileCount: 2, text: '' })).toBe(true)
  })

  it('is the ordinary paste it always was when there is text, even with a picture beside it', () => {
    expect(takesPaste({ fileCount: 0, text: 'hello' })).toBe(false)
    expect(takesPaste({ fileCount: 1, text: 'copied from a word processor' })).toBe(false)
    expect(takesPaste({ fileCount: 0, text: '' })).toBe(false)
  })
})

describe('the local ids a body names', () => {
  it('are found once each, in order, only as a whole link target', () => {
    const body = '![a](alayashiki-file:local-1) [b](alayashiki-file:local-2) ![a](alayashiki-file:local-1) alayashiki-file:local-3'
    expect(localIdsIn(body)).toEqual(['local-1', 'local-2'])
  })

  it('are replaced with the uploaded id everywhere, and only that id', () => {
    const body = '![a](alayashiki-file:local-1) [b](alayashiki-file:local-12) [a](alayashiki-file:local-1)'
    expect(replaceLocalId(body, 'local-1', ID_A)).toBe(
      `![a](alayashiki-file:${ID_A}) [b](alayashiki-file:local-12) [a](alayashiki-file:${ID_A})`,
    )
  })

  it('are pending when the editor holds the file, and lost when it does not', () => {
    const file = pdf()
    const state = queueState('[a](alayashiki-file:local-1) [b](alayashiki-file:local-2)', new Map([['local-1', file]]))
    expect(state).toEqual({ pending: [['local-1', file]], lost: ['local-2'] })
  })
})

describe('saving with files (an existing page)', () => {
  const body = 'text\n![a.png](alayashiki-file:local-1)\n[b.pdf](alayashiki-file:local-2)'
  const a = png('a.png')
  const b = pdf('b.pdf')

  it('uploads each linked file, swaps in its id as it lands, and leaves nothing queued', async () => {
    const uploaded: string[] = []
    const landed: [string, string][] = []
    const attached = await attachQueued({
      content: body,
      queue: new Map([
        ['local-1', a],
        ['local-2', b],
      ]),
      upload: async (file): Promise<FileUpload> => {
        uploaded.push(file.name)
        return { kind: 'uploaded', fileId: file === a ? ID_A : ID_B }
      },
      onUploaded: (localId, fileId) => landed.push([localId, fileId]),
    })
    expect(uploaded).toEqual(['a.png', 'b.pdf'])
    expect(landed).toEqual([
      ['local-1', ID_A],
      ['local-2', ID_B],
    ])
    expect(attached).toEqual({
      content: `text\n![a.png](alayashiki-file:${ID_A})\n[b.pdf](alayashiki-file:${ID_B})`,
      queue: new Map(),
      failures: [],
      unconfirmed: [],
    })

    // One write, with the ids: what the edit screen sends next.
    const opened: Fields = { content: 'text', title: 'T', type: 'document', status: 'active' }
    const args = editArguments({
      pageId: 'p',
      expectedRevisionId: 'r1',
      opened,
      draft: { ...opened, content: attached.content },
      summary: '',
      resolves: [],
    })
    expect(args?.content).toBe(attached.content)
    expect(args?.content).not.toMatch(/local-/)
  })

  it('keeps what landed and only the failed file queued when one fails, and retrying sends only that one', async () => {
    const queue = new Map([
      ['local-1', a],
      ['local-2', b],
    ])
    const first = await attachQueued({
      content: body,
      queue,
      upload: async (file) =>
        file === a ? { kind: 'uploaded', fileId: ID_A } : { kind: 'failed', message: 'did not go through (403)' },
    })
    expect(first.content).toBe(`text\n![a.png](alayashiki-file:${ID_A})\n[b.pdf](alayashiki-file:local-2)`)
    expect([...first.queue.keys()]).toEqual(['local-2'])
    expect(first.failures).toEqual([{ localId: 'local-2', name: 'b.pdf', message: 'did not go through (403)' }])

    const retried: string[] = []
    const second = await attachQueued({
      content: first.content,
      queue: first.queue,
      upload: async (file) => {
        retried.push(file.name)
        return { kind: 'uploaded', fileId: ID_B }
      },
    })
    expect(retried).toEqual(['b.pdf'])
    expect(second.failures).toEqual([])
    expect(second.content).toBe(`text\n![a.png](alayashiki-file:${ID_A})\n[b.pdf](alayashiki-file:${ID_B})`)
  })

  it('does not upload a file whose placeholder was deleted, and drops it from the queue', async () => {
    const uploaded: string[] = []
    const attached = await attachQueued({
      content: 'only [b.pdf](alayashiki-file:local-2)',
      queue: new Map([
        ['local-1', a],
        ['local-2', b],
      ]),
      upload: async (file) => {
        uploaded.push(file.name)
        return { kind: 'uploaded', fileId: ID_B }
      },
    })
    expect(uploaded).toEqual(['b.pdf'])
    expect(attached.queue.size).toBe(0)
  })

  it('takes an upload that throws as a failure', async () => {
    const attached = await attachQueued({
      content: body,
      queue: new Map([['local-1', a]]),
      upload: async () => {
        throw new Error('Failed to fetch')
      },
    })
    expect(attached.failures).toEqual([{ localId: 'local-1', name: 'a.png', message: 'Failed to fetch' }])
    expect(attached.content).toBe(body)
  })

  it('has no more than the limit out at once', async () => {
    const files = Array.from({ length: 7 }, (_, i) => pdf(`${i}.pdf`))
    const content = files.map((_, i) => `[${i}](alayashiki-file:local-${i})`).join('\n')
    let out = 0
    let most = 0
    await attachQueued({
      content,
      queue: new Map(files.map((file, i) => [`local-${i}`, file])),
      limit: 3,
      upload: async () => {
        out += 1
        most = Math.max(most, out)
        await new Promise((resolve) => setTimeout(resolve, 1))
        out -= 1
        return { kind: 'uploaded', fileId: ID_A }
      },
    })
    expect(most).toBe(3)
  })
})

describe('creating a page with files', () => {
  const fields: Fields = {
    content: 'intro\n![a.png](alayashiki-file:local-1)',
    title: 'New',
    type: 'document',
    status: 'active',
  }
  const queue = new Map([['local-1', png('a.png')]])

  it('uploads to the page just created, then saves it once more over that version with the ids', async () => {
    const edits: EditArguments[] = []
    const outcome = await attachAfterCreate({
      pageId: 'p1',
      revisionId: 'r1',
      fields: createdAs(fields),
      content: fields.content,
      queue,
      upload: async () => ({ kind: 'uploaded', fileId: ID_A }),
      edit: async (edit) => {
        edits.push(edit)
        return null
      },
    })
    expect(outcome).toEqual({ kind: 'done', unconfirmed: [] })
    expect(edits).toEqual([
      { pageId: 'p1', expectedRevisionId: 'r1', content: `intro\n![a.png](alayashiki-file:${ID_A})` },
    ])
  })

  it('hands the body and the files that failed to the edit screen, and writes nothing more', async () => {
    let edited = false
    const outcome = await attachAfterCreate({
      pageId: 'p1',
      revisionId: 'r1',
      fields: createdAs(fields),
      content: fields.content,
      queue,
      upload: async () => ({ kind: 'failed', message: 'invalid: too large' }),
      edit: async () => {
        edited = true
        return null
      },
    })
    expect(edited).toBe(false)
    if (outcome.kind !== 'handover') throw new Error(outcome.kind)
    expect(outcome.handover).toEqual({
      pageId: 'p1',
      revisionId: 'r1',
      content: fields.content,
      files: queue,
      failures: [{ localId: 'local-1', name: 'a.png', message: 'invalid: too large' }],
      unconfirmed: [],
      error: null,
    })
  })

  it('hands over the body with the ids when only the edit after the uploads failed', async () => {
    const outcome = await attachAfterCreate({
      pageId: 'p1',
      revisionId: 'r1',
      fields: createdAs(fields),
      content: fields.content,
      queue,
      upload: async () => ({ kind: 'uploaded', fileId: ID_A }),
      edit: async () => 'Network error',
    })
    if (outcome.kind !== 'handover') throw new Error(outcome.kind)
    expect(outcome.handover.content).toBe(`intro\n![a.png](alayashiki-file:${ID_A})`)
    expect(outcome.handover.files.size).toBe(0)
    expect(outcome.handover.error).toBe('Network error')
  })

  it('is taken by the edit screen once', () => {
    handOver({ pageId: 'p9', revisionId: 'r1', content: 'x', files: new Map(), failures: [], unconfirmed: [], error: null })
    expect(takeHandover('other')).toBeUndefined()
    expect(takeHandover('p9')?.content).toBe('x')
    expect(takeHandover('p9')).toBeUndefined()
  })
})

describe('a body that holds files a save could not finish (#269 review)', () => {
  const a = png('a.png')
  const b = pdf('b.pdf')
  const c = pdf('c.pdf')
  const body = '![a.png](alayashiki-file:local-1)\n[b.pdf](alayashiki-file:local-2)\n[c.pdf](alayashiki-file:local-3)'
  const queue = new Map([
    ['local-1', a],
    ['local-2', b],
    ['local-3', c],
  ])
  const ID_C = 'b1b2c3d4-0000-4000-8000-000000000003'

  it('names each file that uploaded but was not confirmed, and still writes its id', async () => {
    const attached = await attachQueued({
      content: body,
      queue,
      upload: async (file): Promise<FileUpload> =>
        file === a
          ? { kind: 'uploaded', fileId: ID_A }
          : file === b
            ? { kind: 'uploaded', fileId: ID_B, unconfirmed: 'sent, but confirming failed: Rate exceeded.' }
            : { kind: 'failed', message: 'did not go through (403)' },
    })
    expect(attached.content).toBe(
      `![a.png](alayashiki-file:${ID_A})\n[b.pdf](alayashiki-file:${ID_B})\n[c.pdf](alayashiki-file:local-3)`,
    )
    expect(attached.unconfirmed).toEqual([
      { localId: 'local-2', name: 'b.pdf', message: 'sent, but confirming failed: Rate exceeded.' },
    ])
    expect(attached.failures).toEqual([{ localId: 'local-3', name: 'c.pdf', message: 'did not go through (403)' }])
    expect([...attached.queue.keys()]).toEqual(['local-3'])

    // Save again: only the one that failed goes, and it is confirmed this time.
    const sent: string[] = []
    const again = await attachQueued({
      content: attached.content,
      queue: attached.queue,
      upload: async (file) => {
        sent.push(file.name)
        return { kind: 'uploaded', fileId: ID_C }
      },
    })
    expect(sent).toEqual(['c.pdf'])
    expect(again.failures).toEqual([])
    expect(again.unconfirmed).toEqual([])
  })

  it('says nothing is unconfirmed when every upload was confirmed', async () => {
    const outcome = await attachAfterCreate({
      pageId: 'p1',
      revisionId: 'r1',
      fields: createdAs({ content: body, title: 'T', type: 'document', status: 'active' }),
      content: body,
      queue,
      upload: async (file) => ({ kind: 'uploaded', fileId: file === a ? ID_A : file === b ? ID_B : ID_C }),
      edit: async () => null,
    })
    expect(outcome).toEqual({ kind: 'done', unconfirmed: [] })
  })

  it('carries a new page’s unconfirmed files to what it says once created', async () => {
    const outcome = await attachAfterCreate({
      pageId: 'p1',
      revisionId: 'r1',
      fields: createdAs({ content: '[b.pdf](alayashiki-file:local-2)', title: 'T', type: 'document', status: 'active' }),
      content: '[b.pdf](alayashiki-file:local-2)',
      queue,
      upload: async () => ({ kind: 'uploaded', fileId: ID_B, unconfirmed: 'not confirmed' }),
      edit: async () => null,
    })
    expect(outcome).toEqual({ kind: 'done', unconfirmed: [{ localId: 'local-2', name: 'b.pdf', message: 'not confirmed' }] })
  })

  it('uploads nothing, and leaves nothing queued, when the draft is discarded', async () => {
    const plan = planInsert({ content: 'base', selection: { start: 4, end: 4 }, files: [a], makeId: ids('local-1') })
    if (plan.kind !== 'inserted') throw new Error(plan.kind)
    // Discarding goes back to the body opened, which links none of it.
    let uploads = 0
    const attached = await attachQueued({
      content: 'base',
      queue: new Map(plan.queued),
      upload: async () => {
        uploads += 1
        return { kind: 'uploaded', fileId: ID_A }
      },
    })
    expect(uploads).toBe(0)
    expect(attached.queue.size).toBe(0)
    expect(queueState('base', new Map(plan.queued)).pending).toEqual([])
  })
})

describe('a placeholder with no file behind it (#269 review)', () => {
  const body = 'see ![a.png](alayashiki-file:local-1) and [b.pdf](alayashiki-file:local-2)'
  const attachedFiles = [
    { fileId: ID_B, name: 'a.png', status: 'pending' },
    { fileId: ID_A, name: 'a.png', status: 'ready' },
    { fileId: 'purged', name: '', status: 'ready', purgeState: 'purged' },
  ]

  it('is listed with its label, and keeps the save waiting', () => {
    const lost = lostPlaceholders(body, new Map([['local-2', pdf('b.pdf')]]))
    expect(lost).toEqual([{ localId: 'local-1', label: 'a.png' }])
    expect(lostPlaceholders(body, new Map())).toHaveLength(2)
  })

  it('suggests the page’s file of the same name, a ready one first, never a purged one', () => {
    expect(suggestFile('a.png', attachedFiles)?.fileId).toBe(ID_A)
    expect(suggestFile('a.png', [attachedFiles[0]!])?.fileId).toBe(ID_B)
    expect(suggestFile('', attachedFiles)).toBeUndefined()
    expect(suggestFile('b.pdf', attachedFiles)).toBeUndefined()
  })

  it('is resolved by linking it to the file, or by keeping only its label', () => {
    const linked = replaceLocalId(body, 'local-1', ID_A)
    expect(linked).toBe(`see ![a.png](alayashiki-file:${ID_A}) and [b.pdf](alayashiki-file:local-2)`)
    const unlinked = unlinkLocalId(linked, 'local-2')
    expect(unlinked).toBe(`see ![a.png](alayashiki-file:${ID_A}) and b.pdf`)
    expect(lostPlaceholders(unlinked, new Map())).toEqual([])
  })

  it('takes a file of the same name dropped again, without writing a second link', () => {
    const lost = lostPlaceholders(body, new Map())
    const again = pdf('b.pdf')
    const plan = planInsert({ content: body, selection: { start: 0, end: 0 }, files: [again], lost, makeId: ids('local-9') })
    if (plan.kind !== 'inserted') throw new Error(plan.kind)
    expect(plan.content).toBe(body)
    expect(plan.queued).toEqual([['local-2', again]])
    expect(lostPlaceholders(body, new Map(plan.queued))).toEqual([{ localId: 'local-1', label: 'a.png' }])
  })

  it('makes an interrupted new page whole: its uploads that landed are linked by name, and Save has nothing lost', () => {
    // The tab closed after the page was created and one file had uploaded:
    // the saved body still holds both placeholders, and the page lists the file.
    const saved = '![a.png](alayashiki-file:local-1)\n[b.pdf](alayashiki-file:local-2)'
    const listed = [{ fileId: ID_A, name: 'a.png', status: 'pending' }]
    let content = saved
    for (const one of lostPlaceholders(content, new Map())) {
      const file = suggestFile(one.label, listed)
      content = file ? replaceLocalId(content, one.localId, file.fileId) : unlinkLocalId(content, one.localId)
    }
    expect(content).toBe(`![a.png](alayashiki-file:${ID_A})\nb.pdf`)
    expect(lostPlaceholders(content, new Map())).toEqual([])
  })
})

describe('what the server is sent when a new page with files is saved (#269 re-review)', () => {
  const draft: Fields = {
    content: `intro\n![a.png](alayashiki-file:local-1)\n[b.pdf](alayashiki-file:local-2) see above\n[spec](alayashiki-file:${ID_A})\nend`,
    title: 'New',
    type: 'document',
    status: 'active',
  }
  const queue = new Map([
    ['local-1', png('a.png')],
    ['local-2', pdf('b.pdf')],
  ])

  it('takes every placeholder out, and a line that held only placeholders, and keeps real links and text', () => {
    expect(withoutLocalLinks(draft.content)).toBe(`intro\n see above\n[spec](alayashiki-file:${ID_A})\nend`)
    expect(withoutLocalLinks('no files here\n\n')).toBe('no files here\n\n')
    expect(localIdsIn(withoutLocalLinks(draft.content))).toEqual([])
  })

  /** Every body the server is given, in order: the create, then any edit. */
  const run = async (upload: (file: LocalFile) => Promise<FileUpload>) => {
    const bodies: string[] = []
    bodies.push(createArguments(createdAs(draft), '').content)
    const outcome = attachAfterCreate({
      pageId: 'p1',
      revisionId: 'r1',
      fields: createdAs(draft),
      content: draft.content,
      queue,
      upload,
      edit: async (edit) => {
        bodies.push(edit.content ?? '(unchanged)')
        return null
      },
    })
    return { bodies, outcome }
  }

  it('has sent only a body without placeholders while the uploads are under way — what a closed tab leaves', async () => {
    const held: (() => void)[] = []
    const { bodies, outcome } = await run(
      () =>
        new Promise<FileUpload>((resolve) => {
          held.push(() => resolve({ kind: 'uploaded', fileId: ID_B }))
        }),
    )
    // The tab is closed here: the server has the first version and nothing else.
    expect(bodies).toEqual([`intro\n see above\n[spec](alayashiki-file:${ID_A})\nend`])
    expect(bodies.join('\n')).not.toContain('local-')
    expect(held).toHaveLength(2)
    for (const release of held) release()
    await outcome
  })

  it('sends no edit when an upload fails, and keeps the body with its placeholders for the edit screen', async () => {
    const { bodies, outcome } = await run(async (file) =>
      file.name === 'a.png' ? { kind: 'uploaded', fileId: ID_B } : { kind: 'failed', message: 'network' },
    )
    const result = await outcome
    expect(bodies).toHaveLength(1)
    expect(bodies[0]).not.toContain('local-')
    if (result.kind !== 'handover') throw new Error(result.kind)
    expect(result.handover.content).toContain(`![a.png](alayashiki-file:${ID_B})`)
    expect(result.handover.content).toContain('[b.pdf](alayashiki-file:local-2)')
    expect([...result.handover.files.keys()]).toEqual(['local-2'])
  })

  it('sends, once every file has landed, an edit with only real ids in it', async () => {
    const { bodies, outcome } = await run(async (file) => ({ kind: 'uploaded', fileId: file.name === 'a.png' ? ID_B : ID_A }))
    expect(await outcome).toEqual({ kind: 'done', unconfirmed: [] })
    expect(bodies).toHaveLength(2)
    expect(bodies[1]).toBe(
      `intro\n![a.png](alayashiki-file:${ID_B})\n[b.pdf](alayashiki-file:${ID_A}) see above\n[spec](alayashiki-file:${ID_A})\nend`,
    )
    expect(bodies.join('\n')).not.toContain('local-')
  })

  it('sends no edit while a placeholder has no file behind it, and hands it to the edit screen', async () => {
    const bodies: string[] = []
    const result = await attachAfterCreate({
      pageId: 'p1',
      revisionId: 'r1',
      fields: createdAs(draft),
      content: draft.content,
      // local-2's file is gone: a reload between the drop and the save.
      queue: new Map([['local-1', png('a.png')]]),
      upload: async () => ({ kind: 'uploaded', fileId: ID_B }),
      edit: async (edit) => {
        bodies.push(edit.content ?? '')
        return null
      },
    })
    expect(bodies).toEqual([])
    expect(result.kind).toBe('handover')
  })
})

describe('pictures dropped into a drawing (#339)', () => {
  const image = (id: string, label: string) =>
    `<image href="alayashiki-file:${id}" x="0" y="0" width="320" height="240" preserveAspectRatio="xMidYMid meet" aria-label="${label}"/>`

  it('become an <image> naming the local id, with the name as its label, made harmless as an attribute', () => {
    expect(placeholderText(png(), 'local-1', 'svg')).toBe(image('local-1', 'shot.png'))
    expect(svgImageText(ID_A, 'a "b" <c> & d.png')).toBe(image(ID_A, 'a &quot;b&quot; &lt;c&gt; &amp; d.png'))
    // Markdown is untouched by the option.
    expect(placeholderText(png(), 'local-1')).toBe('![shot.png](alayashiki-file:local-1)')
  })

  it('go in on a line of their own, and a file that is not a picture is refused', () => {
    const content = '<svg>\n</svg>'
    const plan = planInsert({
      content,
      selection: { start: 6, end: 6 },
      files: [png(), pdf()],
      makeId: ids('local-1', 'local-2'),
      format: 'svg',
    })
    if (plan.kind !== 'inserted') throw new Error(plan.kind)
    expect(plan.content).toBe(`<svg>\n${image('local-1', 'shot.png')}\n</svg>`)
    expect(plan.rejected).toEqual([{ name: 'spec.pdf', reason: 'notImage' }])
    expect(plan.queued.map(([id]) => id)).toEqual(['local-1'])
  })

  it('go inside the drawing however the caret was left, dropped or chosen alike (#340 review)', () => {
    const starter = svgStarter('t')
    for (const caret of [0, starter.length]) {
      const selection = { start: caret, end: caret }
      const dropped = planInsert({ content: starter, selection, files: [png()], makeId: ids('local-1'), format: 'svg' })
      const chosen = insertBlock({ content: starter, selection, block: svgImageText(ID_A, 'shot.png'), format: 'svg' })
      for (const [plan, id] of [[dropped, 'local-1'], [chosen, ID_A]] as const) {
        if (plan.kind !== 'inserted') throw new Error(plan.kind)
        expect(plan.content).toBe(starter.replace('</svg>', `${image(id, 'shot.png')}\n</svg>`))
        const drawn = sanitizeSvg(plan.content)
        expect(drawn.ok && [...drawn.imageCounts]).toEqual([[id, 1]])
      }
    }
  })

  it('are refused where no element can go, or in a source that does not parse, and nothing is queued', () => {
    const starter = svgStarter('t')
    const inAttribute = starter.indexOf('#f4f4f4')
    const drop = (content: string, caret: number) =>
      planInsert({ content, selection: { start: caret, end: caret }, files: [png()], format: 'svg' })
    expect(drop(starter, inAttribute)).toEqual({ kind: 'svgPlace', rejected: [] })
    expect(drop('<svg><g></svg>', 5)).toEqual({ kind: 'svgBroken', rejected: [] })
    // In the middle of a character reference: between elements, and still not a place to cut.
    expect(drop('<svg>a &amp; b</svg>', 9)).toEqual({ kind: 'svgPlace', rejected: [] })
  })

  it('are read as local ids, swapped for the uploaded id, and dropped from what a new page is first saved as', () => {
    const body = `<svg>\n${image('local-1', 'shot.png')}\n<image href='alayashiki-file:local-2'/>\n</svg>`
    expect(localIdsIn(body)).toEqual(['local-1', 'local-2'])
    expect(replaceLocalId(body, 'local-1', ID_A)).toBe(
      `<svg>\n${image(ID_A, 'shot.png')}\n<image href='alayashiki-file:local-2'/>\n</svg>`,
    )
    expect(withoutLocalLinks(body)).toBe('<svg>\n</svg>')
  })

  it('with no file behind them are listed by their label, and taken out rather than left as loose text', () => {
    const body = `<svg>\n${image('local-1', 'a &amp; b.png')}\n</svg>`
    expect(lostPlaceholders(body, new Map())).toEqual([{ localId: 'local-1', label: 'a & b.png' }])
    expect(unlinkLocalId(body, 'local-1')).toBe('<svg>\n\n</svg>')
    const linked = replaceLocalId(body, 'local-1', ID_A)
    expect(lostPlaceholders(linked, new Map())).toEqual([])
  })
})

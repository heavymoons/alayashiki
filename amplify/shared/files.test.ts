import { describe, expect, it } from 'vitest'

import { DEFAULT_CONTENT_TYPE, MAX_FILE_NAME_BYTES, MAX_PAGE_FILE_BYTES } from './constants'
import {
  asciiFileName,
  contentDisposition,
  contentTypeOf,
  fileIdOfHref,
  fileKey,
  fileNameProblem,
  fileSizeProblem,
} from './files'
import { extractKeywords } from './wikitext'

const ID = '0f8fad5b-d9cb-469f-a165-70867728950e'

describe('a file name', () => {
  it.each(['shot.png', '報告書 2026.pdf', '  padded.txt  ', 'a'.repeat(MAX_FILE_NAME_BYTES)])('%s is accepted', (name) => {
    expect(fileNameProblem(name)).toBeUndefined()
  })

  it.each([
    ['empty', ''],
    ['blank', '   '],
    ['a line break', 'a\nb.txt'],
    ['a carriage return', 'a\rb.txt'],
    ['a tab', 'a\tb.txt'],
    ['a line separator', 'a b'],
    ['one byte too long', 'a'.repeat(MAX_FILE_NAME_BYTES + 1)],
    // Three bytes a character: 86 of them is 258.
    ['too long in UTF-8 though short in characters', 'あ'.repeat(86)],
  ])('is refused when %s', (_why, name) => {
    expect(fileNameProblem(name)).toBeTypeOf('string')
  })
})

describe('a content type', () => {
  it.each([
    [undefined, DEFAULT_CONTENT_TYPE],
    [null, DEFAULT_CONTENT_TYPE],
    ['', DEFAULT_CONTENT_TYPE],
    ['image/png', 'image/png'],
    [' Image/PNG ', 'image/png'],
    ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
    ['image/svg+xml', 'image/svg+xml'],
  ])('%s is stored as %s', (raw, stored) => {
    expect(contentTypeOf(raw)).toEqual({ contentType: stored })
  })

  it.each(['png', 'text/plain; charset=utf-8', 'text/"x"', 'a/b/c', '/png', 'image/', 'text/plain\r\nX: y', 'テキスト/plain'])(
    '%s is refused',
    (raw) => {
      expect(contentTypeOf(raw)).toHaveProperty('problem')
    },
  )
})

describe('a declared size', () => {
  it.each([1, 1024, MAX_PAGE_FILE_BYTES])('%s is accepted', (size) => {
    expect(fileSizeProblem(size)).toBeUndefined()
  })

  it.each([0, -1, 1.5, Number.NaN, MAX_PAGE_FILE_BYTES + 1])('%s is refused', (size) => {
    expect(fileSizeProblem(size)).toBeTypeOf('string')
  })

  it('is 25 MiB at most', () => {
    expect(MAX_PAGE_FILE_BYTES).toBe(26_214_400)
  })
})

describe('where the bytes are kept', () => {
  it('is files/ and the id, nothing of the page or the name', () => {
    expect(fileKey(ID)).toBe(`files/${ID}`)
  })
})

describe('the name a download is saved as', () => {
  it('is the name itself when it is plain ASCII', () => {
    expect(contentDisposition('report.pdf')).toBe(`attachment; filename="report.pdf"; filename*=UTF-8''report.pdf`)
  })

  it('carries Japanese exactly in filename*, with an ASCII stand-in', () => {
    expect(contentDisposition('報告書.pdf')).toBe(
      `attachment; filename="___.pdf"; filename*=UTF-8''%E5%A0%B1%E5%91%8A%E6%9B%B8.pdf`,
    )
  })

  it('never lets a quote or a backslash end the quoted string', () => {
    const header = contentDisposition('a "b" \\c.txt')
    expect(header).toBe(`attachment; filename="a _b_ _c.txt"; filename*=UTF-8''a%20%22b%22%20%5Cc.txt`)
    expect(header.split('"').length).toBe(3)
  })

  it('encodes the characters RFC 8187 does not allow bare', () => {
    expect(contentDisposition("it's (1)*.txt")).toContain(`filename*=UTF-8''it%27s%20%281%29%2A.txt`)
  })

  it('falls back to download when nothing of the name is ASCII', () => {
    expect(asciiFileName('写真')).toBe('download')
  })

  it('is always an attachment, never inline', () => {
    expect(contentDisposition('page.html').startsWith('attachment;')).toBe(true)
  })
})

describe('a file link in a body', () => {
  it('names the file by id', () => {
    expect(fileIdOfHref(`alayashiki-file:${ID}`)).toBe(ID)
  })

  it.each([`https://example.com/${ID}`, 'alayashiki-file:', 'alayashiki-file:not-an-id', `alayashiki-file:${ID}x`, ID])(
    '%s is no file link',
    (href) => {
      expect(fileIdOfHref(href)).toBeUndefined()
    },
  )

  it('is not indexed as a keyword', () => {
    expect(extractKeywords(`See [the screenshot](alayashiki-file:${ID}) and [[Design]].`)).toEqual(['design'])
    expect(extractKeywords(`[shot](alayashiki-file:${ID})`)).toEqual([])
  })
})

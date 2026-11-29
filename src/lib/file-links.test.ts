import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'

import {
  appendFiles,
  browserUploadHeaders,
  fileLinkText,
  formatSize,
  isInlineImageType,
  linkTargetAt,
  localIdOfHref,
  unconfirmedNotice,
} from './file-links'
import { QueuedFilesProvider } from './file-view'
import { Markdown } from './markdown'

const ID = '0f8fad5b-d9cb-469f-a165-70867728950e'

/** A body as the markup a reader's browser is handed. */
const htmlOf = (text: string): string => renderToStaticMarkup(createElement(Markdown, { text }))

/** The button `FileLink` draws for a file, before it is pressed. */
const fileButton = (fileId: string, label: string) =>
  `<button type="button" class="link file" title="Download" data-file-id="${fileId}">${label}</button>`

describe('a link target in a body', () => {
  it('is an http(s) address, as it always was', () => {
    const text = '[a](https://example.com/x) rest'
    expect(linkTargetAt(text, 4)).toEqual({ href: 'https://example.com/x' })
  })

  it('is a file of this workspace, by id', () => {
    const text = `[shot](alayashiki-file:${ID})`
    expect(linkTargetAt(text, 7)).toEqual({ fileId: ID, href: `alayashiki-file:${ID}` })
  })

  it.each([
    ['another scheme', '[a](javascript:alert(1))'],
    ['a file link naming no id', '[a](alayashiki-file:nope)'],
    ['a space before the close', '[a](https://example.com x)'],
    ['no close', '[a](https://example.com'],
    ['nothing', '[a]()'],
  ])('is nothing for %s', (_why, text) => {
    expect(linkTargetAt(text, 4)).toBeUndefined()
  })
})

describe('a file link, drawn', () => {
  it('is the file button, with the id and the label and no URL, in the text around it', () => {
    const html = htmlOf(`see [the screenshot](alayashiki-file:${ID}) here`)
    expect(html).toContain(`<p>see ${fileButton(ID, 'the screenshot')} here</p>`)
    expect(html).not.toMatch(/https?:|<a /)
  })

  it('is its words, and no link or button, when the id is not one', () => {
    const html = htmlOf('[s](alayashiki-file:nope)')
    expect(html).toContain('<p>s</p>')
    expect(html).not.toMatch(/<a |<button/)
  })

  it('still draws an https link as a link', () => {
    expect(htmlOf('[a](https://example.com/)')).toContain(
      '<a href="https://example.com/" rel="noreferrer noopener" target="_blank">a</a>',
    )
  })
})

describe('the browser upload', () => {
  it('sends every signed header but Content-Length, which fetch sets itself', () => {
    expect(
      browserUploadHeaders([
        { name: 'Content-Type', value: 'image/png' },
        { name: 'Content-Length', value: '12' },
        { name: 'If-None-Match', value: '*' },
        null,
      ]),
    ).toEqual({ 'Content-Type': 'image/png', 'If-None-Match': '*' })
  })
})

describe('what a reader is shown', () => {
  it.each([
    [0, '0 B'],
    [1023, '1023 B'],
    [1536, '1.5 KiB'],
    [25 * 1024 * 1024, '25.0 MiB'],
  ])('%s bytes is %s', (bytes, shown) => {
    expect(formatSize(bytes)).toBe(shown)
  })

  it('offers the body text that links a file, with brackets in its name made harmless', () => {
    expect(fileLinkText('a [b].png', ID)).toBe(`[a  b .png](alayashiki-file:${ID})`)
    expect(htmlOf(fileLinkText('x [1].png', ID))).toContain(fileButton(ID, 'x  1 .png'))
  })
})

describe('the next page of files, appended', () => {
  const file = (fileId: string, name = fileId) => ({ fileId, name })

  it('goes after those already listed, in the order it came', () => {
    expect(appendFiles([file('a'), file('b')], [file('c'), file('d')]).map((f) => f.fileId)).toEqual(['a', 'b', 'c', 'd'])
  })

  it('leaves out a file already listed, keeping it where it first appeared', () => {
    const appended = appendFiles([file('a', 'first'), file('b')], [file('a', 'again'), file('c'), file('c')])
    expect(appended).toEqual([file('a', 'first'), file('b'), file('c')])
  })

  it('skips the holes a list from the API can have', () => {
    expect(appendFiles([file('a')], [null, undefined, file('b')]).map((f) => f.fileId)).toEqual(['a', 'b'])
  })

  it('does not change what it was given', () => {
    const before = [file('a')]
    appendFiles(before, [file('b')])
    expect(before).toEqual([file('a')])
  })
})

describe('an upload whose bytes went but could not be confirmed (#208)', () => {
  const template = 'sent, but confirming failed: {reason}.'

  it('says nothing when the confirmation answered without errors', () => {
    expect(unconfirmedNotice(template, undefined)).toBeNull()
    expect(unconfirmedNotice(template, null)).toBeNull()
    expect(unconfirmedNotice(template, [])).toBeNull()
  })

  it('names the first error the confirmation answered with', () => {
    expect(unconfirmedNotice(template, [{ message: 'Rate exceeded' }, { message: 'second' }])).toBe(
      'sent, but confirming failed: Rate exceeded.',
    )
  })

  it('still says so when the error carries no message', () => {
    expect(unconfirmedNotice(template, [{}])).toBe('sent, but confirming failed: fileUrl failed.')
    expect(unconfirmedNotice(template, [{ message: '' }])).toBe('sent, but confirming failed: fileUrl failed.')
  })

  it('puts a reason holding $ in as it is', () => {
    expect(unconfirmedNotice(template, [{ message: "costs $& and $'" }])).toBe(
      "sent, but confirming failed: costs $& and $'.",
    )
  })
})

describe('a picture of a file, drawn (#268)', () => {
  it('is the picture of the file, by id, showing its alt text while it loads, and no URL', () => {
    const html = htmlOf(`see ![the screen](alayashiki-file:${ID}) here`)
    expect(html).toContain('<p>see <span class="file-image loading">the screen</span> here</p>')
    expect(html).not.toMatch(/https?:|<img/)
  })

  it('is a link to an address, never a picture of it, since no page may make a reader fetch one', () => {
    const html = htmlOf('![x](https://example.com/a.png)')
    expect(html).toContain('<a href="https://example.com/a.png" rel="noreferrer noopener" target="_blank">x</a>')
    expect(html).not.toContain('<img')
  })

  it('is its alt text for a scheme that is not drawn', () => {
    const html = htmlOf('![x](javascript:alert(1))')
    expect(html).toContain('<p>x</p>')
    expect(html).not.toMatch(/<img|<a /)
  })

  it('leaves ![[…]] the ! and the wiki link it was', () => {
    expect(htmlOf('![[Design]]')).toContain('<p>!<a class="wiki" data-keyword="design" href="/page/Design">Design</a></p>')
  })

  it('is drawn only for the raster types, never an SVG', () => {
    expect(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'IMAGE/PNG'].every(isInlineImageType)).toBe(true)
    expect(['image/svg+xml', 'text/html', 'application/pdf', ''].some(isInlineImageType)).toBe(false)
  })
})

describe('a file an editor holds and has not uploaded (#268)', () => {
  it('is read as a local id, never as a file of the workspace', () => {
    expect(linkTargetAt('[a](alayashiki-file:local-1)', 4)).toEqual({ localId: 'local-1', href: 'alayashiki-file:local-1' })
    expect(localIdOfHref('alayashiki-file:local-')).toBeUndefined()
    expect(localIdOfHref(`alayashiki-file:${ID}`)).toBeUndefined()
  })

  it('is a name not attached in a saved body or a version in the history, never a link', () => {
    const html = renderToStaticMarkup(
      createElement(Markdown, { text: '![a.png](alayashiki-file:local-1) and [b.pdf](alayashiki-file:local-2)' }),
    )
    expect(html).toContain('a.png')
    expect(html).toContain('b.pdf')
    expect(html.match(/not attached/g)).toHaveLength(2)
    expect(html).not.toMatch(/<a |<button|<img/)
  })

  it('is said to be attached on save in the editor that holds it', () => {
    const files = new Map([['local-2', new File(['x'], 'b.pdf', { type: 'application/pdf' })]])
    const html = renderToStaticMarkup(
      createElement(QueuedFilesProvider, {
        files,
        children: createElement(Markdown, { text: '[b.pdf](alayashiki-file:local-2) [c](alayashiki-file:local-3)' }),
      }),
    )
    expect(html).toContain('attached when saved')
    expect(html).toContain('not attached')
  })
})

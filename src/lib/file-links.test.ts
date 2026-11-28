import { createElement, isValidElement } from 'react'
import type { ReactElement } from 'react'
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
import { FileImage, FileLink, QueuedFile, QueuedFilesProvider } from './file-view'
import { inline, Markdown } from './markdown'

const ID = '0f8fad5b-d9cb-469f-a165-70867728950e'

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
  const elementsOf = (text: string) => inline(text, 'k').filter(isValidElement) as ReactElement<Record<string, unknown>>[]

  it('is the file button, with the id and the label and no URL', () => {
    const [link] = elementsOf(`see [the screenshot](alayashiki-file:${ID}) here`)
    expect(link?.type).toBe(FileLink)
    expect(link?.props).toEqual({ fileId: ID, label: 'the screenshot' })
    expect(JSON.stringify(link?.props)).not.toMatch(/https?:/)
  })

  it('leaves the text around it as it was', () => {
    const nodes = inline(`see [s](alayashiki-file:${ID}) here`, 'k')
    expect(nodes[0]).toBe('see ')
    expect(nodes[2]).toBe(' here')
  })

  it('is plain text when the id is not one', () => {
    expect(inline('[s](alayashiki-file:nope)', 'k')).toEqual(['[s](alayashiki-file:nope)'])
  })

  it('still draws an https link as a link', () => {
    const [link] = elementsOf('[a](https://example.com/)')
    expect(link?.type).toBe('a')
    expect(link?.props.href).toBe('https://example.com/')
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
    const [link] = inline(fileLinkText('x [1].png', ID), 'k').filter(isValidElement) as ReactElement<
      Record<string, unknown>
    >[]
    expect(link?.props).toEqual({ fileId: ID, label: 'x  1 .png' })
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
  const elementsOf = (text: string) => inline(text, 'k').filter(isValidElement) as ReactElement<Record<string, unknown>>[]

  it('is the picture of the file, by id, with its alt text and no URL', () => {
    const nodes = inline(`see ![the screen](alayashiki-file:${ID}) here`, 'k')
    expect(nodes[0]).toBe('see ')
    expect(nodes[2]).toBe(' here')
    const [picture] = elementsOf(`![the screen](alayashiki-file:${ID})`)
    expect(picture?.type).toBe(FileImage)
    expect(picture?.props).toEqual({ fileId: ID, alt: 'the screen' })
  })

  it('shows its alt text while it loads, and puts no URL in the page', () => {
    const html = renderToStaticMarkup(createElement(Markdown, { text: `![the screen](alayashiki-file:${ID})` }))
    expect(html).toContain('the screen')
    expect(html).not.toMatch(/https?:|<img/)
  })

  it('is the ! and the link it always was for an address, which no page may make a reader fetch', () => {
    const nodes = inline('![x](https://example.com/a.png)', 'k')
    expect(nodes[0]).toBe('!')
    const link = nodes[1] as ReactElement<Record<string, unknown>>
    expect(link.type).toBe('a')
    expect(link.props.href).toBe('https://example.com/a.png')
  })

  it('is text for a scheme that is not drawn, as a link to it was', () => {
    expect(inline('![x](javascript:alert(1))', 'k')).toEqual(['![x](javascript:alert(1))'])
    expect(inline('![](alayashiki-file:' + ID + ')', 'k')).toEqual([`![](alayashiki-file:${ID})`])
  })

  it('leaves ![[…]] the ! and the wiki link it was', () => {
    const nodes = inline('![[Design]]', 'k')
    expect(nodes[0]).toBe('!')
    expect((nodes[1] as ReactElement<Record<string, unknown>>).props['data-keyword']).toBe('design')
  })

  it('is drawn only for the raster types, never an SVG', () => {
    expect(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'IMAGE/PNG'].every(isInlineImageType)).toBe(true)
    expect(['image/svg+xml', 'text/html', 'application/pdf', ''].some(isInlineImageType)).toBe(false)
  })
})

describe('a file an editor holds and has not uploaded (#268)', () => {
  const elementsOf = (text: string) => inline(text, 'k').filter(isValidElement) as ReactElement<Record<string, unknown>>[]

  it('is read as a local id, never as a file of the workspace', () => {
    expect(linkTargetAt('[a](alayashiki-file:local-1)', 4)).toEqual({ localId: 'local-1', href: 'alayashiki-file:local-1' })
    expect(localIdOfHref('alayashiki-file:local-')).toBeUndefined()
    expect(localIdOfHref(`alayashiki-file:${ID}`)).toBeUndefined()
  })

  it('is the queued file, as a picture or as a name', () => {
    const [picture, named] = elementsOf('![a.png](alayashiki-file:local-1) [b.pdf](alayashiki-file:local-2)')
    expect(picture?.type).toBe(QueuedFile)
    expect(picture?.props).toEqual({ localId: 'local-1', label: 'a.png', image: true })
    expect(named?.type).toBe(QueuedFile)
    expect(named?.props).toEqual({ localId: 'local-2', label: 'b.pdf', image: false })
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

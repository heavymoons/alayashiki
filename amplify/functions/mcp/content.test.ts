import { describe, expect, it } from 'vitest'

import { IMAGE_DATA_FIELD, IMAGE_TYPE_FIELD, toolContent } from './content'

describe('what a tool result becomes on the wire', () => {
  it('leaves every other tool answering exactly as it did', () => {
    // The single text block was the only shape there was. Nothing about adding
    // a second one may change what the rest of them send.
    expect(toolContent({ objectId: 'obj-1', title: 'a note' })).toEqual([
      { type: 'text', text: JSON.stringify({ objectId: 'obj-1', title: 'a note' }, null, 2) },
    ])
    expect(toolContent(null)).toEqual([{ type: 'text', text: 'null' }])
    expect(toolContent([1, 2])).toEqual([{ type: 'text', text: JSON.stringify([1, 2], null, 2) }])
    expect(toolContent('done')).toEqual([{ type: 'text', text: '"done"' }])
  })

  it('puts the bytes in an image block and the rest beside them as text', () => {
    const blocks = toolContent({
      [IMAGE_DATA_FIELD]: 'aGVsbG8=',
      [IMAGE_TYPE_FIELD]: 'image/png',
      metadata: { objectId: 'obj-1', width: 4, height: 4 },
    })
    expect(blocks).toEqual([
      { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' },
      {
        type: 'text',
        text: JSON.stringify({ metadata: { objectId: 'obj-1', width: 4, height: 4 } }, null, 2),
      },
    ])
  })

  it('does not repeat the bytes in the text, which would bill them twice', () => {
    const [, text] = toolContent({
      [IMAGE_DATA_FIELD]: 'aGVsbG8=',
      [IMAGE_TYPE_FIELD]: 'image/jpeg',
      metadata: { objectId: 'obj-1' },
    })
    expect(text).toEqual({ type: 'text', text: expect.not.stringContaining('aGVsbG8=') })
    expect(text).toEqual({ type: 'text', text: expect.not.stringContaining(IMAGE_DATA_FIELD) })
  })

  it('needs both fields, since one without the other says nothing', () => {
    // A fallback answer carries the metadata and a link and no bytes; it must
    // come back as text, not as an image block with an empty type.
    const fallback = {
      metadata: { objectId: 'obj-1' },
      url: 'https://example.invalid/signed',
      reason: 'unsupported_format',
    }
    expect(toolContent(fallback)).toEqual([
      { type: 'text', text: JSON.stringify(fallback, null, 2) },
    ])
    expect(toolContent({ [IMAGE_DATA_FIELD]: 'aGVsbG8=' })[0]!.type).toBe('text')
    expect(toolContent({ [IMAGE_TYPE_FIELD]: 'image/png' })[0]!.type).toBe('text')
    // A non-string in either field is not bytes to send.
    expect(toolContent({ [IMAGE_DATA_FIELD]: 42, [IMAGE_TYPE_FIELD]: 'image/png' })[0]!.type).toBe(
      'text',
    )
  })
})

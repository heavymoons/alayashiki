import { describe, expect, it } from 'vitest'

import {
  cleanCss,
  imageFileOf,
  parseSvg,
  sanitizeSvg,
  serializeSvg,
  svgInsertRange,
  svgKeywordText,
  svgSummaryText,
} from './svg'

const FILE = '0b5e7a52-6f0c-4a7e-9a3e-2b1c8d9e0f11'

/** The drawing as it would be drawn, with the given files read in. */
const drawn = (source: string, images: Record<string, string> = {}): string => {
  const sanitized = sanitizeSvg(source)
  if (!sanitized.ok) throw new Error(sanitized.error)
  return serializeSvg(sanitized.root, new Map(Object.entries(images)))
}

const removedFrom = (source: string): string[] => {
  const sanitized = sanitizeSvg(source)
  if (!sanitized.ok) throw new Error(sanitized.error)
  return sanitized.removed
}

describe('reading SVG source', () => {
  it('reads elements, attributes, text, CDATA and the five entities', () => {
    const parsed = parseSvg(
      '<?xml version="1.0"?>\n<!-- made by hand -->\n<svg viewBox=\'0 0 10 10\'><text x="1">a &amp; b &lt;c&gt; &#x41;&#66;<![CDATA[<raw>]]></text></svg>\n',
    )
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.root.name).toBe('svg')
    expect(parsed.root.attributes).toEqual([['viewBox', '0 0 10 10']])
    const text = parsed.root.children[0]!
    expect(text.kind === 'element' && text.children.map((child) => (child.kind === 'text' ? child.value : '')).join('')).toBe(
      'a & b <c> AB<raw>',
    )
  })

  it('says where the source stops being well-formed', () => {
    const cases: [string, RegExp][] = [
      ['<svg><g></svg>', /<\/svg> at line 1, column 9 closes <g>/],
      ['<svg>', /<svg> is not closed/],
      ['<svg a="1" a="2"/>', /a is given twice/],
      ['<svg a=1/>', /not in quotes/],
      ['<svg>AT&T</svg>', /a bare &/],
      ['<svg>&nbsp;</svg>', /&nbsp; .* is not an entity XML knows/],
      ['<svg/><svg/>', /a second top-level element/],
      ['text<svg/>', /text outside the <svg> element/],
      ['', /there is no element/],
      ['<svg>\n  <rect x="1" y="2"\n</svg>', /line 3/],
    ]
    for (const [source, error] of cases) {
      const parsed = parseSvg(source)
      expect(parsed.ok, source).toBe(false)
      if (!parsed.ok) expect(parsed.error, source).toMatch(error)
    }
  })

  it('refuses a DOCTYPE that declares anything, and reads past one that does not', () => {
    const bomb = '<!DOCTYPE svg [<!ENTITY a "aaaaaaaa"><!ENTITY b "&a;&a;&a;">]><svg>&b;</svg>'
    const refused = parseSvg(bomb)
    expect(refused.ok).toBe(false)
    if (!refused.ok) expect(refused.error).toMatch(/DOCTYPE that declares/)
    expect(parseSvg('<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "svg11.dtd"><svg/>').ok).toBe(true)
  })

  it('reads a large drawing in one pass', () => {
    const rects = Array.from({ length: 5000 }, (_, i) => `<rect id="r${i}" x="${i}" y="0" width="1" height="1"/>`).join('')
    const started = Date.now()
    expect(parseSvg(`<svg>${rects}</svg>`).ok).toBe(true)
    expect(Date.now() - started).toBeLessThan(2000)
  })
})

describe('what is drawn of a drawing', () => {
  it('keeps shapes, text, gradients and references within the drawing', () => {
    const source =
      '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 100 50">' +
      '<defs><linearGradient id="g"><stop offset="0" stop-color="#fff"/></linearGradient></defs>' +
      '<rect id="background" width="100" height="50" fill="url(#g)"/>' +
      '<use xlink:href="#background"/>' +
      '<text id="headline" x="4" y="30" style="font-weight: bold">見出し</text></svg>'
    expect(drawn(source)).toBe(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 50">' +
        '<defs><linearGradient id="g"><stop offset="0" stop-color="#fff"/></linearGradient></defs>' +
        '<rect id="background" width="100" height="50" fill="url(#g)"/>' +
        '<use href="#background"/>' +
        '<text id="headline" x="4" y="30" style="font-weight: bold">見出し</text></svg>',
    )
    expect(removedFrom(source)).toEqual([])
  })

  it('takes out scripts, foreignObject, animation and embedded documents', () => {
    const source =
      '<svg><script>alert(1)</script><foreignObject><div>x</div></foreignObject>' +
      '<set attributeName="href" to="javascript:alert(1)"/><animate/><iframe/><feImage/>' +
      '<rect width="1" height="1"/></svg>'
    expect(drawn(source)).toBe('<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>')
    expect(removedFrom(source)).toEqual(['<script>', '<foreignObject>', '<set>', '<animate>', '<iframe>', '<feImage>'])
  })

  it('takes out event attributes and anything not on the allowlist', () => {
    const source = '<svg onload="alert(1)"><rect onclick="x()" ONMOUSEOVER="y()" data-x="1" width="1"/></svg>'
    expect(drawn(source)).toBe('<svg xmlns="http://www.w3.org/2000/svg"><rect width="1"/></svg>')
    expect(removedFrom(source)).toEqual(['onload', 'onclick', 'ONMOUSEOVER', 'data-x'])
  })

  it('keeps no href that leaves the drawing, and no url() that would fetch', () => {
    const source =
      '<svg><a href="https://example.com"><text>kept</text></a>' +
      '<use href="https://example.com/s.svg#x"/><use href="javascript:alert(1)"/>' +
      '<image href="https://example.com/p.png"/><image href="data:image/png;base64,AAAA"/>' +
      '<rect fill="url(https://example.com/f)" stroke="url(#ok)"/>' +
      '<rect style="fill: url(https://example.com/f)"/></svg>'
    expect(drawn(source)).toBe(
      '<svg xmlns="http://www.w3.org/2000/svg"><text>kept</text><use/><use/><image/><image/>' +
        '<rect stroke="url(#ok)"/><rect/></svg>',
    )
    expect(removedFrom(source)).toEqual([
      '<a>',
      'href="https://example.com/s.svg#x"',
      'href="javascript:alert(1)"',
      'href="https://example.com/p.png"',
      'href="data:image/png;base64,AAAA"',
      'fill="url(https://example.com/f)"',
      'style',
    ])
  })

  it('keeps a style sheet only while it fetches nothing and hides nothing', () => {
    expect(cleanCss('.a { fill: red } #b { stroke: url(#g) }')).toBe('.a { fill: red } #b { stroke: url(#g) }')
    expect(cleanCss('@import "https://example.com/x.css";')).toBeUndefined()
    expect(cleanCss('@font-face { src: local(x) }')).toBeUndefined()
    expect(cleanCss('.a { background: url(https://example.com/x.png) }')).toBeUndefined()
    expect(cleanCss(".a { background: url('//example.com/x.png') }")).toBeUndefined()
    expect(cleanCss('.a { background: u\\72l(x) }')).toBeUndefined()
    expect(cleanCss('.a { background-image: image-set("x.png" 1x) }')).toBeUndefined()
    expect(drawn('<svg><style>.a{fill:red}</style><style>@import "x";</style></svg>')).toBe(
      '<svg xmlns="http://www.w3.org/2000/svg"><style>.a{fill:red}</style></svg>',
    )
  })

  it('takes out a nested <svg> and elements with a namespace prefix', () => {
    expect(drawn('<svg><svg><rect/></svg><sodipodi:namedview/></svg>')).toBe('<svg xmlns="http://www.w3.org/2000/svg"/>')
  })

  it('answers why when the top element is not <svg>', () => {
    const sanitized = sanitizeSvg('<html><body/></html>')
    expect(sanitized.ok).toBe(false)
    if (!sanitized.ok) expect(sanitized.error).toMatch(/the top element is <html>/)
  })

  it('escapes what it writes back, so text cannot become markup', () => {
    expect(drawn('<svg><text>&lt;script&gt;&amp;</text><desc id="a&quot;b">x</desc></svg>')).toBe(
      '<svg xmlns="http://www.w3.org/2000/svg"><text>&lt;script&gt;&amp;</text><desc id="a&quot;b">x</desc></svg>',
    )
  })
})

describe('pictures in a drawing', () => {
  it('counts the images that point at each file, workspace and editor ones alike', () => {
    const sanitized = sanitizeSvg(
      `<svg><image href="alayashiki-file:${FILE}"/><image xlink:href="alayashiki-file:${FILE}"/>` +
        '<image href="alayashiki-file:local-1234"/><image href="alayashiki-file:not-an-id"/></svg>',
    )
    expect(sanitized.ok && [...sanitized.imageCounts]).toEqual([[FILE, 2], ['local-1234', 1]])
    expect(sanitized.ok && sanitized.removed).toEqual(['href="alayashiki-file:not-an-id"'])
  })

  it('draws each with the bytes it was given, and one whose file could not be read with no href', () => {
    const source = `<svg><image id="photo" href="alayashiki-file:${FILE}" width="10"/><image href="alayashiki-file:local-9"/></svg>`
    expect(drawn(source, { [FILE]: 'data:image/png;base64,iVBOR' })).toBe(
      '<svg xmlns="http://www.w3.org/2000/svg"><image id="photo" href="data:image/png;base64,iVBOR" width="10"/><image/></svg>',
    )
  })

  it('takes href over xlink:href in either order, so neither is written twice', () => {
    const other = '7c9e6679-7425-40de-944b-e07fc1f90ae7'
    for (const pair of [
      `href="alayashiki-file:${FILE}" xlink:href="alayashiki-file:${other}"`,
      `xlink:href="alayashiki-file:${other}" href="alayashiki-file:${FILE}"`,
    ]) {
      const source = `<svg xmlns:xlink="http://www.w3.org/1999/xlink"><image ${pair}/></svg>`
      const sanitized = sanitizeSvg(source)
      expect(sanitized.ok && [...sanitized.imageCounts]).toEqual([[FILE, 1]])
      expect(drawn(source, { [FILE]: 'data:a', [other]: 'data:b' })).toBe(
        '<svg xmlns="http://www.w3.org/2000/svg"><image href="data:a"/></svg>',
      )
    }
    const use = drawn('<svg><use xlink:href="#b" href="#a"/><use xlink:href="#b"/></svg>')
    expect(use).toBe('<svg xmlns="http://www.w3.org/2000/svg"><use href="#a"/><use href="#b"/></svg>')
    expect(parseSvg(use).ok).toBe(true)
    // An href that is not kept is not made up for by the other.
    expect(drawn('<svg><use href="https://example.com/" xlink:href="#a"/></svg>')).toContain('<use/>')
  })

  it('reads only its own scheme as a file', () => {
    expect(imageFileOf(`alayashiki-file:${FILE}`)).toBe(FILE)
    expect(imageFileOf('alayashiki-file:local-abc')).toBe('local-abc')
    expect(imageFileOf(`https://example.com/${FILE}`)).toBeUndefined()
    expect(imageFileOf('alayashiki-file:../etc/passwd')).toBeUndefined()
  })
})

describe('what a drawing declares about itself', () => {
  it('is the text of its <title> and <desc>, and not of the <text> it draws', () => {
    const source =
      '<svg><title>Show heading [[Morning news]]</title><desc>For [[Script: Episode 1]] and #12</desc>' +
      '<text>[[Not a keyword]]</text><g><desc>[[Nested]]</desc></g><!-- <title>[[Commented]]</title> --></svg>'
    expect(svgKeywordText(source)).toBe('Show heading [[Morning news]]\n\nFor [[Script: Episode 1]] and #12\n\n[[Nested]]')
  })

  it('is still read from a drawing that does not parse', () => {
    const broken = '<svg><title>[[Kept]]</title><desc>a &amp; [[b]]</desc><text>[[no]]</text><g></svg>'
    expect(parseSvg(broken).ok).toBe(false)
    expect(svgKeywordText(broken)).toBe('[[Kept]]\n\na & [[b]]')
  })

  it('is summarised for listings as its title and description, never its markup', () => {
    expect(svgSummaryText('<svg><title>Heading</title><desc>Blue band</desc><rect/></svg>')).toBe('Heading — Blue band')
    expect(svgSummaryText('<svg><rect/></svg>')).toBe('')
  })
})

describe('a body written to be hard to read (#339)', () => {
  it('refuses an entity named after something every object has', () => {
    for (const name of ['constructor', 'toString', '__proto__']) {
      expect(parseSvg(`<svg><title>&${name};</title></svg>`).ok).toBe(false)
    }
  })

  it('reads the keywords of a broken body in time that grows with its length', () => {
    const size = 384 * 1024
    for (const piece of ['<!--', '<title>', '<title', '<desc><![CDATA[']) {
      const began = performance.now()
      svgKeywordText(piece.repeat(Math.floor(size / piece.length)))
      expect(performance.now() - began, piece).toBeLessThan(1000)
    }
  })

  it('still finds what a broken body declared', () => {
    expect(
      svgKeywordText('<svg><!-- <title>[[no]]</title> --><title id="t">[[a]] &amp; <b>x</b></title><desc><![CDATA[[[b]]]]></desc><g>'),
    ).toBe('[[a]] & x\n\n[[b]]')
  })
})

describe('where a picture can be put in (#339)', () => {
  const source = [
    '<?xml version="1.0"?>',
    '<!-- <svg> -->',
    '<svg viewBox="0 0 9 9">',
    '  <title>A name</title>',
    '  <!-- a note -->',
    '  <g id="photos"><rect width="1"/></g>',
    '  <text>words</text>',
    '</svg>',
    '',
  ].join('\n')
  const at = (text: string, into = 0) => source.indexOf(text) + into
  const end = at('</svg>')
  const put = (start: number, stop = start) => svgInsertRange(source, start, stop)

  it('is the selection between elements', () => {
    for (const caret of [at('  <title'), at('<title'), at('<g '), at('<rect'), at('</g>'), end]) {
      expect(put(caret)).toEqual({ ok: true, start: caret, end: caret })
    }
    expect(put(at('<rect'), at('</g>'))).toEqual({ ok: true, start: at('<rect'), end: at('</g>') })
  })

  it('is before the end tag when asked for outside the drawing, keeping what was selected', () => {
    const before = { ok: true, start: end, end }
    expect(put(0)).toEqual(before)
    expect(put(at('<svg viewBox'))).toEqual(before)
    expect(put(source.length)).toEqual(before)
    expect(put(0, source.length)).toEqual(before)
  })

  it('is refused in a tag, an attribute, a comment, or an element that draws no picture', () => {
    const refused = { ok: false, reason: 'place' }
    for (const caret of [
      at('viewBox'), at('0 0 9 9', 2), at('a note'), at('A name', 2), at('words', 2), at('photos', 1), at('</g>', 2), end + 2,
    ]) {
      expect(put(caret)).toEqual(refused)
    }
    // Half an element selected: what is left would not parse.
    expect(put(at('<g '), at('<rect'))).toEqual(refused)
    expect(svgInsertRange('<svg/>', 0, 0)).toEqual(refused)
  })

  it('is not known in a source that does not parse', () => {
    expect(svgInsertRange('<svg><g></svg>', 5, 5)).toEqual({ ok: false, reason: 'broken' })
    expect(svgInsertRange('', 0, 0)).toEqual({ ok: false, reason: 'broken' })
  })
})

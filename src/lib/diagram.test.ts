import { describe, expect, it } from 'vitest'

import {
  DIAGRAM_FRAME_CSP,
  diagramCacheKey,
  type Drawing,
  drawingFor,
  isMermaidInfo,
  MAX_DIAGRAM_ERROR_LENGTH,
  MAX_DIAGRAM_SVG_LENGTH,
  readFrameMessage,
  svgDataUrl,
} from './diagram'

const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 20"><text>A</text></svg>'

/**
 * What the frame may answer (#253). It runs a member's diagram through a
 * library, so each of these is a message an attacker could have composed.
 */
describe('reading a message from the diagram frame', () => {
  it('reads the four messages it may send', () => {
    expect(readFrameMessage({ type: 'ready' })).toEqual({ type: 'ready' })
    expect(readFrameMessage({ type: 'rendered', id: 'd1', svg, width: 10, height: 20 })).toEqual({
      type: 'rendered',
      id: 'd1',
      svg,
      width: 10,
      height: 20,
    })
    expect(readFrameMessage({ type: 'failed', id: 'd1', error: 'Parse error on line 2' })).toEqual({
      type: 'failed',
      id: 'd1',
      error: 'Parse error on line 2',
    })
    expect(readFrameMessage({ type: 'unavailable', error: 'Mermaid did not load' })).toEqual({
      type: 'unavailable',
      error: 'Mermaid did not load',
    })
  })

  it('drops what is not an object of a known type', () => {
    for (const data of [null, undefined, 'ready', 42, ['ready'], {}, { type: 'render', id: 'd1', source: 'x' }, { type: 'READY' }]) {
      expect(readFrameMessage(data), JSON.stringify(data)).toBeUndefined()
    }
  })

  it('drops a drawing that is not an SVG, whatever it would have been', () => {
    for (const markup of [
      '<html><script>alert(1)</script></html>',
      '<script>alert(1)</script><svg></svg>',
      '<svgx></svgx>',
      'javascript:alert(1)',
      '',
    ]) {
      expect(readFrameMessage({ type: 'rendered', id: 'd1', svg: markup, width: 1, height: 1 }), markup).toBeUndefined()
    }
  })

  it('drops a drawing past the size limit, or with a size that is no size', () => {
    const huge = `<svg>${'x'.repeat(MAX_DIAGRAM_SVG_LENGTH)}</svg>`
    expect(readFrameMessage({ type: 'rendered', id: 'd1', svg: huge, width: 1, height: 1 })).toBeUndefined()
    for (const width of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, '10', 1e9, undefined]) {
      expect(readFrameMessage({ type: 'rendered', id: 'd1', svg, width, height: 1 }), String(width)).toBeUndefined()
    }
  })

  it('drops a drawing or a failure that names no request', () => {
    expect(readFrameMessage({ type: 'rendered', id: 1, svg, width: 1, height: 1 })).toBeUndefined()
    expect(readFrameMessage({ type: 'rendered', svg, width: 1, height: 1 })).toBeUndefined()
    expect(readFrameMessage({ type: 'failed', error: 'x' })).toBeUndefined()
  })

  it('keeps an error short and says something when it says nothing', () => {
    const long = readFrameMessage({ type: 'failed', id: 'd1', error: 'e'.repeat(10_000) })
    expect(long?.type === 'failed' && long.error.length).toBe(MAX_DIAGRAM_ERROR_LENGTH + 1)
    expect(readFrameMessage({ type: 'failed', id: 'd1', error: { toString: () => 'x' } })).toEqual({
      type: 'failed',
      id: 'd1',
      error: 'unknown error',
    })
    expect(readFrameMessage({ type: 'unavailable' })).toEqual({ type: 'unavailable', error: 'unknown error' })
  })

  it('takes only the fields it knows, so nothing else rides along to the page', () => {
    const read = readFrameMessage({ type: 'rendered', id: 'd1', svg, width: 1, height: 1, href: 'javascript:alert(1)' })
    expect(read && Object.keys(read).sort()).toEqual(['height', 'id', 'svg', 'type', 'width'])
  })
})

describe('the drawing as an image', () => {
  it('is a percent-encoded data: URL that decodes to the SVG, labels in any script included', () => {
    const labelled = '<svg viewBox="0 0 1 1"><text>設計 & "x" #1 %</text></svg>'
    const url = svgDataUrl(labelled)
    expect(url.startsWith('data:image/svg+xml;charset=utf-8,')).toBe(true)
    // Nothing in the address can end it or start another part of it.
    expect(url.slice('data:image/svg+xml;charset=utf-8,'.length)).not.toMatch(/[<>"#\s]/)
    expect(decodeURIComponent(url.slice(url.indexOf(',') + 1))).toBe(labelled)
  })

  it('is cached by theme and source together', () => {
    expect(diagramCacheKey('dark', 'graph TD')).not.toBe(diagramCacheKey('default', 'graph TD'))
    expect(diagramCacheKey('dark', 'a\nb')).not.toBe(diagramCacheKey('dark', 'a b'))
  })
})

/**
 * Which answer a diagram shows. The review case: a drawing of `A --> B`
 * stayed on screen after the source was edited to `A --> C`, beside a
 * disclosure that already read `A --> C`.
 */
describe('the drawing shown for the source on screen', () => {
  const before = diagramCacheKey('default', 'graph TD\nA --> B')
  const edited = diagramCacheKey('default', 'graph TD\nA --> C')
  const darkened = diagramCacheKey('dark', 'graph TD\nA --> B')
  const drawn: Drawing = { ok: true, svg, width: 10, height: 20 }
  const broken: Drawing = { ok: false, error: 'Parse error on line 2' }
  const nothingCached = () => undefined

  it('is the answer held for this very source and theme', () => {
    expect(drawingFor({ key: before, drawing: drawn }, before, nothingCached)).toBe(drawn)
    expect(drawingFor({ key: before, drawing: broken }, before, nothingCached)).toBe(broken)
  })

  it('is nothing yet once the source is edited, so the new source shows while it is drawn', () => {
    expect(drawingFor({ key: before, drawing: drawn }, edited, nothingCached)).toBeUndefined()
  })

  it('is nothing yet once the theme changes, so a light drawing is not shown as the dark one', () => {
    expect(drawingFor({ key: before, drawing: drawn }, darkened, nothingCached)).toBeUndefined()
  })

  it('does not carry an error over to an edited source, nor a drawing over to a broken one', () => {
    expect(drawingFor({ key: before, drawing: broken }, edited, nothingCached)).toBeUndefined()
    expect(drawingFor({ key: before, drawing: drawn }, edited, (key) => (key === edited ? broken : undefined))).toBe(
      broken,
    )
  })

  it('is taken from the cache for the current key, never for the one held', () => {
    const cache = new Map<string, Drawing>([[edited, drawn]])
    const asked: string[] = []
    const cached = (key: string) => {
      asked.push(key)
      return cache.get(key)
    }
    expect(drawingFor({ key: before, drawing: broken }, edited, cached)).toBe(drawn)
    expect(drawingFor(undefined, edited, cached)).toBe(drawn)
    expect(drawingFor(undefined, before, cached)).toBeUndefined()
    expect(asked).toEqual([edited, edited, before])
  })

  it('is nothing before anything has been asked', () => {
    expect(drawingFor(undefined, before, nothingCached)).toBeUndefined()
  })
})

describe('which fences are diagrams', () => {
  it('is the first word of the info string, mermaid in any case', () => {
    expect(['mermaid', ' Mermaid ', 'MERMAID title', 'mermaid\t{.x}'].every(isMermaidInfo)).toBe(true)
    expect(['', 'js', 'mermaidx', 'mmd', 'text mermaid', 'mer maid'].some(isMermaidInfo)).toBe(false)
  })
})

describe('where the frame is served from', () => {
  it('is sandboxed by its own policy and may load nothing but its scripts', () => {
    const directives = new Map(
      DIAGRAM_FRAME_CSP.split(';').map((part) => {
        const [name, ...values] = part.trim().split(/\s+/)
        return [name!, values.join(' ')]
      }),
    )
    // allow-scripts and nothing else: no same origin, no top navigation, no popups, no forms.
    expect(directives.get('sandbox')).toBe('allow-scripts')
    expect(directives.get('default-src')).toBe("'none'")
    expect(directives.get('script-src')).toBe("'self'")
    expect(directives.get('connect-src')).toBe("'none'")
    expect(directives.get('img-src')).toBe('data:')
    expect(directives.get('form-action')).toBe("'none'")
    expect(directives.get('frame-ancestors')).toBe("'self'")
    expect(DIAGRAM_FRAME_CSP).not.toContain('unsafe-eval')
    expect(directives.get('script-src')).not.toContain('unsafe-inline')
  })
})

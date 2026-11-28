/*
 * Draws Mermaid diagrams for the page that embeds this frame (#253).
 *
 * This runs in an opaque origin — the frame is sandboxed without
 * allow-same-origin — so nothing here can reach the app's session, cookies or
 * API, whatever a diagram makes Mermaid do. The page asks with
 * `{ type: 'render', id, source, theme }` and is answered with the SVG, which
 * it checks and shows only as an image (src/lib/diagram.ts). The cleaning
 * below is a second line, not the first: an SVG in an <img> runs no script and
 * follows no link, whatever it holds.
 */
;(() => {
  'use strict'

  const parent = window.parent
  const post = (message) => parent.postMessage(message, '*')

  if (typeof window.mermaid === 'undefined') {
    post({ type: 'unavailable', error: 'Mermaid did not load' })
    return
  }
  const mermaid = window.mermaid

  let theme
  const configure = (next) => {
    if (theme === next) return
    theme = next
    mermaid.initialize({
      startOnLoad: false,
      // Labels are text and clicks are not wired; a diagram cannot ask for
      // less (`securityLevel` is one of the keys a directive may not change).
      securityLevel: 'strict',
      // SVG text, not HTML in <foreignObject>: what an image draws everywhere.
      htmlLabels: false,
      flowchart: { htmlLabels: false },
      maxTextSize: 50000,
      suppressErrorRendering: true,
      theme: next,
    })
  }

  const UNSAFE_ELEMENTS = 'script, iframe, object, embed'
  const LINK_ATTRIBUTES = ['href', 'xlink:href']

  /** The SVG with nothing that acts, and with a size an <img> can be laid out by. */
  const clean = (markup) => {
    const doc = new DOMParser().parseFromString(markup, 'image/svg+xml')
    const root = doc.documentElement
    if (root.localName !== 'svg' || doc.getElementsByTagName('parsererror').length > 0) {
      throw new Error('Mermaid produced no SVG')
    }
    for (const element of Array.from(root.querySelectorAll(UNSAFE_ELEMENTS))) element.remove()
    for (const element of [root, ...Array.from(root.querySelectorAll('*'))]) {
      for (const attribute of Array.from(element.attributes)) {
        const name = attribute.name.toLowerCase()
        if (name.startsWith('on')) element.removeAttribute(attribute.name)
        else if (LINK_ATTRIBUTES.includes(name) && !attribute.value.trim().startsWith('#')) {
          element.removeAttribute(attribute.name)
        }
      }
    }
    const box = (root.getAttribute('viewBox') || '').trim().split(/[\s,]+/).map(Number)
    const width = Math.ceil(box[2])
    const height = Math.ceil(box[3])
    if (!(width > 0) || !(height > 0)) throw new Error('Mermaid produced a diagram with no size')
    root.setAttribute('width', String(width))
    root.setAttribute('height', String(height))
    root.style.removeProperty('max-width')
    return { svg: new XMLSerializer().serializeToString(root), width, height }
  }

  let serial = 0

  window.addEventListener('message', async (event) => {
    if (event.source !== parent) return
    const data = event.data
    if (!data || data.type !== 'render' || typeof data.id !== 'string' || typeof data.source !== 'string') return
    configure(data.theme === 'dark' ? 'dark' : 'default')
    serial += 1
    const elementId = `diagram-${serial}`
    try {
      const { svg } = await mermaid.render(elementId, data.source)
      post({ type: 'rendered', id: data.id, ...clean(svg) })
    } catch (error) {
      post({ type: 'failed', id: data.id, error: String((error && error.message) || error) })
    } finally {
      // What Mermaid leaves in the body to measure with, drawn or not.
      document.getElementById(elementId)?.remove()
      document.getElementById(`d${elementId}`)?.remove()
    }
  })

  post({ type: 'ready' })
})()

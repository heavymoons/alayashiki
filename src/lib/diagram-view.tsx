'use client'

/**
 * A Mermaid fence on screen (#253): its source until it is drawn, then the
 * drawing as an image.
 *
 * The drawing is done by one hidden frame (`public/diagram/frame.js`), made
 * when the first diagram comes near the screen — a page without one never
 * loads Mermaid, and a page with one loads it once. The frame is sandboxed
 * without `allow-same-origin`, so the library and whatever a diagram makes it
 * do run in an opaque origin, apart from this app's session; what comes back
 * is checked (`readFrameMessage`) and shown only as an `<img>`, where an SVG
 * can run no script and follow no link. Why, at length: `diagram.ts`.
 *
 * Until a drawing arrives, and when none can be made, the source is shown as
 * the code block it would otherwise have been, with a line saying why.
 */
import { useEffect, useRef, useState, useSyncExternalStore } from 'react'

import {
  DIAGRAM_FRAME_PATH,
  diagramCacheKey,
  drawingFor,
  readFrameMessage,
  svgDataUrl,
  type DiagramRequest,
  type DiagramTheme,
  type Drawing,
  type HeldDrawing,
} from './diagram'
import { useT } from './locale'

/** How long a drawing may take, frame start-up included, before the source stays. */
const RENDER_TIMEOUT_MS = 15_000
/** How long an edited source must stay still before it is drawn again: the preview is redrawn while typing. */
const REDRAW_DELAY_MS = 300
/** How many drawings are kept, so that a page drawn once is not drawn again on every visit to it. */
const CACHE_SIZE = 50

const cache = new Map<string, Drawing>()
const drawing = new Map<string, Promise<Drawing>>()

const remember = (key: string, result: Drawing) => {
  cache.delete(key)
  cache.set(key, result)
  while (cache.size > CACHE_SIZE) cache.delete(cache.keys().next().value!)
}

/** The frame and what is waiting on it. One per page, made on the first request. */
let frame: HTMLIFrameElement | undefined
let ready = false
let unavailable: string | undefined
let serial = 0
const waiting: DiagramRequest[] = []
const pending = new Map<string, (result: Drawing) => void>()

const settle = (id: string, result: Drawing) => {
  const resolve = pending.get(id)
  if (!resolve) return
  pending.delete(id)
  resolve(result)
}

const onMessage = (event: MessageEvent) => {
  // Only the frame this page made is listened to. Its origin is opaque — the
  // string `null` — so it is told apart by the window it is, not by origin.
  if (!frame || event.source !== frame.contentWindow) return
  const message = readFrameMessage(event.data)
  if (!message) {
    console.error('diagram frame sent a message that is not one it may send')
    return
  }
  if (message.type === 'ready') {
    ready = true
    for (const request of waiting.splice(0)) frame.contentWindow?.postMessage(request, '*')
  } else if (message.type === 'unavailable') {
    unavailable = message.error
    console.error('diagram frame could not start', { error: message.error })
    waiting.splice(0)
    for (const id of [...pending.keys()]) settle(id, { ok: false, error: message.error })
  } else if (message.type === 'failed') {
    settle(message.id, { ok: false, error: message.error })
  } else {
    settle(message.id, { ok: true, svg: message.svg, width: message.width, height: message.height })
  }
}

const ensureFrame = (): HTMLIFrameElement => {
  if (frame) return frame
  window.addEventListener('message', onMessage)
  const made = document.createElement('iframe')
  // No `allow-same-origin`: that one word is the isolation.
  made.setAttribute('sandbox', 'allow-scripts')
  made.setAttribute('referrerpolicy', 'no-referrer')
  made.setAttribute('aria-hidden', 'true')
  made.setAttribute('tabindex', '-1')
  made.title = 'diagram renderer'
  // Out of sight but laid out: Mermaid measures text, and a frame that is not
  // displayed measures everything as nothing.
  Object.assign(made.style, {
    position: 'fixed',
    left: '-10000px',
    top: '0',
    width: '1200px',
    height: '800px',
    border: '0',
    visibility: 'hidden',
    pointerEvents: 'none',
  })
  made.src = DIAGRAM_FRAME_PATH
  document.body.appendChild(made)
  frame = made
  return made
}

const requestDrawing = (source: string, theme: DiagramTheme): Promise<Drawing> => {
  if (unavailable !== undefined) return Promise.resolve({ ok: false, error: unavailable })
  const target = ensureFrame()
  serial += 1
  const request: DiagramRequest = { type: 'render', id: `d${serial}`, source, theme }
  return new Promise<Drawing>((resolve) => {
    const timer = setTimeout(() => {
      const index = waiting.indexOf(request)
      if (index !== -1) waiting.splice(index, 1)
      console.error('diagram timed out', { ready })
      settle(request.id, { ok: false, error: 'timed out' })
    }, RENDER_TIMEOUT_MS)
    pending.set(request.id, (result) => {
      clearTimeout(timer)
      resolve(result)
    })
    if (ready) target.contentWindow?.postMessage(request, '*')
    else waiting.push(request)
  })
}

/** A drawing of the source, from the cache, from one already being made, or newly asked for. */
const drawDiagram = (source: string, theme: DiagramTheme): Promise<Drawing> => {
  const key = diagramCacheKey(theme, source)
  const known = cache.get(key)
  if (known) return Promise.resolve(known)
  const under = drawing.get(key)
  if (under) return under
  const made = requestDrawing(source, theme).then((result) => {
    drawing.delete(key)
    // A timeout is not remembered: the next look may find the frame ready.
    if (result.ok || result.error !== 'timed out') remember(key, result)
    if (!result.ok) console.error('diagram could not be drawn', { error: result.error })
    return result
  })
  drawing.set(key, made)
  return made
}

const DARK = '(prefers-color-scheme: dark)'

const subscribeTheme = (onChange: () => void) => {
  const query = window.matchMedia(DARK)
  query.addEventListener('change', onChange)
  return () => query.removeEventListener('change', onChange)
}

/** The page follows the system's colour scheme (`globals.css`), so the drawing does too. */
const useDiagramTheme = (): DiagramTheme =>
  useSyncExternalStore<DiagramTheme>(
    subscribeTheme,
    () => (window.matchMedia(DARK).matches ? 'dark' : 'default'),
    () => 'default',
  )

export const MermaidDiagram = ({ source }: { source: string }) => {
  const t = useT()
  const theme = useDiagramTheme()
  const figure = useRef<HTMLElement>(null)
  const canvas = useRef<HTMLDivElement>(null)
  const [near, setNear] = useState(false)
  const [held, setHeld] = useState<HeldDrawing | undefined>(undefined)
  const key = diagramCacheKey(theme, source)
  // Only an answer about this source in this theme (`drawingFor`): an edit or
  // a change of scheme shows the source being drawn, not the last picture.
  const result = drawingFor(held, key, (wanted) => cache.get(wanted))
  const [actualSize, setActualSize] = useState(false)
  const [available, setAvailable] = useState<number | undefined>(undefined)
  /** Whether something has been drawn here: only a redraw waits for typing to pause. */
  const drawn = useRef(false)

  // Nothing is loaded until the diagram is close to being seen.
  useEffect(() => {
    const element = figure.current
    if (!element) return
    if (typeof IntersectionObserver === 'undefined') {
      setNear(true)
      return
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setNear(true)
          observer.disconnect()
        }
      },
      { rootMargin: '200px' },
    )
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    if (!near) return
    let current = true
    const timer = setTimeout(
      () => {
        void drawDiagram(source, theme).then((answer) => {
          if (!current) return
          drawn.current = true
          setHeld({ key: diagramCacheKey(theme, source), drawing: answer })
        })
      },
      drawn.current ? REDRAW_DELAY_MS : 0,
    )
    return () => {
      current = false
      clearTimeout(timer)
    }
  }, [near, source, theme])

  // How wide the drawing may be shown, so the choice of actual size is
  // offered only to a drawing that had to be made smaller.
  const shown = result?.ok === true
  useEffect(() => {
    const element = canvas.current
    if (!shown || !element || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => setAvailable(element.clientWidth))
    observer.observe(element)
    return () => observer.disconnect()
  }, [shown])

  if (result?.ok) {
    const scaled = available !== undefined && result.width > available
    return (
      <figure ref={figure} className="diagram">
        <div ref={canvas} className={actualSize ? 'diagram-canvas actual' : 'diagram-canvas'}>
          <img src={svgDataUrl(result.svg)} width={result.width} height={result.height} alt={t('diagram.alt')} decoding="async" />
        </div>
        <figcaption className="diagram-caption">
          {scaled || actualSize ? (
            <button type="button" className="link" aria-pressed={actualSize} onClick={() => setActualSize(!actualSize)}>
              {actualSize ? t('diagram.fit') : t('diagram.actualSize')}
            </button>
          ) : null}
          <details>
            <summary>{t('diagram.source')}</summary>
            <pre>{source}</pre>
          </details>
        </figcaption>
      </figure>
    )
  }

  return (
    <figure ref={figure} className="diagram">
      <pre>{source}</pre>
      <figcaption className={result ? 'diagram-status failed' : 'diagram-status'} role={result ? 'alert' : undefined}>
        {result ? `${t('diagram.failed')} ${result.error}` : t('diagram.loading')}
      </figcaption>
    </figure>
  )
}

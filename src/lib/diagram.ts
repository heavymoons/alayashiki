/**
 * The rules a Mermaid diagram is drawn by, kept apart from the drawing (#253).
 *
 * A diagram's source is a member's text, and Mermaid is a large program that
 * turns text into markup: what it emits has to be treated as the source is,
 * untrusted. So it never runs on this app's origin. It runs in a frame
 * sandboxed without `allow-same-origin` — an opaque origin, with no cookie, no
 * storage and no API of this app within reach — and what comes back is only
 * ever shown as an `<img>`, where an SVG runs no script, follows no link and
 * loads nothing. This module is what both sides agree on: the address of the
 * frame, the policy it is served under, and what a reply from it may be.
 *
 * No `'use client'` and no DOM: `next.config.ts` reads the policy, and the
 * tests read all of it, where there is no browser.
 */

/** Where the frame is served from: `public/diagram`, outside the session gate. */
export const DIAGRAM_FRAME_PATH = '/diagram/frame.html'

/**
 * The policy the frame and its scripts are served under.
 *
 * `sandbox allow-scripts` repeats the iframe's attribute, so that the frame
 * opened on its own, as a tab, is the same opaque origin it is when embedded.
 * Nothing may be fetched, framed or posted: the only way out is the message
 * the parent asked for. Mermaid writes `<style>` elements, which is why inline
 * styles are allowed and nothing else is.
 */
export const DIAGRAM_FRAME_CSP = [
  'sandbox allow-scripts',
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'unsafe-inline'",
  'img-src data:',
  'font-src data:',
  "connect-src 'none'",
  "frame-ancestors 'self'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ')

/**
 * The largest SVG taken back. A diagram past this is not one anybody reads,
 * and a frame that answers with more is not answering what it was asked.
 */
export const MAX_DIAGRAM_SVG_LENGTH = 5 * 1024 * 1024

/** An error is shown as text under the source; past this it is cut. */
export const MAX_DIAGRAM_ERROR_LENGTH = 500

export type DiagramTheme = 'default' | 'dark'

/** What the parent asks the frame. */
export type DiagramRequest = { type: 'render'; id: string; source: string; theme: DiagramTheme }

/** What the frame may answer, once read by `readFrameMessage`. */
export type FrameMessage =
  | { type: 'ready' }
  | { type: 'unavailable'; error: string }
  | { type: 'rendered'; id: string; svg: string; width: number; height: number }
  | { type: 'failed'; id: string; error: string }

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const errorText = (value: unknown): string => {
  const text = typeof value === 'string' && value.trim() !== '' ? value.trim() : 'unknown error'
  return text.length > MAX_DIAGRAM_ERROR_LENGTH ? `${text.slice(0, MAX_DIAGRAM_ERROR_LENGTH)}…` : text
}

const isSize = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= 100_000

/**
 * A message from the frame, read as one of the four it may send, or nothing.
 *
 * The frame runs a member's diagram through a library, so its messages are
 * read as an attacker's would be: whatever does not have exactly the shape
 * asked for is dropped, not repaired. The SVG is only ever put in an image, so
 * what is checked of it is that it is an SVG and not an unbounded one.
 */
export const readFrameMessage = (data: unknown): FrameMessage | undefined => {
  if (!isRecord(data)) return undefined
  switch (data.type) {
    case 'ready':
      return { type: 'ready' }
    case 'unavailable':
      return { type: 'unavailable', error: errorText(data.error) }
    case 'failed':
      return typeof data.id === 'string' ? { type: 'failed', id: data.id, error: errorText(data.error) } : undefined
    case 'rendered': {
      const { id, svg, width, height } = data
      if (typeof id !== 'string' || typeof svg !== 'string') return undefined
      if (svg.length > MAX_DIAGRAM_SVG_LENGTH || !/^\s*<svg[\s>]/.test(svg)) return undefined
      if (!isSize(width) || !isSize(height)) return undefined
      return { type: 'rendered', id, svg, width, height }
    }
    default:
      return undefined
  }
}

/**
 * The SVG as an image address.
 *
 * Percent-encoded rather than base64, so that nothing about it depends on
 * `btoa`'s Latin-1 and a label in Japanese survives. The page's `img-src`
 * already allows `data:`.
 */
export const svgDataUrl = (svg: string): string => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`

/** Two diagrams drawn alike are the same source in the same theme. */
export const diagramCacheKey = (theme: DiagramTheme, source: string): string => `${theme}\n${source}`

/** What came of asking for a drawing: the image, or why there is none. */
export type Drawing = { ok: true; svg: string; width: number; height: number } | { ok: false; error: string }

/** A drawing, with the source and theme it was drawn from (`diagramCacheKey`). */
export type HeldDrawing = { key: string; drawing: Drawing }

/**
 * The drawing to show for the source and theme on screen now, or nothing.
 *
 * A diagram keeps what it last got back while the next is being made, and
 * that answer is about the source it was asked for. Shown beside a source
 * since edited — or in a theme since changed — it is a picture, or an error,
 * of something no longer written. So it is shown only for its own key; any
 * other key is drawn from the cache if it is there, and otherwise has nothing
 * yet, and the current source is shown while it is made.
 */
export const drawingFor = (
  held: HeldDrawing | undefined,
  key: string,
  cached: (key: string) => Drawing | undefined,
): Drawing | undefined => (held?.key === key ? held.drawing : cached(key))

/**
 * Whether a fence's info string asks for a diagram: its first word is
 * `mermaid`, in any case, and nothing else — `mermaidx` is a language nobody
 * draws, and drawing it would change a block that was written as code.
 */
export const isMermaidInfo = (info: string): boolean => info.trim().split(/\s+/, 1)[0]!.toLowerCase() === 'mermaid'

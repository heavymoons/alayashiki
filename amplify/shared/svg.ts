/**
 * SVG page bodies (#339): reading one, making it safe to draw, and what the
 * index and the listings take from it.
 *
 * Pure, and with no DOM, so the server that indexes a body, the screen that
 * draws it and the tests all read it by the same rules. The browser's own
 * `DOMParser` is not used: it is not there on the server or in the tests, and
 * a sanitiser whose rules depend on which parser read the text is two
 * sanitisers.
 *
 * **What is stored is the source, as written.** Nothing here rewrites a body
 * on its way in — a drawing that does not parse is kept, and the screen says
 * why it cannot draw it. The sanitised tree is only ever built to draw it,
 * and is drawn as an image (`<img src="blob:…">`), so even what the allowlist
 * let through cannot run, fetch or reach the page around it.
 *
 * **Pictures are named, never embedded.** An `<image>` points at a file of the
 * workspace as `href="alayashiki-file:<fileId>"`. The screen fetches the bytes
 * when it draws the page and puts them in as a `data:` URI then; the stored
 * body never holds a URL that expires or the bytes themselves.
 */
import { FILE_LINK_SCHEME, isFileId } from './files'

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

export type SvgText = { kind: 'text'; value: string }
export type SvgElement = { kind: 'element'; name: string; attributes: [string, string][]; children: SvgNode[] }
export type SvgNode = SvgElement | SvgText

export type SvgParse = { ok: true; root: SvgElement } | { ok: false; error: string }

/** How deep elements may nest. Far past any drawing a person or an agent writes, short of a runaway. */
const MAX_DEPTH = 256

const NAME = /[A-Za-z_:][-A-Za-z0-9_:.]*/y
const SPACE = /\s*/y
const EQUALS = /\s*=\s*/y

/**
 * What a sticky pattern matches exactly at `at`, or undefined. Sticky rather
 * than a slice of the rest of the source: a slice per attribute is a copy of
 * up to the whole body each time, and a large drawing has many attributes.
 */
const matchAt = (pattern: RegExp, source: string, at: number): string | undefined => {
  pattern.lastIndex = at
  return pattern.exec(source)?.[0]
}
const NAMED_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }

/** Where in the source something is, as a person counts: line and column from 1. */
const positionOf = (source: string, at: number): string => {
  const before = source.slice(0, at)
  const line = before.split('\n').length
  const column = at - before.lastIndexOf('\n')
  return `line ${line}, column ${column}`
}

class SvgSyntax extends Error {}

/** Told where markup may go as the source is read, for a screen that puts some in (`svgInsertRange`). */
type Places = {
  /** From `from` to `to`, both included, is between tags, directly inside `parent`. */
  between: (from: number, to: number, parent: SvgElement) => void
  /** Where the top element's end tag starts; not called for one that closes itself. */
  rootEnd: (at: number) => void
}

/**
 * Text with its entity references read: the five XML predefines and numeric
 * ones. Any other name is refused — there is no DTD to have declared it, and a
 * DOCTYPE that declares one is refused before this (`parseSvg`).
 */
const decode = (source: string, text: string, at: number): string =>
  text.replace(/&([^;&\s]*);?/g, (whole, name: string, offset: number) => {
    if (!whole.endsWith(';')) throw new SvgSyntax(`a bare & at ${positionOf(source, at + offset)}; write &amp;`)
    if (Object.hasOwn(NAMED_ENTITIES, name)) return NAMED_ENTITIES[name]!
    const numeric = /^#(?:x([0-9a-fA-F]+)|([0-9]+))$/.exec(name)
    if (numeric) {
      const code = numeric[1] !== undefined ? parseInt(numeric[1], 16) : parseInt(numeric[2]!, 10)
      const allowed =
        code === 0x9 || code === 0xa || code === 0xd || (code >= 0x20 && code <= 0xd7ff) ||
        (code >= 0xe000 && code <= 0xfffd) || (code >= 0x10000 && code <= 0x10ffff)
      if (!allowed) throw new SvgSyntax(`&${name}; at ${positionOf(source, at + offset)} is not a character XML allows`)
      return String.fromCodePoint(code)
    }
    throw new SvgSyntax(`&${name}; at ${positionOf(source, at + offset)} is not an entity XML knows`)
  })

/**
 * The element tree of an SVG source, or where it stops being well-formed XML.
 *
 * XML as far as a drawing uses it: elements, attributes, text, CDATA and the
 * five predefined entities. Comments, processing instructions and the XML
 * declaration are read past. A DOCTYPE is read past too unless it declares
 * something (`[`): a declared entity is how a short file becomes a huge one,
 * and nothing a drawing needs is declared there.
 */
export const parseSvg = (source: string, places?: Places): SvgParse => {
  try {
    return { ok: true, root: parse(source, places) }
  } catch (error) {
    if (error instanceof SvgSyntax) return { ok: false, error: error.message }
    throw error
  }
}

const parse = (source: string, places?: Places): SvgElement => {
  let at = source.charCodeAt(0) === 0xfeff ? 1 : 0
  let root: SvgElement | undefined
  const stack: SvgElement[] = []

  const skipPast = (end: string, what: string): void => {
    const found = source.indexOf(end, at)
    if (found === -1) throw new SvgSyntax(`${what} at ${positionOf(source, at)} is not closed`)
    at = found + end.length
  }

  while (at < source.length) {
    const open = source.indexOf('<', at)
    const textEnd = open === -1 ? source.length : open
    if (stack.length > 0) places?.between(at, textEnd, stack[stack.length - 1]!)
    if (textEnd > at) {
      const raw = source.slice(at, textEnd)
      if (stack.length === 0) {
        if (raw.trim() !== '') throw new SvgSyntax(`text outside the <svg> element at ${positionOf(source, at)}`)
      } else {
        stack[stack.length - 1]!.children.push({ kind: 'text', value: decode(source, raw, at) })
      }
      at = textEnd
      continue
    }
    if (source.startsWith('<!--', at)) {
      skipPast('-->', 'a comment')
      continue
    }
    if (source.startsWith('<![CDATA[', at)) {
      if (stack.length === 0) throw new SvgSyntax(`CDATA outside the <svg> element at ${positionOf(source, at)}`)
      const end = source.indexOf(']]>', at)
      if (end === -1) throw new SvgSyntax(`CDATA at ${positionOf(source, at)} is not closed`)
      stack[stack.length - 1]!.children.push({ kind: 'text', value: source.slice(at + 9, end) })
      at = end + 3
      continue
    }
    if (source.startsWith('<?', at)) {
      skipPast('?>', 'a processing instruction')
      continue
    }
    if (source.startsWith('<!DOCTYPE', at) || source.startsWith('<!doctype', at)) {
      const end = source.indexOf('>', at)
      if (end === -1) throw new SvgSyntax(`the DOCTYPE at ${positionOf(source, at)} is not closed`)
      if (source.slice(at, end).includes('[')) {
        throw new SvgSyntax('a DOCTYPE that declares entities or elements is not read; take it out')
      }
      at = end + 1
      continue
    }
    if (source.startsWith('</', at)) {
      const name = matchAt(NAME, source, at + 2)
      const end = source.indexOf('>', at)
      if (!name || end === -1 || source.slice(at + 2 + name.length, end).trim() !== '') {
        throw new SvgSyntax(`a broken end tag at ${positionOf(source, at)}`)
      }
      const element = stack.pop()
      if (!element) throw new SvgSyntax(`</${name}> at ${positionOf(source, at)} closes nothing`)
      if (element.name !== name) {
        throw new SvgSyntax(`</${name}> at ${positionOf(source, at)} closes <${element.name}>`)
      }
      if (stack.length === 0) places?.rootEnd(at)
      at = end + 1
      continue
    }

    // A start tag.
    const tagAt = at
    const name = matchAt(NAME, source, at + 1)
    if (!name) throw new SvgSyntax(`a < that starts no tag at ${positionOf(source, at)}; write &lt;`)
    if (stack.length === 0 && root) throw new SvgSyntax(`a second top-level element <${name}> at ${positionOf(source, at)}`)
    at += 1 + name.length
    const element: SvgElement = { kind: 'element', name, attributes: [], children: [] }
    const seen = new Set<string>()
    let selfClosing = false
    for (;;) {
      const space = matchAt(SPACE, source, at)!.length
      at += space
      if (at >= source.length) throw new SvgSyntax(`<${name}> at ${positionOf(source, tagAt)} is not closed`)
      if (source.startsWith('/>', at)) {
        selfClosing = true
        at += 2
        break
      }
      if (source[at] === '>') {
        at += 1
        break
      }
      if (space === 0) throw new SvgSyntax(`attributes need a space between them at ${positionOf(source, at)}`)
      const attribute = matchAt(NAME, source, at)
      if (!attribute) throw new SvgSyntax(`a broken attribute at ${positionOf(source, at)}`)
      at += attribute.length
      const equals = matchAt(EQUALS, source, at)
      if (equals === undefined) throw new SvgSyntax(`the attribute ${attribute} at ${positionOf(source, at)} has no value`)
      at += equals.length
      const quote = source[at]
      if (quote !== '"' && quote !== "'") {
        throw new SvgSyntax(`the value of ${attribute} at ${positionOf(source, at)} is not in quotes`)
      }
      const close = source.indexOf(quote, at + 1)
      if (close === -1) throw new SvgSyntax(`the value of ${attribute} at ${positionOf(source, at)} is not closed`)
      const raw = source.slice(at + 1, close)
      if (raw.includes('<')) throw new SvgSyntax(`a < inside the value of ${attribute} at ${positionOf(source, at)}`)
      if (seen.has(attribute)) throw new SvgSyntax(`${attribute} is given twice at ${positionOf(source, at)}`)
      seen.add(attribute)
      // Whitespace in a value is read as a space, as XML normalises it.
      element.attributes.push([attribute, decode(source, raw, at + 1).replace(/[\t\n\r]/g, ' ')])
      at = close + 1
    }
    if (stack.length === 0) root = element
    else stack[stack.length - 1]!.children.push(element)
    if (!selfClosing) {
      if (stack.length >= MAX_DEPTH) throw new SvgSyntax(`elements nest more than ${MAX_DEPTH} deep`)
      stack.push(element)
    }
  }
  if (stack.length > 0) throw new SvgSyntax(`<${stack[stack.length - 1]!.name}> is not closed`)
  if (!root) throw new SvgSyntax('there is no element: an SVG page is one <svg> element')
  return root
}

// ---------------------------------------------------------------------------
// What is kept, to draw it
// ---------------------------------------------------------------------------

/**
 * The elements a drawing may use. Shapes, text, grouping and reuse, paint
 * servers, clipping, masking, markers and the filter primitives — and nothing
 * that runs, fetches or embeds another document: no `script`, no
 * `foreignObject`, no `feImage`, no animation (`set` can rewrite an `href`),
 * no `iframe`, `video` or `audio`.
 */
const ELEMENTS: ReadonlySet<string> = new Set([
  'svg', 'g', 'defs', 'symbol', 'use', 'title', 'desc', 'style', 'switch',
  'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon', 'path',
  'text', 'tspan', 'textPath', 'image',
  'linearGradient', 'radialGradient', 'stop', 'pattern', 'clipPath', 'mask', 'marker',
  'filter', 'feBlend', 'feColorMatrix', 'feComponentTransfer', 'feComposite', 'feConvolveMatrix',
  'feDiffuseLighting', 'feDisplacementMap', 'feDistantLight', 'feDropShadow', 'feFlood', 'feFuncA',
  'feFuncB', 'feFuncG', 'feFuncR', 'feGaussianBlur', 'feMerge', 'feMergeNode', 'feMorphology',
  'feOffset', 'fePointLight', 'feSpecularLighting', 'feSpotLight', 'feTile', 'feTurbulence',
])

/** Elements taken out while what is inside them is kept: a link cannot be followed in an image anyway. */
const UNWRAPPED: ReadonlySet<string> = new Set(['a'])

/** Geometry, presentation, text and filter attributes. Not `href`, which has rules of its own, and nothing `on…`. */
const ATTRIBUTES: ReadonlySet<string> = new Set([
  'id', 'class', 'style', 'lang', 'xml:lang', 'xml:space', 'role', 'aria-label', 'aria-labelledby',
  'aria-describedby', 'aria-hidden', 'version', 'viewBox', 'preserveAspectRatio', 'transform',
  'x', 'y', 'x1', 'y1', 'x2', 'y2', 'cx', 'cy', 'r', 'rx', 'ry', 'fx', 'fy', 'fr', 'width', 'height',
  'd', 'points', 'pathLength', 'fill', 'fill-opacity', 'fill-rule', 'stroke', 'stroke-width', 'stroke-opacity',
  'stroke-linecap', 'stroke-linejoin', 'stroke-miterlimit', 'stroke-dasharray', 'stroke-dashoffset',
  'opacity', 'color', 'display', 'visibility', 'overflow', 'clip', 'clip-path', 'clip-rule', 'clipPathUnits',
  'mask', 'maskUnits', 'maskContentUnits', 'filter', 'filterUnits', 'primitiveUnits',
  'marker-start', 'marker-mid', 'marker-end', 'markerWidth', 'markerHeight', 'markerUnits', 'refX', 'refY', 'orient',
  'font-family', 'font-size', 'font-size-adjust', 'font-weight', 'font-style', 'font-variant', 'font-stretch',
  'text-anchor', 'dominant-baseline', 'alignment-baseline', 'baseline-shift', 'letter-spacing', 'word-spacing',
  'text-decoration', 'writing-mode', 'direction', 'unicode-bidi', 'dx', 'dy', 'rotate', 'textLength',
  'lengthAdjust', 'startOffset', 'method', 'spacing', 'side', 'offset', 'stop-color', 'stop-opacity',
  'gradientUnits', 'gradientTransform', 'spreadMethod', 'patternUnits', 'patternContentUnits', 'patternTransform',
  'in', 'in2', 'result', 'stdDeviation', 'mode', 'operator', 'k1', 'k2', 'k3', 'k4', 'values', 'type',
  'tableValues', 'slope', 'intercept', 'amplitude', 'exponent', 'flood-color', 'flood-opacity', 'lighting-color',
  'scale', 'xChannelSelector', 'yChannelSelector', 'baseFrequency', 'numOctaves', 'seed', 'stitchTiles',
  'radius', 'order', 'kernelMatrix', 'divisor', 'bias', 'targetX', 'targetY', 'edgeMode', 'kernelUnitLength',
  'preserveAlpha', 'surfaceScale', 'specularConstant', 'specularExponent', 'diffuseConstant', 'azimuth',
  'elevation', 'pointsAtX', 'pointsAtY', 'pointsAtZ', 'limitingConeAngle', 'z', 'paint-order', 'vector-effect',
  'shape-rendering', 'text-rendering', 'image-rendering', 'color-interpolation', 'color-interpolation-filters',
  'isolation', 'mix-blend-mode', 'systemLanguage', 'requiredExtensions',
])

/** A reference within the drawing: `#id`. */
const FRAGMENT = /^#[A-Za-z_][-A-Za-z0-9_.:]*$/

/** A file an editor holds and has not uploaded yet (`src/lib/file-links.ts`), drawn from the editor's copy. */
const LOCAL_FILE = /^local-[0-9a-z-]{1,64}$/i

/** The file an `<image href>` names — a workspace file's id, or an editor's local one — or nothing. */
export const imageFileOf = (href: string): string | undefined => {
  if (!href.startsWith(FILE_LINK_SCHEME)) return undefined
  const id = href.slice(FILE_LINK_SCHEME.length)
  return isFileId(id) || LOCAL_FILE.test(id) ? id : undefined
}

/**
 * Whether every `url(…)` in a value points within the drawing. Anything else
 * would be a fetch — a font, a picture, a cursor — and a drawing fetches
 * nothing but the files it names by id.
 */
const urlsStayInside = (value: string): boolean => {
  for (const match of value.matchAll(/url\s*\(\s*(['"]?)([^'")]*)\1\s*\)/gi)) {
    if (!FRAGMENT.test(match[2]!.trim())) return false
  }
  // A `url(` the pattern could not read is one it could not check.
  return (value.match(/url\s*\(/gi)?.length ?? 0) === [...value.matchAll(/url\s*\(\s*(['"]?)([^'")]*)\1\s*\)/gi)].length
}

/**
 * CSS as a drawing may carry it, in `style="…"` or a `<style>` element, or
 * undefined when it cannot be kept. Refused whole rather than picked apart: a
 * backslash escape can spell any word (`u\72l(`), so a sheet with one is not
 * read at all, nor one that imports another or names a URL outside the
 * drawing.
 */
export const cleanCss = (css: string): string | undefined => {
  if (css.includes('\\')) return undefined
  if (/@import|@font-face|@namespace|expression\s*\(|javascript:|behavior\s*:|-moz-binding/i.test(css)) return undefined
  if (/image-set\s*\(|(?:^|[^-\w])image\s*\(|cross-fade\s*\(|element\s*\(/i.test(css)) return undefined
  if (!urlsStayInside(css)) return undefined
  return css
}

export type SanitizedSvg =
  | {
      ok: true
      root: SvgElement
      /** The files its `<image>` elements name, in the order they first appear, and how many name each. */
      imageCounts: ReadonlyMap<string, number>
      /** What was taken out, said once each: `<script>`, `onclick`, `href="https://…"`. */
      removed: string[]
    }
  | { ok: false; error: string }

/**
 * The drawing as it will be drawn: parsed, and cut down to the elements and
 * attributes on the allowlists.
 *
 * What is not on them is taken out, and named in `removed` so the editor can
 * say what will not show. An `href` is kept when it points within the drawing
 * (`#id`) or, on an `<image>`, at a file of the workspace
 * (`alayashiki-file:<fileId>`). `xlink:href` is read as `href` where there is
 * no `href`, and passed over where there is, as browsers do: written back as
 * two, they would be one attribute given twice. Source that does not parse, or whose top element is not `<svg>`, answers why instead.
 */
export const sanitizeSvg = (source: string): SanitizedSvg => {
  const parsed = parseSvg(source)
  if (!parsed.ok) return parsed
  if (parsed.root.name !== 'svg') {
    return { ok: false, error: `the top element is <${parsed.root.name}>; an SVG page is one <svg> element` }
  }
  const removed = new Set<string>()
  const imageCounts = new Map<string, number>()

  const attributesOf = (element: SvgElement): [string, string][] => {
    const kept: [string, string][] = []
    const hasHref = element.attributes.some(([name]) => name === 'href')
    for (const [name, value] of element.attributes) {
      if (name === 'xmlns' || name.startsWith('xmlns:')) continue
      if (name === 'xlink:href' && hasHref) continue
      if (name === 'href' || name === 'xlink:href') {
        const file = element.name === 'image' ? imageFileOf(value) : undefined
        if (file !== undefined) {
          imageCounts.set(file, (imageCounts.get(file) ?? 0) + 1)
          kept.push(['href', value])
        } else if (FRAGMENT.test(value) && element.name !== 'image') {
          kept.push(['href', value])
        } else {
          removed.add(`${name}="${value.length > 40 ? `${value.slice(0, 40)}…` : value}"`)
        }
        continue
      }
      if (!ATTRIBUTES.has(name)) {
        removed.add(name)
        continue
      }
      if (name === 'style') {
        const css = cleanCss(value)
        if (css === undefined) removed.add('style')
        else kept.push([name, css])
        continue
      }
      if (/url\s*\(/i.test(value) && !urlsStayInside(value)) {
        removed.add(`${name}="${value.length > 40 ? `${value.slice(0, 40)}…` : value}"`)
        continue
      }
      kept.push([name, value])
    }
    return kept
  }

  const childrenOf = (element: SvgElement): SvgNode[] => {
    const kept: SvgNode[] = []
    for (const child of element.children) {
      if (child.kind === 'text') {
        kept.push(child)
        continue
      }
      if (UNWRAPPED.has(child.name)) {
        removed.add(`<${child.name}>`)
        kept.push(...childrenOf(child))
        continue
      }
      if (!ELEMENTS.has(child.name) || child.name === 'svg') {
        // A nested <svg> is a viewport of its own and could be drawn, but one
        // level of document is what the rules here were written for.
        removed.add(`<${child.name}>`)
        continue
      }
      if (child.name === 'style') {
        const css = cleanCss(textOf(child))
        if (css === undefined) removed.add('<style>')
        else kept.push({ kind: 'element', name: 'style', attributes: [], children: [{ kind: 'text', value: css }] })
        continue
      }
      kept.push({ kind: 'element', name: child.name, attributes: attributesOf(child), children: childrenOf(child) })
    }
    return kept
  }

  const root: SvgElement = {
    kind: 'element',
    name: 'svg',
    attributes: attributesOf(parsed.root),
    children: childrenOf(parsed.root),
  }
  return { ok: true, root, imageCounts, removed: [...removed] }
}

// ---------------------------------------------------------------------------
// Writing it back
// ---------------------------------------------------------------------------

export const SVG_NAMESPACE = 'http://www.w3.org/2000/svg'

const escapeText = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

const escapeAttribute = (text: string): string =>
  escapeText(text).replace(/"/g, '&quot;').replace(/\t/g, '&#9;').replace(/\n/g, '&#10;').replace(/\r/g, '&#13;')

/**
 * The sanitised tree as SVG source, ready to be drawn as an image.
 *
 * `images` maps each file an `<image>` names to the `data:` URI its bytes were
 * read into; an `<image>` whose file is not in it is written with no `href`,
 * so it draws nothing and fetches nothing. The top element always declares the
 * SVG namespace, without which a browser will not draw it as SVG at all.
 */
export const serializeSvg = (root: SvgElement, images: ReadonlyMap<string, string> = new Map()): string => {
  const parts: string[] = []
  const write = (node: SvgNode, top: boolean): void => {
    if (node.kind === 'text') {
      parts.push(escapeText(node.value))
      return
    }
    parts.push(`<${node.name}`)
    if (top) parts.push(` xmlns="${SVG_NAMESPACE}"`)
    for (const [name, value] of node.attributes) {
      if (name === 'href' && node.name === 'image') {
        const file = imageFileOf(value)
        const data = file === undefined ? undefined : images.get(file)
        if (data !== undefined) parts.push(` href="${escapeAttribute(data)}"`)
        continue
      }
      parts.push(` ${name}="${escapeAttribute(value)}"`)
    }
    if (node.children.length === 0) {
      parts.push('/>')
      return
    }
    parts.push('>')
    for (const child of node.children) write(child, false)
    parts.push(`</${node.name}>`)
  }
  write(root, true)
  return parts.join('')
}

// ---------------------------------------------------------------------------
// Where a picture can be put in
// ---------------------------------------------------------------------------

/** The elements an `<image>` is drawn in. Inside a `<title>`, a `<text>` or a `<style>` it would be lost. */
const HOLDS_IMAGE: ReadonlySet<string> = new Set(['svg', 'g', 'a', 'defs', 'symbol', 'switch', 'mask', 'pattern', 'marker'])

export type SvgInsertRange =
  /** What to replace with the new elements; empty where they only go in. */
  | { ok: true; start: number; end: number }
  /** `broken`: the source does not parse, so no place in it is known. `place`: elements cannot go there. */
  | { ok: false; reason: 'broken' | 'place' }

/**
 * Where an `<image>` asked for at a selection goes, so that the source still
 * parses with it there.
 *
 * Between elements, it replaces the selection. Outside the top element — where
 * the caret is before anybody has clicked in the source — it goes in just
 * before the end tag, and what was selected is kept. Inside a tag, an
 * attribute, a comment or an element that holds no picture, or over a
 * selection that would leave half an element, it is refused.
 */
export const svgInsertRange = (source: string, start: number, end: number): SvgInsertRange => {
  let startIn: SvgElement | undefined
  let endIn: SvgElement | undefined
  let first: number | undefined
  let last: number | undefined
  const parsed = parseSvg(source, {
    between: (from, to, parent) => {
      first ??= from
      if (from <= start && start <= to) startIn = parent
      if (from <= end && end <= to) endIn = parent
    },
    rootEnd: (at) => {
      last = at
    },
  })
  if (!parsed.ok || parsed.root.name !== 'svg') return { ok: false, reason: 'broken' }
  // `<svg/>` has no inside to put anything in.
  if (first === undefined || last === undefined) return { ok: false, reason: 'place' }
  const rootStart = source.lastIndexOf('<svg', first)
  const rootClose = source.indexOf('>', last) + 1
  if (start <= rootStart || end >= rootClose) return { ok: true, start: last, end: last }
  if (!startIn || startIn !== endIn || !HOLDS_IMAGE.has(startIn.name)) return { ok: false, reason: 'place' }
  return { ok: true, start, end }
}

// ---------------------------------------------------------------------------
// What the index and the listings read
// ---------------------------------------------------------------------------

/** The text inside an element, its descendants' included, as one string. */
const textOf = (element: SvgElement): string =>
  element.children.map((child) => (child.kind === 'text' ? child.value : textOf(child))).join('')

/** The `<title>` and `<desc>` elements, wherever they are, in document order. */
const describing = (root: SvgElement): SvgElement[] => {
  const found: SvgElement[] = []
  const visit = (element: SvgElement) => {
    for (const child of element.children) {
      if (child.kind !== 'element') continue
      if (child.name === 'title' || child.name === 'desc') found.push(child)
      else visit(child)
    }
  }
  if (root.name === 'title' || root.name === 'desc') found.push(root)
  visit(root)
  return found
}

/**
 * Text with every `open…close` run replaced by what `keep` makes of its
 * inside. Found with `indexOf` and given up at the first run that is not
 * closed: a pattern would look for the missing end again from every `open`,
 * and a body of nothing but `<!--` would hold the writer for seconds.
 */
const replaceRuns = (text: string, open: string, close: string, keep: (inside: string) => string): string => {
  let kept = ''
  let at = 0
  for (;;) {
    const start = text.indexOf(open, at)
    const end = start === -1 ? -1 : text.indexOf(close, start + open.length)
    if (end === -1) return kept + text.slice(at)
    kept += text.slice(at, start) + keep(text.slice(start + open.length, end))
    at = end + close.length
  }
}

/**
 * The same, read without a parser, for a body that does not parse: every
 * `<title>…</title>` and `<desc>…</desc>` outside a comment, with the five
 * entities read and any tag inside dropped. Good enough to keep a drawing
 * that is broken for a moment findable by what it declared.
 */
const describingLoosely = (source: string): { name: string; text: string }[] => {
  const text = replaceRuns(source, '<!--', '-->', () => '')
  const found: { name: string; text: string }[] = []
  /** Names with no end tag left: looked for once, not again from every start tag. */
  const unclosed = new Set<string>()
  const startTag = /<(title|desc)(?=[\s/>])/g
  for (let match = startTag.exec(text); match; match = startTag.exec(text)) {
    const name = match[1]!
    if (unclosed.has(name)) continue
    const open = text.indexOf('>', startTag.lastIndex)
    if (open === -1) break
    if (text[open - 1] === '/') continue
    const close = text.indexOf(`</${name}`, open)
    if (close === -1) {
      unclosed.add(name)
      continue
    }
    const inside = replaceRuns(text.slice(open + 1, close), '<![CDATA[', ']]>', (cdata) => cdata)
    found.push({
      name,
      text: replaceRuns(inside, '<', '>', () => '').replace(
        /&(amp|lt|gt|quot|apos);/g,
        (_whole, entity: string) => NAMED_ENTITIES[entity]!,
      ),
    })
    startTag.lastIndex = close
  }
  return found
}

/**
 * The text an SVG body declares its keywords in: that of its `<title>` and
 * `<desc>` elements, one paragraph each.
 *
 * Only those (#339). Text drawn with `<text>` is what the picture says, and a
 * caption that happens to hold `[[` would otherwise index the page under it;
 * a title and a description are what the drawing says about itself. The
 * answer is read by `extractKeywords`, as a Markdown body is.
 */
export const svgKeywordText = (source: string): string => {
  const parsed = parseSvg(source)
  const texts = parsed.ok
    ? describing(parsed.root).map(textOf)
    : describingLoosely(source).map((one) => one.text)
  return texts.map((text) => text.trim()).filter((text) => text !== '').join('\n\n')
}

/**
 * What a listing shows of an SVG body: its first `<title>`, then its first
 * `<desc>`, as plain text — never the markup, which reads as noise in a list.
 */
export const svgSummaryText = (source: string): string => {
  const parsed = parseSvg(source)
  const found = parsed.ok
    ? describing(parsed.root).map((element) => ({ name: element.name, text: textOf(element) }))
    : describingLoosely(source)
  const title = found.find((one) => one.name === 'title')?.text.trim() ?? ''
  const desc = found.find((one) => one.name === 'desc')?.text.trim() ?? ''
  return [title, desc].filter((text) => text !== '').join(' — ')
}

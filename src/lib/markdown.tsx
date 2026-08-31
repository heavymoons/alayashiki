'use client'

import type { ReactNode } from 'react'

/**
 * A deliberately small Markdown renderer.
 *
 * It emits React elements, so nothing is ever parsed as HTML — no
 * `dangerouslySetInnerHTML`, no sanitiser to keep correct. There is no access
 * control inside a workspace, so embedded HTML in a note would be stored XSS
 * against every member, running on this app's own origin. A note is text.
 */
const inline = (text: string, key: string): ReactNode[] => {
  const nodes: ReactNode[] = []
  const pattern = /(`[^`]+`)|(\*\*[^*]+\*\*)|(\[[^\]]+\]\((https?:\/\/[^)\s]+)\))/g
  let last = 0
  let match: RegExpExecArray | null
  let index = 0

  while ((match = pattern.exec(text)) !== null) {
    if (match.index > last) nodes.push(text.slice(last, match.index))
    const [whole] = match
    if (whole.startsWith('`')) {
      nodes.push(<code key={`${key}-${index}`}>{whole.slice(1, -1)}</code>)
    } else if (whole.startsWith('**')) {
      nodes.push(<strong key={`${key}-${index}`}>{whole.slice(2, -2)}</strong>)
    } else {
      const label = whole.slice(1, whole.indexOf(']'))
      const href = match[4] ?? '#'
      nodes.push(
        // Only http(s) reaches here: the pattern above will not match anything
        // else, so `javascript:` never becomes a link.
        <a key={`${key}-${index}`} href={href} rel="noreferrer noopener" target="_blank">
          {label}
        </a>,
      )
    }
    last = match.index + whole.length
    index += 1
  }
  if (last < text.length) nodes.push(text.slice(last))
  return nodes
}

export const Markdown = ({ text }: { text: string }) => {
  const blocks = text.split(/\n{2,}/)
  return (
    <div className="prose">
      {blocks.map((block, i) => {
        const heading = /^(#{1,4})\s+(.*)$/.exec(block)
        if (heading) {
          const level = heading[1]?.length ?? 1
          const Tag = (['h2', 'h3', 'h4', 'h5'][level - 1] ?? 'h5') as 'h2'
          return <Tag key={i}>{inline(heading[2] ?? '', `h${i}`)}</Tag>
        }
        if (block.startsWith('```')) {
          return <pre key={i}>{block.replace(/^```[^\n]*\n?/, '').replace(/```$/, '')}</pre>
        }
        if (/^[-*]\s+/m.test(block)) {
          return (
            <ul key={i}>
              {block.split('\n').map((line, j) => (
                <li key={j}>{inline(line.replace(/^[-*]\s+/, ''), `l${i}-${j}`)}</li>
              ))}
            </ul>
          )
        }
        return <p key={i}>{inline(block, `p${i}`)}</p>
      })}
    </div>
  )
}

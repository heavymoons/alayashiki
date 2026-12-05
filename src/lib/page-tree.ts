import { normalizeName } from '../../amplify/shared/keys'

/** A navigation tree derived from page titles, not a stored page hierarchy. */
export type TreePage = { title: string; pageId: string; type: string; status: string; deleted?: boolean | null }
export type TreeNode = { name: string; title: string; pageId?: string; children: TreeNode[] }

/**
 * A title's path segments, or null when it is one literal name. NFKC treats
 * the fullwidth slash as the same character as `/`, so it splits too; a blank
 * segment means the slashes are part of the name, not hierarchy boundaries.
 */
const titleSegments = (title: string): string[] | null => {
  const parts = title.split(/[\/／]/)
  return parts.some((part) => part.trim() === '') ? null : parts
}

/** The titles of a page's parents in the tree, nearest last, and its own last segment. */
export const titleTrail = (title: string): { ancestors: { name: string; title: string }[]; name: string } => {
  const parts = titleSegments(title)
  if (!parts) return { ancestors: [], name: title }
  const ancestors = parts.slice(0, -1).map((name, index) => ({ name, title: parts.slice(0, index + 1).join('/') }))
  return { ancestors, name: parts.at(-1)! }
}

export const pageTree = (pages: readonly TreePage[]): TreeNode[] => {
  const root: TreeNode = { name: '', title: '', children: [] }
  const active = pages.filter((p) => p.type === 'document' && p.status === 'active' && !p.deleted)
  const pagesByName = new Map(active.map((p) => [normalizeName(p.title), p]))
  const nodes = new Map<string, TreeNode>()
  for (const page of active) {
    const parts = titleSegments(page.title)
    if (!parts) {
      root.children.push({ name: page.title, title: page.title, pageId: page.pageId, children: [] })
      continue
    }
    let parent = root
    let title = ''
    for (const name of parts) {
      title = title ? `${title}/${name}` : name
      const key = normalizeName(title)
      let node = nodes.get(key)
      if (!node) {
        const match = pagesByName.get(key)
        node = {
          name: match ? match.title.split(/[\/／]/).at(-1)! : name,
          title: match?.title ?? title,
          pageId: match?.pageId,
          children: [],
        }
        nodes.set(key, node)
        parent.children.push(node)
      }
      parent = node
    }
  }
  const sort = (nodes: TreeNode[]) => {
    nodes.sort((a, b) => a.name.localeCompare(b.name))
    nodes.forEach((node) => sort(node.children))
  }
  sort(root.children)
  return root.children
}

import { normalizeName } from '../../amplify/shared/keys'

/** A navigation tree derived from page titles, not a stored page hierarchy. */
export type TreePage = { title: string; pageId: string; type: string; status: string; deleted?: boolean | null }
export type TreeNode = { name: string; title: string; pageId?: string; children: TreeNode[] }

export const pageTree = (pages: readonly TreePage[]): TreeNode[] => {
  const root: TreeNode = { name: '', title: '', children: [] }
  const active = pages.filter((p) => p.type === 'document' && p.status === 'active' && !p.deleted)
  const pagesByName = new Map(active.map((p) => [normalizeName(p.title), p]))
  const nodes = new Map<string, TreeNode>()
  for (const page of active) {
    // NFKC treats the fullwidth slash as the same character as `/`, so it
    // must also split segments when deriving the tree.
    const parts = page.title.split(/[\/／]/)
    // Empty path segments are literal titles, not hierarchy boundaries.
    if (parts.some((part) => part.trim() === '')) {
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

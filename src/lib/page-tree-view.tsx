'use client'

import { useState } from 'react'

import { client } from './client'
import { GuardedLink as Link } from './leave-guard'
import { useT } from './locale'
import { pageHref } from './pages'
import { pageTree, type TreeNode, type TreePage } from './page-tree'
import { unwrap, useListing } from './use-listing'

const fetchPage = async (cursor: string | null) => {
  const data = unwrap('listDerivedPages', await client.queries.listDerivedPages({
    list: 'active', limit: 100, ...(cursor ? { cursor } : {}),
  }))
  return { items: data.pages as TreePage[], cursor: data.cursor }
}

const Branch = ({ node }: { node: TreeNode }) => (
  <li>
    {node.children.length ? (
      <details>
        <summary>{node.pageId ? <Link href={pageHref({ by: 'title', title: node.title })}>{node.name}</Link> : node.name}</summary>
        <ul>{node.children.map((child) => <Branch key={child.title} node={child} />)}</ul>
      </details>
    ) : node.pageId ? <Link href={pageHref({ by: 'title', title: node.title })}>{node.name}</Link> : node.name}
  </li>
)

/** Loaded only when opened. Paging is explicit, so the tree never claims a partial result is complete. */
export const PageTree = () => {
  const t = useT()
  const [started, setStarted] = useState(false)
  const listing = useListing<TreePage>('page tree')
  const tree = pageTree(listing.items)
  return (
    <details className="side-tree" onToggle={(event) => {
      if (event.currentTarget.open && !started) {
        setStarted(true)
        void listing.reload(fetchPage)
      }
    }}>
      <summary>{t('nav.tree')}</summary>
      <p className="hint">{t('nav.treeHint')}</p>
      {listing.reloading ? <p className="hint">…</p> : null}
      {listing.error ? <p role="alert">{listing.error} <button type="button" onClick={listing.retry}>↻</button></p> : null}
      {tree.length ? <ul>{tree.map((node) => <Branch key={node.title} node={node} />)}</ul> :
        started && !listing.reloading && !listing.error ? <p className="hint">{t('nav.treeEmpty')}</p> : null}
      {listing.canMore ? <><p className="hint">{t('nav.treePartial')}</p><button type="button" onClick={() => void listing.loadMore()}>{t('pages.more')}</button></> : null}
    </details>
  )
}

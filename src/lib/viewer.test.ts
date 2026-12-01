import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'

const { path } = vi.hoisted(() => ({ path: { value: '/' } }))
vi.mock('next/navigation', () => ({ usePathname: () => path.value }))

import { LocaleProvider } from './locale'
import { ViewerProvider } from './viewer'

const render = (pathname: string, unavailable: boolean) => {
  path.value = pathname
  const child = createElement(ViewerProvider, { viewer: null, unavailable, children: 'page content' })
  return renderToStaticMarkup(createElement(LocaleProvider, { locale: 'ja', children: child }))
}

it('keeps the sign-in page available when the viewer lookup fails', () => {
  expect(render('/', true)).toContain('page content')
})

it('offers a retry instead of showing a protected page when the lookup fails', () => {
  const html = render('/pages', true)
  expect(html).toContain('参加状況を確認できませんでした')
  expect(html).toContain('読み込み直す')
  expect(html).toContain('hidden')
  expect(html).toContain('page content')
})

it('leaves the page to distinguish a successful non-member lookup', () => {
  expect(render('/pages', false)).toContain('page content')
})

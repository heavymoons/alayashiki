'use client'

import { createContext, useCallback, useContext, type ReactNode } from 'react'

import type { Locale } from '@/../amplify/shared/decisions'
import { translate, type MessageKey } from './i18n'

/**
 * The language the server decided on, handed down.
 *
 * Stateless on purpose, like `ViewerProvider`. Holding the value in
 * `useState(initial)` would look equivalent and behave differently: saving a
 * new language calls `router.refresh()`, which re-renders the server
 * components while deliberately preserving client state — so the state would
 * keep the old language and the change would appear to do nothing.
 */
const LocaleContext = createContext<Locale>('en')

export const LocaleProvider = ({ locale, children }: { locale: Locale; children: ReactNode }) => (
  <LocaleContext.Provider value={locale}>{children}</LocaleContext.Provider>
)

export const useLocale = (): Locale => useContext(LocaleContext)

/**
 * `const t = useT()` at the top of a component, then `t('key')` as before.
 *
 * The call sites keep their shape; what changed is where the language comes
 * from — one value resolved per request, rather than each call asking the
 * browser and the server getting a different answer.
 */
export const useT = (): ((key: MessageKey) => string) => {
  const locale = useLocale()
  return useCallback((key: MessageKey) => translate(key, locale), [locale])
}

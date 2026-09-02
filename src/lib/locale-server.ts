import { headers } from 'next/headers'

import { localeFromAcceptLanguage, type Locale } from '@/../amplify/shared/decisions'
import type { Viewer } from './client'

/**
 * Which language this request is answered in, decided once, on the server.
 *
 * Order: what the reader chose and we stored, then what their browser asked
 * for, then English. The middle step is what makes the sign-in and register
 * screens work — nobody has a stored choice before they have an account, and
 * those pages were rendering English and then flipping to Japanese.
 *
 * Deciding here rather than in the browser is the whole point: the answer has
 * to exist before the HTML does, or the server and the client disagree and
 * React throws the first render away.
 */
export const localeOnServer = async (viewer: Viewer | null): Promise<Locale> => {
  if (viewer?.locale === 'en' || viewer?.locale === 'ja') return viewer.locale
  // Next 16 resolves the request's headers asynchronously.
  const requested = await headers()
  return localeFromAcceptLanguage(requested.get('accept-language'))
}

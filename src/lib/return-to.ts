/**
 * Where signing in returns to (#129 §1b-2 7).
 *
 * The gate in `middleware.ts` sends a signed-out request to `/` with where it
 * was going in `next`, and the front door goes there once a session exists.
 * Both halves are here, without React or a request, so that what is kept and
 * what is refused can be tested.
 *
 * **The query is kept.** A page is named in its query (`pages.ts`), so the path
 * alone is `/page/edit` with no page in it — a screen that names nothing, which
 * is what somebody whose session ran out mid-edit would land on.
 *
 * **Only this site is a destination.** `next` is in a URL anybody can write and
 * send, and a sign-in that forwards to wherever it says is an open redirect: the
 * victim signs in on the real site and is handed to a copy of it.
 */

/** What the gate puts in `next`: the path and the query the request asked for. */
export const nextParam = (pathname: string, search: string): string =>
  `${pathname}${search === '' || search === '?' ? '' : search.startsWith('?') ? search : `?${search}`}`

/**
 * `raw` as a place on this site to go to, absolute, or null when it is not one.
 *
 * Accepted only when it starts with one `/`: `//host` and `/\host` are read by
 * browsers as another host with this one's scheme, and anything else — `https:`,
 * `javascript:`, a bare word — is not a path. Parsing it against this origin and
 * comparing the origin catches whatever spelling of another host is left.
 *
 * **The answer is the absolute URL whose origin was compared**, not its path.
 * Parsing normalises: `/..//evil.example` and `/%2e%2e//evil.example` resolve
 * to the path `//evil.example` on this site, and that path handed back to
 * `location.assign` is read again, relative, as another host. An absolute URL
 * is not read again, so what was checked is where the browser goes.
 */
export const safeNext = (raw: string | null | undefined, origin: string): string | null => {
  if (!raw || !raw.startsWith('/') || raw.startsWith('//') || raw.startsWith('/\\')) return null
  let url: URL
  try {
    url = new URL(raw, origin)
  } catch (cause) {
    console.error('next is not a URL', cause)
    return null
  }
  if (url.origin !== new URL(origin).origin) return null
  return url.href
}

/**
 * Where a signed-in visitor of the front door can carry on to, or null.
 *
 * The gate can send somebody here who is signed in in the browser but was not
 * in the server's eyes (#200); `safeNext` otherwise runs only on signing in, so
 * without this they would be left on the account screen. `label` is the path
 * and query to show; `href` is the checked absolute URL, as `safeNext` returns.
 */
export const continueTarget = (
  raw: string | null | undefined,
  origin: string,
): { href: string; label: string } | null => {
  const href = safeNext(raw, origin)
  if (!href) return null
  const url = new URL(href)
  return { href, label: `${url.pathname}${url.search}` }
}

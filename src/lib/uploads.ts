/**
 * The decisions an upload screen makes, separated from the screen.
 *
 * None of these touch the network or the DOM, which is what lets them be
 * tested: what a size means, what a version's bytes are worth asking for, and
 * how much a declared type is allowed to decide.
 */
// Relative, like the schema import in `client.ts`, because this one is a value
// rather than a type: the `@/` alias is a compiler setting the test runner does
// not share, and a type-only import survives that because it is erased.
import { MAX_ARTIFACT_BYTES } from '../../amplify/shared/constants'

export { MAX_ARTIFACT_BYTES }

export type SizeVerdict = { ok: true } | { ok: false; reason: string }

/**
 * Whether these bytes can be uploaded at all.
 *
 * One ceiling, not two. The server offers a second route capped at a megabyte —
 * the one an agent uses to hand a file over — but it chooses where the file
 * lands, and a screen where somebody has walked into a directory has already
 * been told where. Using it here would put small files somewhere other than
 * the place on screen, so this screen does not use it and there is no size at
 * which the route changes.
 */
export const withinUploadLimit = (size: number): SizeVerdict => {
  if (size <= 0) return { ok: false, reason: 'This file is empty.' }
  if (size > MAX_ARTIFACT_BYTES) {
    return {
      ok: false,
      reason: `This file is larger than ${Math.floor(MAX_ARTIFACT_BYTES / (1024 * 1024))}MB.`,
    }
  }
  return { ok: true }
}

/**
 * Headers the browser will actually let us send.
 *
 * The reservation names what the signature covers, and one of them is
 * `content-length`. A browser refuses to let a script set that — it is a
 * forbidden header name — and sets it itself from the body, which for an exact
 * `ArrayBuffer` is the same number the signature was made with. Passing it
 * through would be ignored at best; dropping it here says why.
 */
const FORBIDDEN = new Set(['content-length', 'host', 'connection'])

export const sendableHeaders = (requiredHeaders: string): [string, string][] => {
  const parsed: unknown = JSON.parse(requiredHeaders)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return []
  return Object.entries(parsed as Record<string, unknown>)
    .filter(([name, value]) => typeof value === 'string' && !FORBIDDEN.has(name.toLowerCase()))
    .map(([name, value]) => [name, String(value)])
}

export type VersionState = 'text' | 'available' | 'expired'

/**
 * What a revision in the history can be offered as.
 *
 * `text` is a revision with no uploaded body — every file has one at the moment
 * it is created, before any bytes arrive. `expired` is the case worth being
 * exact about: the bytes were ephemeral and their week is up, so the version is
 * still history and its name, its author and its date are still readable, and
 * only the download is gone. Showing that as a download that fails would tell
 * the reader they had done something wrong.
 */
export const versionState = (
  revision: { artifactId?: string | null; artifactExpiresAt?: string | null },
  now: Date,
): VersionState => {
  if (!revision.artifactId) return 'text'
  if (!revision.artifactExpiresAt) return 'available'
  const deadline = Date.parse(revision.artifactExpiresAt)
  // An expiry nobody can read is not a reason to promise a download.
  if (Number.isNaN(deadline)) return 'expired'
  return deadline > now.getTime() ? 'available' : 'expired'
}

export type PreviewKind = 'image' | 'none'

/**
 * Whether to try showing this in the page, and how much that decides.
 *
 * The stored type is a claim the uploader made and nobody checked — the schema
 * says so in as many words: a hint for display, never for safety. So it decides
 * one thing only, which is whether it is worth fetching the bytes at all. What
 * renders them is an `<img>`, and an `<img>` cannot be talked into running
 * anything: a browser decodes the response as an image or reports an error, and
 * markup arriving there is markup that never executes.
 *
 * SVG is refused even though it is an image type, and would be refused even
 * though `<img>` neuters it. It is markup rather than raster, the agent-facing
 * side of this system already refuses it for that reason, and two halves of one
 * product disagreeing about what an image is would be worse than either answer.
 */
export const previewKind = (declaredMimeType?: string | null): PreviewKind => {
  if (!declaredMimeType) return 'none'
  const type = declaredMimeType.split(';')[0]?.trim().toLowerCase() ?? ''
  if (type === 'image/svg+xml') return 'none'
  return type.startsWith('image/') ? 'image' : 'none'
}

/** Bytes as a person reads them. Sizes here span a byte to a hundred megabytes. */
export const formatBytes = (bytes: number): string => {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/**
 * The base64 SHA-256 the reservation is signed against.
 *
 * Computed here rather than trusted from anywhere: it is what makes the signed
 * URL accept these bytes and no others, so a value that did not come from the
 * bytes would defeat the point of having one.
 */
export const checksumOf = async (bytes: ArrayBuffer): Promise<string> => {
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  let binary = ''
  for (const byte of new Uint8Array(digest)) binary += String.fromCharCode(byte)
  return btoa(binary)
}

/**
 * Whether a response that has come back is still the one being waited for.
 *
 * Every fetch on this screen is started by something a person did, and people
 * do the next thing before the last one answers: open a directory, open
 * another; open a file, open another. The answers come back in whatever order
 * the network gives them, and the slow one overwrites the quick one. What is
 * on screen then belongs to two different things at once — a heading from the
 * second and a history from the first — and acting on it combines them.
 *
 * A token settled when the request went out, compared with what is wanted now.
 * Trivial to read, which is the point: the rule has to be visible at every
 * place a response is applied, and a shared helper is how it stays the same
 * rule in all of them.
 */
export const applies = <T>(startedFor: T, wantedNow: T): boolean => startedFor === wantedNow

/**
 * The revision whose bytes are this file's bytes now, if they can still be had.
 *
 * Not "the newest one that can be downloaded". A file whose current version was
 * uploaded for a week and has expired still has older permanent versions in its
 * history, and showing one of those unlabelled would say the file is something
 * it is no longer. Either the current version is here, or the screen shows no
 * preview and the history says which versions are gone.
 */
export const currentVersion = <T extends { revisionId: string; artifactId?: string | null; artifactExpiresAt?: string | null }>(
  revisions: readonly T[],
  currentRevisionId: string,
  now: Date,
): T | null => {
  const current = revisions.find((revision) => revision.revisionId === currentRevisionId)
  if (!current) return null
  return versionState(current, now) === 'available' ? current : null
}

/**
 * Whether a failed write means what is on screen is out of date.
 *
 * A compare-and-swap that lost says so, and the revision the screen is holding
 * is the one it lost against. Retrying with it fails the same way — after
 * sending the whole file again, which is the part that makes this worth
 * detecting rather than leaving to the reader to work out.
 */
export const isStaleWrite = (message: string): boolean =>
  // The words the server actually uses when a condition refused a write:
  // "conflict", "changed since you loaded it", "changed while this was being
  // prepared", and the "re-read and retry" that ends most of them.
  /conflict|re-read|changed/i.test(message)

/**
 * A list with a known-good entry put at the front, in place of any older copy.
 *
 * A write returns before the indexes that list what it wrote are readable.
 * Rendering by re-reading them therefore sometimes fails to find what the
 * caller has just been told succeeded — the file missing from its directory,
 * the version missing from its history. Neither is wrong for long, and both
 * look exactly like a failure at the moment somebody is watching for one.
 *
 * So what came back from the write is folded into what came back from the
 * index. Nothing here waits or retries: the write is the authority on itself.
 */
export const withLatest = <T>(
  items: readonly T[],
  latest: T,
  id: (item: T) => string,
): T[] => [latest, ...items.filter((item) => id(item) !== id(latest))]

/**
 * The id {@link withLatest} put into a page that did not already hold it, or null.
 *
 * On a list read a page at a time that entry is a guest on the first page. Its
 * real place may be further on — a file replaced from the second page of a
 * directory, or a new one whose name sorts past the first hundred — and the
 * cursor still leads there, so the page that holds it would add it a second
 * time. That one id, and only that one, is what later pages leave out. Anything
 * else appearing twice is the server's doing and is left for somebody to see.
 */
export const foldedIn = <T>(
  items: readonly T[],
  latest: T,
  id: (item: T) => string,
): string | null => (items.some((item) => id(item) === id(latest)) ? null : id(latest))

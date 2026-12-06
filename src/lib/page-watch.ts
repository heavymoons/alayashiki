/**
 * Looking at a page again every so often, while it is on screen (#329).
 *
 * No React and no network: `check` is handed in, and the timer and the
 * document are too, so when a check is made — and when it is not — can be
 * tested without a browser.
 *
 * - One check at a time. A tick or a focus that comes while one is out is
 *   dropped, not queued: the next tick asks again soon enough.
 * - Not while the tab is hidden, and not while `paused` says the screen is in
 *   the middle of a write of its own; the answer could only be about the
 *   moment before it.
 * - Coming back to the tab, or the window taking focus, asks at once — but not
 *   more often than `minGapMs`, since the two events arrive together.
 *
 * Whether an answer is still wanted when it arrives is the caller's to say:
 * this only decides when to ask.
 */
export const WATCH_INTERVAL_MS = 30_000
export const WATCH_MIN_GAP_MS = 5_000

export type WatchEnvironment = {
  setInterval: (run: () => void, ms: number) => unknown
  clearInterval: (handle: unknown) => void
  now: () => number
  /** `document.visibilityState === 'hidden'`. */
  hidden: () => boolean
  /** Adds the listeners for the tab being shown again and the window taking focus; answers how to remove them. */
  onReturn: (run: () => void) => () => void
}

export const browserWatchEnvironment = (): WatchEnvironment => ({
  setInterval: (run, ms) => window.setInterval(run, ms),
  clearInterval: (handle) => window.clearInterval(handle as number),
  now: () => Date.now(),
  hidden: () => document.visibilityState === 'hidden',
  onReturn: (run) => {
    const shown = () => {
      if (document.visibilityState !== 'hidden') run()
    }
    document.addEventListener('visibilitychange', shown)
    window.addEventListener('focus', run)
    return () => {
      document.removeEventListener('visibilitychange', shown)
      window.removeEventListener('focus', run)
    }
  },
})

/**
 * What of a page a reader would see change: its revision, when it was last
 * touched, how it is named and where it stands, its comments and its files.
 * Two reads with the same stamp show the same screen, and the second is not
 * drawn — a body is not parsed again every half minute for nothing.
 */
export const pageStamp = (page: {
  pageId: string
  currentRevisionId: string
  updatedAt: string
  title: string
  type: string
  status: string
  hiddenCommentCount?: number | null
  activeComments?: readonly ({ commentSk?: string | null } | null | undefined)[] | null
  files?: unknown
}): string =>
  JSON.stringify([
    page.pageId,
    page.currentRevisionId,
    page.updatedAt,
    page.title,
    page.type,
    page.status,
    page.hiddenCommentCount ?? 0,
    (page.activeComments ?? []).map((comment) => comment?.commentSk ?? null),
    page.files ?? null,
  ])

/** Starts watching; the answer stops it. A `check` that throws is logged and the watch goes on. */
export const startPageWatch = (args: {
  check: () => Promise<void>
  paused: () => boolean
  environment: WatchEnvironment
  intervalMs?: number
  minGapMs?: number
}): (() => void) => {
  const { check, paused, environment } = args
  const minGapMs = args.minGapMs ?? WATCH_MIN_GAP_MS
  let out = false
  let stopped = false
  let last: number | null = null

  const ask = (returning: boolean) => {
    if (stopped || out || environment.hidden() || paused()) return
    if (returning && last !== null && environment.now() - last < minGapMs) return
    out = true
    last = environment.now()
    void check()
      .catch((cause) => console.error('checking the page again failed', cause))
      .finally(() => {
        out = false
      })
  }

  const timer = environment.setInterval(() => ask(false), args.intervalMs ?? WATCH_INTERVAL_MS)
  const forget = environment.onReturn(() => ask(true))
  return () => {
    stopped = true
    environment.clearInterval(timer)
    forget()
  }
}

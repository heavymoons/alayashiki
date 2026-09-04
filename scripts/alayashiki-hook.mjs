#!/usr/bin/env node
/**
 * Brings what alayashiki already knows into a session, without being asked.
 *
 * The server's instructions have said "call find_context before investigating"
 * from the beginning, and sessions still start by investigating. Instructions
 * are read and followed or not; a hook's output is simply in the context. That
 * difference is the whole point of this file.
 *
 * Two modes, both fed the hook payload on stdin:
 *
 *   start   what this workspace already knows about the repository you are in
 *   prompt  what has changed since the last time this session looked
 *
 * Failure is silent. Not reaching alayashiki should cost you its knowledge and
 * nothing else — never the turn, never the session.
 *
 * `pnpm hook:install` copies this file to `~/.claude` and `~/.codex/hooks`, so
 * the copy that actually runs is not the one in this repository and an upgrade
 * does not reach it. That is why every call below names what it wants rather
 * than taking a server default: a default is a thing the server may redefine,
 * and it would be redefining it under a copy of this file written months ago.
 * `HOOK_VERSION` is what makes "which copy is running" answerable — the
 * installer prints it, and the upgrade instructions say to run the installer.
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * Bumped whenever this file starts depending on something the server does, or
 * stops. It is not a compatibility check — an installed copy has no way to ask
 * the server what it expects — it is a name for the copy, so that somebody
 * looking at a session that reads wrongly can tell in one command whether they
 * are running the copy they think they are.
 */
export const HOOK_VERSION = '2'

/** Long enough for a cold Lambda, short enough to give up rather than hang. */
const TIMEOUT_MS = 5000
const CURSORS = join(tmpdir(), 'alayashiki-hook')

const mode = process.argv[2] === 'start' ? 'start' : 'prompt'

const payload = await new Promise((resolve) => {
  let raw = ''
  process.stdin.on('data', (chunk) => (raw += chunk))
  process.stdin.on('end', () => {
    try {
      resolve(JSON.parse(raw))
    } catch {
      resolve({})
    }
  })
  // A hook run by hand has no stdin to close.
  setTimeout(() => resolve({}), 200)
})

/**
 * Every alayashiki this machine is configured to reach.
 *
 * Read from whichever agent's MCP configuration is present rather than from
 * settings of its own: the keys are already there, and a second copy somewhere
 * else is a copy that goes stale.
 *
 * Recognised by the key format, not by the name. Somebody running a personal
 * and a team workspace side by side calls them whatever suits them, and a name
 * nobody promised is not something to depend on.
 */
const KEY = /Bearer\s+alk_/

const fromClaude = (found) => {
  let config
  try {
    config = JSON.parse(readFileSync(join(homedir(), '.claude.json'), 'utf8'))
  } catch {
    return
  }

  const collect = (servers) => {
    for (const [name, server] of Object.entries(servers ?? {})) {
      const authorization = server?.headers?.Authorization
      if (!server?.url || !KEY.test(authorization ?? '')) continue
      if (!found.has(server.url)) found.set(server.url, { name, url: server.url, authorization })
    }
  }

  // User-level servers are reachable from anywhere; a project-scoped one only
  // from its own project. Collecting every project's would mean asking a
  // sandbox about work in an unrelated repository.
  collect(config.mcpServers)
  collect(config.projects?.[payload.cwd ?? process.cwd()]?.mcpServers)
}

/**
 * The same, from Codex's TOML.
 *
 * Matched with a regular expression rather than parsed: the two lines this
 * needs — a url and an Authorization header — have one shape each, and a TOML
 * parser is a dependency for a hook that must not fail.
 */
const fromCodex = (found) => {
  let text
  try {
    text = readFileSync(join(homedir(), '.codex', 'config.toml'), 'utf8')
  } catch {
    return
  }

  const section = /^\[mcp_servers\.([^\]]+)\]$/
  let name
  let url
  for (const line of text.split('\n')) {
    const heading = section.exec(line.trim())
    if (heading) {
      name = heading[1].replace(/^"|"$/g, '')
      url = undefined
      continue
    }
    if (line.startsWith('[')) name = undefined
    if (!name) continue

    const isUrl = /^url\s*=\s*"([^"]+)"/.exec(line)
    if (isUrl) url = isUrl[1]

    const authorization = /Authorization\s*=\s*"([^"]+)"/.exec(line)?.[1]
    if (url && authorization && KEY.test(authorization) && !found.has(url)) {
      found.set(url, { name, url, authorization })
    }
  }
}

const workspaces = () => {
  const found = new Map()
  fromClaude(found)
  fromCodex(found)
  return [...found.values()]
}

/**
 * One call, saying whether it worked.
 *
 * Not `null` for both an empty answer and a failed one. A workspace that could
 * not be reached looks exactly like a workspace with nothing to say, and the
 * difference is whether you are missing something — which is the whole reason
 * this runs. The same mistake was in `orient` on the server, where sessions
 * connected without the workspace's own conventions and nothing said so.
 */
const call = async (workspace, tool, args) => {
  try {
    const response = await fetch(workspace.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: workspace.authorization },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: tool, arguments: args },
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })

    if (!response.ok) return { ok: false, reason: `HTTP ${response.status}` }
    const body = await response.json()
    if (body?.error) return { ok: false, reason: body.error.message ?? 'call refused' }
    if (body?.result?.isError) {
      return { ok: false, reason: body.result.content?.[0]?.text?.slice(0, 120) ?? 'call failed' }
    }
    const text = body?.result?.content?.[0]?.text
    return { ok: true, data: text ? JSON.parse(text) : null }
  } catch (error) {
    const reason = error?.name === 'TimeoutError' ? `no answer in ${TIMEOUT_MS / 1000}s` : String(error?.message ?? error)
    return { ok: false, reason }
  }
}

/** Whether this session has already been told a workspace is unreachable. */
const reportedPath = (workspace) => `${cursorPath(workspace)}.unreachable`

const alreadyReported = (workspace) => {
  try {
    readFileSync(reportedPath(workspace), 'utf8')
    return true
  } catch {
    try {
      mkdirSync(CURSORS, { recursive: true })
      writeFileSync(reportedPath(workspace), '1')
    } catch {
      // Then it is said again next time, which is the harmless direction.
    }
    return false
  }
}

/** The repository this session is in, as the tag alayashiki files things under. */
const repoAnchor = (cwd) => {
  try {
    const remote = execFileSync('git', ['remote', 'get-url', 'origin'], {
      cwd: cwd || process.cwd(),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    const ssh = /^[\w.-]+@([\w.-]+):(.+?)(?:\.git)?$/.exec(remote)
    if (ssh) return `repo:${ssh[1].toLowerCase()}/${ssh[2].toLowerCase()}`
    const url = new URL(remote)
    return `repo:${url.host.toLowerCase()}${url.pathname.replace(/\.git$/, '').toLowerCase()}`
  } catch {
    return null
  }
}

const cursorPath = (workspace) =>
  join(CURSORS, `${encodeURIComponent(workspace.url)}-${payload.session_id ?? 'default'}`)

const readCursor = (workspace) => {
  try {
    return readFileSync(cursorPath(workspace), 'utf8').trim() || undefined
  } catch {
    return undefined
  }
}

const writeCursor = (workspace, cursor) => {
  if (!cursor) return true
  try {
    mkdirSync(CURSORS, { recursive: true })
    writeFileSync(cursorPath(workspace), cursor)
    return true
  } catch {
    return false
  }
}

/**
 * What the workspace calls itself, rather than what this machine calls it.
 *
 * The MCP entry's name is local: two people connected to the same team
 * workspace may have named it differently, and neither name is the one an
 * admin set. `orient` reports the declared label, so the heading says the same
 * thing everywhere. Cached beside the cursor, because it changes about never.
 */
const labelPath = (workspace) => `${cursorPath(workspace)}.label`

const labelFor = async (workspace) => {
  try {
    return readFileSync(labelPath(workspace), 'utf8').trim() || workspace.name
  } catch {
    // Only worth a call at session start; later prompts use what it wrote.
    if (mode !== 'start') return workspace.name
    const oriented = await call(workspace, 'orient', { limit: 1 })
    const label = oriented.ok ? oriented.data?.orient?.identity?.label : undefined
    if (!label) return workspace.name
    try {
      mkdirSync(CURSORS, { recursive: true })
      writeFileSync(labelPath(workspace), label)
    } catch {
      // Naming it by its local entry next time is a small loss.
    }
    return label
  }
}

/**
 * One row, with the id that opens it.
 *
 * The id is the row's own and is printed on its own line. Leaving it out while
 * telling the reader to open these in full left them one place to find an id:
 * the `objectId:` tags, which are supersession backlinks pointing at what this
 * row *replaced*. Following one reads the version that was retired — the exact
 * opposite of the intent — so those tags are dropped here rather than shown
 * beside a row somebody is being told to open.
 */
const line = (row) => {
  const tags = (row.tags ?? [])
    .filter((tag) => !tag.startsWith('userId:') && !tag.startsWith('objectId:'))
    .join(' ')
  return [
    `- ${row.title}${tags ? ` [${tags}]` : ''}`,
    `  get_object: ${row.objectId}`,
    `  ${(row.snippet ?? '').slice(0, 200)}`,
  ].join('\n')
}

/**
 * A cursor meaning "everything up to now".
 *
 * The feed is oldest first, so one page does not reach the end — asking for a
 * single row and keeping its cursor marks the *beginning* of history, and the
 * next call then reports the entire workspace as news. Walk to the end instead.
 * It costs a few calls once per session, on a path that is already waiting on
 * a cold Lambda.
 */
const cursorForNow = async (workspace) => {
  let cursor
  for (let page = 0; page < 20; page += 1) {
    const updates = await call(workspace, 'get_updates', cursor ? { since: cursor, limit: 100 } : { limit: 100 })
    const feed = updates.ok ? updates.data?.listChanges : undefined
    if (!feed) return cursor
    cursor = feed.cursor ?? cursor
    if ((feed.items ?? []).length < 100) return cursor
  }
  return cursor
}

const start = async (workspace) => {
  const anchor = repoAnchor(payload.cwd)
  const label = await labelFor(workspace)
  const out = []

  if (anchor) {
    // Notes only, named rather than left to the default. What this prints is
    // headed "already knows about" and ends by telling the reader to open these
    // before planning — which is advice about findings, not about a task
    // somebody else may be holding. How the start of a session should show what
    // is owed is #24's change 2, and until it lands this asks for what it knows
    // how to print.
    //
    // Naming it also keeps this copy honest about a server that has moved on.
    // The default is notes and tasks together, and a copy installed before that
    // was true would render tasks as findings and push notes out of the ten
    // below — which is the whole reason nothing here relies on a default.
    const found = await call(workspace, 'find_context', {
      anchors: [anchor],
      kinds: ['note'],
      limit: 10,
    })
    if (!found.ok) {
      // Say it here rather than starting the session as though this workspace
      // had nothing. Knowing you are missing something is most of the value.
      return [`### ${label}: could not be read — ${found.reason}`]
    }
    const items = found.data?.findContext?.items ?? []
    const current = items.filter((item) => item.status !== 'superseded')
    if (current.length > 0) {
      out.push(
        `### ${label} already knows about ${anchor}`,
        ...current.map(line),
        '',
        'Read any of these in full with get_object before planning work they touch.',
      )
    }
  }

  // Take a cursor even when nothing was found, so this session's first prompt
  // reports changes rather than history.
  writeCursor(workspace, await cursorForNow(workspace))
  return out
}

const prompt = async (workspace) => {
  const since = readCursor(workspace)

  // No cursor: either this session started before the hook, or the last one
  // could not be saved. Jumping to "now" would silently drop whatever was
  // written in between, so show the last few instead — repeating something
  // already in the context costs nothing, and missing it costs the point of
  // this. Bounded, because with no cursor there is no other way to stop.
  if (!since) {
    const recent = await call(workspace, 'get_updates', { limit: 100 })
    if (!recent.ok) {
      return alreadyReported(workspace)
        ? []
        : [`### ${await labelFor(workspace)}: could not be read — ${recent.reason}`]
    }
    const feed = recent.data?.listChanges
    if (!feed) return []
    if (!writeCursor(workspace, feed.cursor)) {
      // Still cannot persist. Say so once rather than repeating the same rows
      // at every prompt for the rest of the session.
      return [`### ${await labelFor(workspace)}: updates cannot be tracked (no writable cursor)`]
    }
    const anchor = repoAnchor(payload.cwd)
    const rows = (feed.items ?? [])
      .filter((row) => !row.deleted)
      .filter((row) => !anchor || (row.tags ?? []).includes(anchor))
      .slice(-5)
    if (rows.length === 0) return []
    return [
      `### Recently in ${await labelFor(workspace)} (no cursor yet, so this is the last few)`,
      ...rows.map(line),
    ]
  }

  const updates = await call(workspace, 'get_updates', { since, limit: 50 })
  if (!updates.ok) {
    // Once per session: a workspace that stays down would otherwise say so at
    // every prompt, and a line repeated every prompt stops being read.
    return alreadyReported(workspace)
      ? []
      : [`### ${await labelFor(workspace)}: updates could not be read — ${updates.reason}`]
  }
  const feed = updates.data?.listChanges
  if (!feed) return []
  writeCursor(workspace, feed.cursor)

  const anchor = repoAnchor(payload.cwd)
  const rows = (feed.items ?? [])
    .filter((row) => !row.deleted)
    // Only what belongs to the repository this session is in. Everything else
    // written anywhere in the workspace would arrive too — another project's
    // research, somebody's notes — and a hook that interrupts with noise is one
    // that gets switched off.
    .filter((row) => !anchor || (row.tags ?? []).includes(anchor))
  if (rows.length === 0) return []

  return [
    `### Written in ${await labelFor(workspace)} since this session last looked`,
    ...rows.map(line),
    '',
    'Another agent may be working on the same thing. Read what touches yours.',
  ]
}

const run = async () => {
  const sections = await Promise.all(
    workspaces().map(async (workspace) => {
      try {
        return mode === 'start' ? await start(workspace) : await prompt(workspace)
      } catch {
        // Unreachable, unauthorized, timed out: this session goes on without it.
        return []
      }
    }),
  )

  const out = sections.flat()
  if (out.length > 0) process.stdout.write(out.join('\n') + '\n')
}

await run()

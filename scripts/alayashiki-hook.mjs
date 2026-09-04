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
export const HOOK_VERSION = '3'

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

/** What a later prompt calls this workspace: what `start` wrote down, or nothing. */
const labelFor = async (workspace) => {
  try {
    return readFileSync(labelPath(workspace), 'utf8').trim() || workspace.name
  } catch {
    return workspace.name
  }
}

const rememberLabel = (workspace, label) => {
  if (!label) return
  try {
    mkdirSync(CURSORS, { recursive: true })
    writeFileSync(labelPath(workspace), label)
  } catch {
    // Naming it by its local entry next time is a small loss.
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

/** One owed row: its state, the id that opens it, and what it is. */
const owedLine = (row) => `- [${row.status}] ${row.objectId} — ${row.title}${row.dueAt ? ` (due ${row.dueAt})` : ''}`

/**
 * What this session is on the hook for, from the one `orient` call.
 *
 * The server says the same three things in its `instructions`, and says them
 * once, at connection, where a client that truncates can cut them off. This
 * runs at every session start and is not truncated, which is the whole reason
 * the hook exists — so the policy about which tasks are shown stays on the
 * server and only the printing is here.
 */
const owedSections = (orient) => {
  const out = []
  const shown = new Set()

  const section = (heading, list, continuation) => {
    const items = list?.items ?? []
    // Rows *or* a way to reach them. A tag-driven list walks a bounded number
    // of index pages and then stops, so four pages of tasks somebody else holds
    // come back with no rows, `hasMore` true and a cursor past them — and
    // hanging the heading off the row count throws that cursor away, leaving
    // the offer behind it unreachable from this session. The same condition as
    // the two `find_context` sections below.
    const more = list?.hasMore && continuation ? continuation : undefined
    if (items.length === 0 && !more) return
    for (const row of items) shown.add(row.objectId)
    out.push(`### ${heading}`, ...items.map(owedLine))
    // Never dropped, and never shortened. It is how the rest of a list is
    // reached, and half a cursor reaches nothing.
    if (more) out.push(more)
  }

  section(
    'Addressed to you',
    orient?.myTasks,
    '- … more: list_tasks({mine: true, status: "next"}) or "waiting"',
  )
  section(
    // The one heading here that invites a claim.
    'Offered to agents — claim_task one of these before starting it',
    orient?.agentQueue,
    `- … more: list_tasks({tags: ["context:agent"], status: "next", unheld: true${
      orient?.agentQueue?.cursor ? `, cursor: "${orient.agentQueue.cursor}"` : ''
    }})`,
  )
  section(
    'Waiting to be sorted — longest first',
    orient?.inbox,
    '- … more: list_tasks({status: "inbox"})',
  )

  return { lines: out, shown }
}

/**
 * How to read on, printed rather than thrown away.
 *
 * A cursor coming back means the answer was cut — by the limit, or by the page
 * budget with nothing found yet. Saying nothing about it leaves the session
 * believing the hook has already looked, which is worse than not looking.
 */
const moreContext = (anchor, kind, cursor) =>
  cursor
    ? `- … more: find_context({anchors: ["${anchor}"], kinds: ["${kind}"], cursor: "${cursor}"})`
    : undefined

/**
 * What could not be read, said rather than left as an absence.
 *
 * `call` goes to the trouble of telling a failure apart from an empty answer
 * and carrying the reason, and every caller that folded the two together threw
 * that away: a workspace that could not be reached then looks exactly like a
 * workspace with nothing to say. To the person whose session starts in silence
 * those are different things — one means there is nothing to do, the other
 * means nobody knows.
 */
const unreadable = (label, what, reason) => `### ${label}: ${what} could not be read — ${reason}`

/** One open task on this anchor, and whether it is yours to take. */
const openTaskLine = (row) =>
  row.availability === 'available'
    ? `${owedLine(row)}\n  claim_task: ${row.objectId}`
    : `${owedLine(row)} (${row.availability})`

const start = async (workspace) => {
  const anchor = repoAnchor(payload.cwd)
  const out = []

  // One call, for the label and for what is owed. The label is what an admin
  // set rather than what this machine happens to call the entry, and it is
  // written down for the prompts that follow.
  const oriented = await call(workspace, 'orient', { limit: 1 })
  const orient = oriented.ok ? oriented.data?.orient : undefined
  const label = orient?.identity?.label ?? (await labelFor(workspace))
  rememberLabel(workspace, orient?.identity?.label)

  // Three lists at once, and as far as anything here knows, none of them empty.
  if (!oriented.ok) out.push(unreadable(label, 'what is owed', oriented.reason), '')

  const owed = owedSections(orient)
  if (owed.lines.length > 0) out.push(`## What ${label} says is owed`, ...owed.lines, '')

  if (anchor) {
    // Two calls, each naming the one kind it knows how to print, rather than
    // one call naming both. A mixed answer spends the same ten rows on
    // findings and on tasks, so a repository with a busy inbox stops showing
    // what it already knows — and naming the kinds is also what keeps this copy
    // honest about a server whose default has moved on.
    const found = await call(workspace, 'find_context', {
      anchors: [anchor],
      kinds: ['note'],
      limit: 10,
    })
    if (!found.ok) {
      out.push(unreadable(label, `what is known about ${anchor}`, found.reason), '')
    } else {
      const items = found.data?.findContext?.items ?? []
      const current = items.filter((item) => item.status !== 'superseded')
      const moreNotes = moreContext(anchor, 'note', found.data?.findContext?.cursor)
      // A cursor with no rows in front of it is the case this used to drop: ten
      // superseded findings, or a page budget spent without a match, both come
      // back empty *and* continuable. Printing nothing there tells the session
      // this anchor has nothing, when what it has is more than one page away.
      if (current.length > 0 || moreNotes) {
        out.push(
          `### ${label} already knows about ${anchor}`,
          ...current.map(line),
          ...(moreNotes ? [moreNotes] : []),
          '',
          ...(current.length > 0
            ? ['Read any of these in full with get_object before planning work they touch.', '']
            : []),
        )
      }
    }

    const open = await call(workspace, 'find_context', {
      anchors: [anchor],
      kinds: ['task'],
      limit: 10,
    })
    if (!open.ok) {
      // Attempted even when the findings call failed, and reported on its own.
      // What is known and what is still owed are two questions, and one of them
      // failing is not an answer to the other.
      out.push(unreadable(label, `what is still open on ${anchor}`, open.reason), '')
    } else {
      // Whatever is owed was printed above, with its state and its invitation.
      // Printing it again here would offer the same task twice, once as
      // somebody's and once as anyone's.
      const rows = (open.data?.findContext?.items ?? []).filter((row) => !owed.shown.has(row.objectId))
      const moreTasks = moreContext(anchor, 'task', open.data?.findContext?.cursor)
      // Rows can come back empty here because every one of them was already
      // owed, and there can still be a page behind the cursor.
      if (rows.length > 0 || moreTasks) {
        out.push(
          `### Still open on ${anchor}`,
          ...rows.map(openTaskLine),
          ...(moreTasks ? [moreTasks] : []),
          '',
        )
      }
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
        : [unreadable(await labelFor(workspace), 'recent updates', recent.reason)]
    }
    const feed = recent.data?.listChanges
    if (!feed) {
      return [unreadable(await labelFor(workspace), 'recent updates', 'the answer carried no feed')]
    }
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
    // Rows alone is the right condition *here*, and only because this feed's
    // continuation was written to disk above rather than printed: the next
    // prompt reads it back and carries on whether or not anything was shown.
    // Every section whose continuation exists only on the page has to print
    // when it has one, rows or no rows.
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
      : [unreadable(await labelFor(workspace), 'updates', updates.reason)]
  }
  const feed = updates.data?.listChanges
  if (!feed) {
    return [unreadable(await labelFor(workspace), 'updates', 'the answer carried no feed')]
  }
  writeCursor(workspace, feed.cursor)

  const anchor = repoAnchor(payload.cwd)
  const rows = (feed.items ?? [])
    .filter((row) => !row.deleted)
    // Only what belongs to the repository this session is in. Everything else
    // written anywhere in the workspace would arrive too — another project's
    // research, somebody's notes — and a hook that interrupts with noise is one
    // that gets switched off.
    .filter((row) => !anchor || (row.tags ?? []).includes(anchor))
  // Same as above: the cursor was persisted before this filter ran, so nothing
  // is out of reach when there is nothing to show.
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
      } catch (error) {
        // The session goes on without this workspace, and is told that it is
        // going on without it. Returning nothing here would be the same mistake
        // the calls inside have just been corrected for, one level up — and
        // this is the level that catches the ones nobody predicted.
        //
        // Named by the local entry rather than the declared label: whatever
        // failed may be what would have fetched the label.
        return [`### ${workspace.name}: this hook failed — ${error?.message ?? String(error)}`]
      }
    }),
  )

  const out = sections.flat()
  if (out.length > 0) process.stdout.write(out.join('\n') + '\n')
}

await run()

import { execFileSync, spawn } from 'node:child_process'
import { createServer } from 'node:http'
import type { Server } from 'node:http'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

/**
 * What a session actually starts with, as text.
 *
 * The hook is run rather than imported: it is a script, it decides what to ask
 * for, and the properties worth holding are about the printed page — that what
 * is owed comes first, that a task is offered once rather than twice, and that
 * a cursor which came back is written down rather than dropped. None of that
 * is visible from the calls it makes.
 *
 * The server it talks to is a real one answering JSON-RPC on a loopback port,
 * so the hook's own parsing is exercised too.
 */
const calls: { tool: string; args: Record<string, unknown> }[] = []
let server: Server
let home: string
let repo: string
let temp: string
let text: string

/** What the fake workspace answers, per tool. */
const ORIENT = {
  orient: {
    identity: { label: 'acme-b' },
    myTasks: { items: [{ objectId: 'mine-1', title: 'answer the review', status: 'next' }], hasMore: false },
    agentQueue: {
      items: [{ objectId: 'free-1', title: 'nobody has taken this', status: 'next' }],
      hasMore: true,
      cursor: '!offer-cursor',
    },
    inbox: { items: [{ objectId: 'inbox-1', title: 'undecided', status: 'inbox' }], hasMore: false },
  },
}

const NOTES = {
  findContext: {
    items: [
      {
        objectId: 'note-1',
        kind: 'note',
        title: 'how the merge works',
        status: 'current',
        tags: ['repo:example.com/acme/b', 'type:research'],
        snippet: 'the streams merge because the sort key is the same',
      },
    ],
    cursor: '!notes-cursor',
  },
}

const TASKS = {
  findContext: {
    items: [
      // The same task orient already offered. Printed twice, it would be
      // offered twice — once as anyone's and once as anyone's again.
      { objectId: 'free-1', kind: 'task', title: 'nobody has taken this', status: 'next', availability: 'available' },
      { objectId: 'held-1', kind: 'task', title: 'somebody else has this', status: 'next', availability: 'heldByOther' },
      { objectId: 'open-1', kind: 'task', title: 'open here and not offered above', status: 'next', availability: 'available' },
    ],
    cursor: '!tasks-cursor',
  },
}

const answer = (tool: string, args: Record<string, unknown>) => {
  if (tool === 'orient') return ORIENT
  if (tool === 'get_updates') return { listChanges: { items: [], cursor: '!feed-cursor' } }
  if (tool === 'find_context') {
    return (args.kinds as string[])?.includes('task') ? TASKS : NOTES
  }
  return {}
}

/**
 * Runs the hook the way an agent does, and reads what it printed.
 *
 * Spawned rather than run synchronously, because the workspace it talks to is
 * this process: `execFileSync` would hold the event loop while the hook waited
 * on a server that could only answer once the loop was free, and every
 * assertion below would be made against a page saying the workspace timed out.
 */
const run = (mode: string): Promise<string> =>
  new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [new URL('./alayashiki-hook.mjs', import.meta.url).pathname, mode],
      { env: { ...process.env, HOME: home, TMPDIR: temp } },
    )
    let out = ''
    child.stdout.on('data', (chunk) => (out += chunk))
    child.on('error', reject)
    child.on('close', () => resolve(out))
    child.stdin.end(JSON.stringify({ cwd: repo, session_id: 'hook-output-test' }))
  })

beforeAll(async () => {
  temp = mkdtempSync(join(tmpdir(), 'hook-tmp-'))
  home = mkdtempSync(join(tmpdir(), 'hook-home-'))
  repo = mkdtempSync(join(tmpdir(), 'hook-repo-'))
  execFileSync('git', ['init', '-q'], { cwd: repo })
  execFileSync('git', ['remote', 'add', 'origin', 'https://example.com/acme/b.git'], { cwd: repo })

  server = createServer((request, response) => {
    let raw = ''
    request.on('data', (chunk) => (raw += chunk))
    request.on('end', () => {
      const body = JSON.parse(raw)
      const tool = body.params.name
      const args = body.params.arguments ?? {}
      calls.push({ tool, args })
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: { content: [{ type: 'text', text: JSON.stringify(answer(tool, args)) }] },
        }),
      )
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port

  writeFileSync(
    join(home, '.claude.json'),
    JSON.stringify({
      mcpServers: {
        'acme-b': {
          url: `http://127.0.0.1:${port}/`,
          headers: { Authorization: 'Bearer alk_test' },
        },
      },
    }),
  )

  // One run, read many times. Every assertion below is about the same page a
  // session would have been handed.
  text = await run('start')
}, 60_000)

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())))

describe('what a session start prints', () => {
  it('leads with what is owed, before what the workspace knows', () => {
    expect(text).toContain('What acme-b says is owed')
    expect(text.indexOf('says is owed')).toBeLessThan(text.indexOf('already knows about'))
  })

  it('prints all three owed lists, with the ids that open them', () => {
    expect(text).toContain('Addressed to you')
    expect(text).toContain('mine-1')
    expect(text).toContain('Offered to agents')
    expect(text).toContain('free-1')
    expect(text).toContain('Waiting to be sorted')
    expect(text).toContain('inbox-1')
  })

  it('offers a task once, not once as owed and again as context', () => {
    // The dedupe. Without it the same objectId is printed under two headings,
    // and a reader has no way to tell it is one task.
    expect(text.match(/free-1/g)).toHaveLength(1)
    // And the ones orient did not carry are still shown.
    expect(text).toContain('open-1')
    expect(text).toContain('heldByOther')
  })

  it('invites a claim only for what is available', () => {
    expect(text).toContain('claim_task: open-1')
    expect(text).not.toContain('claim_task: held-1')
  })

  it('writes down every cursor that came back, rather than dropping it', () => {
    // A cursor means the answer was cut. Saying nothing about it leaves the
    // session believing the hook has already looked.
    expect(text).toContain('cursor: "!offer-cursor"')
    expect(text).toContain('cursor: "!notes-cursor"')
    expect(text).toContain('cursor: "!tasks-cursor"')
  })

  it('asks about one kind at a time, so tasks cannot crowd out findings', () => {
    const kinds = calls.filter((c) => c.tool === 'find_context').map((c) => c.args.kinds)
    expect(kinds).toEqual([['note'], ['task']])
    expect(calls.filter((c) => c.tool === 'orient')).toHaveLength(1)
  })
})

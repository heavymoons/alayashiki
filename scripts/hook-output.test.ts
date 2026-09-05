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

/**
 * Which calls this workspace is currently failing, and which it is answering
 * with nothing but a cursor.
 *
 * Keyed per call rather than per tool, because `find_context` is asked twice
 * and the two answers are separate things a session can lose. Set by a test
 * before it runs the hook, and cleared after.
 */
const behaviour: {
  failing: Set<string>
  emptyWithCursor: Set<string>
  /** Answers with a body of the wrong shape, which is not a failure `call` can see. */
  malformed: Set<string>
  /** Owed lists that come back with no rows and a way to reach some. */
  owedEmptyWithMore: Set<string>
} = {
  failing: new Set(),
  emptyWithCursor: new Set(),
  malformed: new Set(),
  owedEmptyWithMore: new Set(),
}

/** What a call is called, when `find_context` is two of them. */
const callKey = (tool: string, args: Record<string, unknown>) =>
  tool === 'find_context' ? `find_context:${((args.kinds as string[]) ?? []).join('+')}` : tool

const answer = (tool: string, args: Record<string, unknown>) => {
  const key = callKey(tool, args)
  if (behaviour.malformed.has(key)) {
    // A successful call whose body is not what the hook expects. `orient` gets
    // a list where an array was promised; `get_updates` gets no feed at all.
    return tool === 'orient'
      ? { orient: { ...ORIENT.orient, myTasks: { items: 'not a list', hasMore: false } } }
      : {}
  }
  if (behaviour.emptyWithCursor.has(key)) {
    return { findContext: { items: [], cursor: `!${key}-cursor` } }
  }
  if (tool === 'orient') {
    if (behaviour.owedEmptyWithMore.size === 0) return ORIENT
    const emptied = (name: string) =>
      behaviour.owedEmptyWithMore.has(name)
        ? { items: [], hasMore: true, cursor: `!${name}-only-a-cursor` }
        : { items: [], hasMore: false }
    return {
      orient: {
        identity: ORIENT.orient.identity,
        myTasks: emptied('myTasks'),
        agentQueue: emptied('agentQueue'),
        inbox: emptied('inbox'),
      },
    }
  }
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
const run = (mode: string, session = 'hook-output-test'): Promise<string> =>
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
    // A session of its own per case, because the hook keeps a cursor and a
    // cached label per session and a shared one would carry between them.
    child.stdin.end(JSON.stringify({ cwd: repo, session_id: session }))
  })

/** Runs one start with the workspace behaving as described, and puts it back. */
const runWith = async (
  session: string,
  set: (b: typeof behaviour) => void,
  mode = 'start',
): Promise<string> => {
  behaviour.failing = new Set()
  behaviour.emptyWithCursor = new Set()
  behaviour.malformed = new Set()
  behaviour.owedEmptyWithMore = new Set()
  set(behaviour)
  try {
    return await run(mode, session)
  } finally {
    behaviour.failing = new Set()
    behaviour.emptyWithCursor = new Set()
    behaviour.malformed = new Set()
    behaviour.owedEmptyWithMore = new Set()
  }
}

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
      // A tool error rather than a transport one: this is the shape a real
      // refusal takes, and the shape `call` reads a reason out of.
      const failed = behaviour.failing.has(callKey(tool, args))
      response.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: failed
            ? { content: [{ type: 'text', text: `${tool} is refusing today` }], isError: true }
            : { content: [{ type: 'text', text: JSON.stringify(answer(tool, args)) }] },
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

/**
 * The mistake all of these are: an answer nobody could read, printed as an
 * answer that was empty.
 *
 * `call` distinguishes the two and carries a reason, and every place that
 * dropped that told the session there was nothing here. What is at stake is not
 * tidiness — a session that starts in silence goes on to do the work again, or
 * to take a task somebody else is already holding.
 */
describe('what could not be read is not the same as what was not there', () => {
  it('says so when the owed lists could not be fetched', async () => {
    const text = await runWith('owed-failed', (b) => b.failing.add('orient'))

    expect(text).toContain('what is owed could not be read')
    expect(text).toContain('orient is refusing today')
    // And the rest of the session is still worth having.
    expect(text).toContain('already knows about')
  })

  it('says so when the findings on this anchor could not be fetched', async () => {
    const text = await runWith('notes-failed', (b) => b.failing.add('find_context:note'))

    expect(text).toContain('what is known about repo:example.com/acme/b could not be read')
    // The owed lists came back, and are still printed.
    expect(text).toContain('says is owed')
  })

  it('says so when the open tasks on this anchor could not be fetched', async () => {
    const text = await runWith('tasks-failed', (b) => b.failing.add('find_context:task'))

    expect(text).toContain('what is still open on repo:example.com/acme/b could not be read')
    expect(text).toContain('already knows about')
  })

  it('reports both find_context calls when both fail, rather than stopping at the first', async () => {
    // What is known and what is still owed are two questions. One of them
    // failing is not an answer to the other, and the first used to return early.
    const text = await runWith('both-failed', (b) => {
      b.failing.add('find_context:note')
      b.failing.add('find_context:task')
    })

    expect(text).toContain('what is known about')
    expect(text).toContain('what is still open on')
  })
})

/**
 * A page that matched nothing and still has more behind it.
 *
 * Ten superseded findings, or a page budget spent without a match, both come
 * back with no items *and* a cursor. So does the task call when every row it
 * found was already printed as owed. Hanging the continuation off the row count
 * threw all three away.
 */
describe('a cursor with no rows in front of it', () => {
  it('is printed for findings, with the heading that owns it', async () => {
    const text = await runWith('notes-empty', (b) => b.emptyWithCursor.add('find_context:note'))

    expect(text).toContain('already knows about repo:example.com/acme/b')
    expect(text).toContain('cursor: "!find_context:note-cursor"')
    // Nothing was listed, so there is nothing to be told to go and read.
    expect(text).not.toContain('Read any of these in full')
  })

  it('is printed for open tasks too', async () => {
    const text = await runWith('tasks-empty', (b) => b.emptyWithCursor.add('find_context:task'))

    expect(text).toContain('Still open on repo:example.com/acme/b')
    expect(text).toContain('cursor: "!find_context:task-cursor"')
  })
})

/**
 * The two places the same mistake could come back through, rather than at a
 * call site.
 *
 * One is an answer that arrived and was not the shape this expects — not a
 * failure `call` can see, so nothing below it reports one. The other is the
 * top-level catch, which is where anything nobody predicted ends up.
 */
describe('an answer that arrived and could not be used', () => {
  it('is reported rather than printed as an empty session', async () => {
    // A body of the wrong shape throws inside the rendering, and the catch
    // around each workspace used to swallow it and contribute nothing.
    const text = await runWith('malformed-orient', (b) => b.malformed.add('orient'))
    expect(text).toContain('this hook failed')
  })

  it('is reported when the change feed is missing from a successful call', async () => {
    const text = await runWith(
      'malformed-updates',
      (b) => b.malformed.add('get_updates'),
      'prompt',
    )
    expect(text).toContain('could not be read')
    expect(text).toContain('carried no feed')
  })
})

/**
 * The same rule, counted across every owed list rather than found again in one.
 *
 * There are three, and the condition — rows *or* a continuation — is about a
 * section rather than about which list it happens to be. The hook and the
 * server's own `initialize` both render these, so both are held to it, and the
 * two are tested apart: a fix that reached only one of them fails only one of
 * these files.
 */
describe.each([
  // The third column is how the rest is reached. Only the offer carries a
  // cursor — the other two continue through a different query, which is why
  // this is asserted per list rather than as "a cursor appears somewhere".
  ['myTasks', 'Addressed to you', 'list_tasks({mine: true'],
  ['agentQueue', 'Offered to agents', '!agentQueue-only-a-cursor'],
  ['inbox', 'Waiting to be sorted', 'list_tasks({status: "inbox"})'],
])('an owed list with no rows and more behind it (%s)', (list, heading, reach) => {
  it('prints the heading and the way to reach the rest', async () => {
    const text = await runWith(`owed-empty-${list}`, (b) => b.owedEmptyWithMore.add(list))

    expect(text).toContain(heading)
    expect(text).toContain(reach)
  })

  it('leaves the other two out, since they have neither', async () => {
    const text = await runWith(`owed-empty-only-${list}`, (b) => b.owedEmptyWithMore.add(list))

    for (const [other, otherHeading] of [
      ['myTasks', 'Addressed to you'],
      ['agentQueue', 'Offered to agents'],
      ['inbox', 'Waiting to be sorted'],
    ]) {
      if (other === list) continue
      expect(text).not.toContain(otherHeading)
    }
  })
})

import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Mocked so that what a tool sends can be asked without a live endpoint.
 *
 * Which field a call lands on, and what it is told, is decided in the tool's
 * handler, and the only evidence of the decision is the document and the
 * variables it hands to AppSync — so the assertions are made there.
 */
const { callAppSync } = vi.hoisted(() => ({ callAppSync: vi.fn() }))
vi.mock('./appsync', () => ({ callAppSync }))

const { LISTS, MCP_DOCUMENTS, seedPagesQuery, toolByName, tools } = await import('./tools')
const { PAGE_FIELDS_CARRYING_LATELY, carriesLately } = await import('../../shared/decisions')
const { DERIVED_LISTS, PAGE_FIELDS } = await import('../objects/page-resolvers')

const { MAX_COMMENT_BYTES } = await import('../../shared/constants')
const { SEED_SETS } = await import('../../shared/seeds')
const { STARTER_ROLES } = await import('./starter')

const ctx = { actorId: 'member-1', agent: 'test' }

/** One call each tool can make that the resolver would accept, by name. */
const CALLS: Record<string, Record<string, unknown>> = {
  read_page: { title: 'Home' },
  write_page: { title: 'a new page', content: 'body' },
  comment_on_page: { issueNumber: 12, body: 'progress' },
  set_page_status: { issueNumber: 12, status: 'inactive' },
  mark_page_useful: { title: 'Design notes' },
  set_comment_status: { pageId: 'p-1', commentSks: ['c-1'], status: 'inactive' },
  delete_page: { pageId: 'p-1', expectedRevisionId: 'r-1' },
  redact_page_history: { pageId: 'p-1', revisionIds: ['r-1'], commentSks: ['c-1'] },
  page_history: { pageId: 'p-1' },
  list_pages: { list: 'open_issues' },
  pages_linking: { keyword: 'repo:github.com/acme/b' },
  list_keywords: {},
  get_updates: { since: '!cursor' },
  survey_wiki: {},
  upload_file: { pageId: 'p-1', name: 'shot.png', contentType: 'image/png', sizeBytes: 10 },
  file_url: { fileId: '00000000-0000-4000-8000-000000000000' },
  purge_file: { fileId: '00000000-0000-4000-8000-000000000000' },
  purge_page: { pageId: 'p-1' },
  about_workspace: {},
}

/**
 * Tools answered inside the function, from text bundled with it, with no field
 * of the data API (#270): nothing to send, nothing to grant, nothing written.
 */
const LOCAL = ['starter_pages']

/**
 * Which field each tool is (#127 §1). `seedPages` is not one: `initialize` calls it.
 * `about_workspace` (#216) is the one that is not a page field: it reads the workspace's identity.
 */
const FIELD: Record<string, string> = {
  read_page: 'readPage',
  write_page: 'writePage',
  comment_on_page: 'commentOnPage',
  set_page_status: 'setPageStatus',
  mark_page_useful: 'markPageUseful',
  set_comment_status: 'setCommentStatus',
  delete_page: 'deletePage',
  redact_page_history: 'redactPageHistory',
  page_history: 'pageHistory',
  list_pages: 'listDerivedPages',
  pages_linking: 'pagesLinking',
  list_keywords: 'listKeywords',
  get_updates: 'listPageChanges',
  upload_file: 'requestFileUpload',
  file_url: 'fileUrl',
  purge_file: 'purgePageFile',
  purge_page: 'purgePage',
  survey_wiki: 'surveyWiki',
  about_workspace: 'readWorkspaceIdentity',
}

const sent = async (name: string, askForLately?: boolean) => {
  callAppSync.mockClear()
  callAppSync.mockResolvedValue({})
  await toolByName.get(name)!.handler(CALLS[name]!, ctx, 0, askForLately)
  return callAppSync.mock.calls[0] as [string, Record<string, unknown>]
}

beforeEach(() => {
  callAppSync.mockReset()
})

describe('the tools an agent is offered', () => {
  it('are the thirteen page tools, the three file tools, survey_wiki, about_workspace and starter_pages, and nothing else', () => {
    // The old tools and these are never offered side by side (Requirements R1):
    // two ways to write the same thing is how half of it ends up in each.
    expect(tools.map((tool) => tool.name).sort()).toEqual([...Object.keys(FIELD), ...LOCAL].sort())
  })

  it('cover the page fields exposed to agents', () => {
    expect(Object.values(FIELD).filter((field) => field !== 'readWorkspaceIdentity').sort()).toEqual(
      PAGE_FIELDS.filter((field) => field !== 'seedPages' && field !== 'countOpenIssueKeywords').sort(),
    )
    expect(seedPagesQuery).toContain('seedPages(')
  })

  it.each(Object.entries(FIELD))('%s sends %s', async (name, field) => {
    const [document] = await sent(name)
    expect(document).toContain(`${field}(`)
  })

  it.each([
    ['read_page', true],
    ['page_history', true],
    ['list_pages', true],
    ['pages_linking', true],
    ['list_keywords', true],
    ['get_updates', true],
    ['file_url', true],
    ['about_workspace', true],
    ['upload_file', false],
    ['write_page', false],
    ['comment_on_page', false],
    ['set_page_status', false],
    ['mark_page_useful', false],
    ['set_comment_status', false],
    ['delete_page', false],
    ['redact_page_history', false],
    ['purge_file', false],
    ['purge_page', false],
  ])('%s is read-only: %s', (name, readOnly) => {
    expect(toolByName.get(name)!.readOnly).toBe(readOnly)
  })

  /**
   * What a read-only key may call (#322), kept apart from the hint. Every tool
   * hinted read-only is one such a key may call — none of their fields writes
   * content, and the one that could finalize an upload (`file_url`) is told
   * the key is read-only — and every other is refused before it runs.
   */
  it.each(tools.map((tool) => [tool.name, tool] as const))('%s says what a read-only key may do with it', (_name, tool) => {
    expect(tool.keyAccess).toBe(tool.readOnly ? 'read' : 'write')
  })

  it.each(Object.keys(FIELD))('%s says who is asking, and a write says which agent', async (name) => {
    const [, variables] = await sent(name)
    expect(variables.actorId).toBe('member-1')
    if (!toolByName.get(name)!.readOnly) expect(variables.agent).toBe('test')
  })

  /**
   * Every argument the schema offers is one the document declares.
   *
   * A variable the operation does not declare is dropped without a word — the
   * agent passes it, the resolver never sees it, and the call does something
   * other than what was asked. Held over every tool rather than the ones
   * somebody remembered.
   */
  it.each(tools.filter((tool) => !LOCAL.includes(tool.name)).map((tool) => [tool.name, tool] as const))('%s declares every argument it offers', (_name, tool) => {
    const document = MCP_DOCUMENTS[FIELD[tool.name]!]!
    const properties = Object.keys((tool.inputSchema as { properties: Record<string, unknown> }).properties)
    for (const property of properties) expect(document).toContain(`$${property}:`)
  })
})

/**
 * `file_url` is hinted read-only and its field marks a pending file ready
 * (#163). A read-only key reads files and does not finalize uploads (#322).
 */
describe('file_url and the key it is called with', () => {
  const variablesFor = async (args: Record<string, unknown>, readOnlyKey?: boolean) => {
    callAppSync.mockClear()
    callAppSync.mockResolvedValue({})
    await toolByName.get('file_url')!.handler(args, ctx, 0, undefined, undefined, readOnlyKey)
    return callAppSync.mock.calls[0]![1] as Record<string, unknown>
  }

  it('asks the field not to confirm an upload for a read-only key', async () => {
    expect(await variablesFor(CALLS.file_url!, true)).toMatchObject({ confirmUpload: false })
  })

  it('sends nothing about it for any other key, so the field behaves as it always has', async () => {
    expect(await variablesFor(CALLS.file_url!, false)).not.toHaveProperty('confirmUpload')
    expect(await variablesFor(CALLS.file_url!)).not.toHaveProperty('confirmUpload')
  })

  it('takes no confirmUpload from the agent, either way', async () => {
    expect(await variablesFor({ ...CALLS.file_url, confirmUpload: true }, true)).toMatchObject({ confirmUpload: false })
    expect(await variablesFor({ ...CALLS.file_url, confirmUpload: false }, false)).not.toHaveProperty('confirmUpload')
    expect(MCP_DOCUMENTS.fileUrl).toContain('confirmUpload: $confirmUpload')
  })
})

/**
 * How a page is named.
 *
 * Exactly one of `pageId`, `title` or `issueNumber`, and the schema cannot say
 * "exactly one" without a top-level `oneOf`, which several clients refuse. So
 * it offers all three, requires none, and the description says the rule the
 * resolver enforces.
 */
describe('naming a page', () => {
  const naming = [
    'read_page',
    'comment_on_page',
    'set_page_status',
    'mark_page_useful',
    'set_comment_status',
    'delete_page',
    'page_history',
    'upload_file',
  ]

  it.each(naming)('%s offers all three names and requires none of them', (name) => {
    const schema = toolByName.get(name)!.inputSchema as { properties: Record<string, unknown>; required?: string[] }
    for (const ref of ['pageId', 'title', 'issueNumber']) {
      expect(schema.properties).toHaveProperty(ref)
      expect(schema.required ?? []).not.toContain(ref)
    }
    expect(JSON.stringify(schema)).not.toContain('oneOf')
  })

  it.each(naming)('%s says it takes exactly one of them', (name) => {
    expect(toolByName.get(name)!.description).toContain('exactly one of pageId, title (a document) or issueNumber')
  })

  it('names an edit by pageId or issueNumber, and title is always the title it will have', () => {
    const schema = toolByName.get('write_page')!.inputSchema as { properties: Record<string, unknown> }
    expect(schema.properties).toHaveProperty('pageId')
    expect(schema.properties).toHaveProperty('issueNumber')
    expect(toolByName.get('write_page')!.description).toContain('title is always the title the page will have')
  })

  it('takes a format, markdown or svg, and shows a drawing to copy (#339)', () => {
    const schema = toolByName.get('write_page')!.inputSchema as { properties: Record<string, { enum?: unknown }> }
    expect(schema.properties.format?.enum).toEqual(['markdown', 'svg'])
    expect(toolByName.get('write_page')!.description).toContain('<desc>[[')
  })
})

/**
 * A summary of the write, posted beside it (#131).
 *
 * Offered on write_page itself rather than in the rules, whose budget has no
 * room for it: the description is read at the moment the write is made, which
 * is the moment the summary is.
 */
describe('a comment carried by write_page', () => {
  const schema = () =>
    toolByName.get('write_page')!.inputSchema as {
      properties: Record<string, { type?: string; description?: string }>
      required?: string[]
    }

  it('is an optional string, held to the limit a comment has anywhere', () => {
    expect(schema().properties.comment?.type).toBe('string')
    expect(schema().required ?? []).not.toContain('comment')
    expect(schema().properties.comment?.description).toContain(String(MAX_COMMENT_BYTES))
  })

  it('is said in the description, with what to write in it and that empty posts nothing', () => {
    expect(toolByName.get('write_page')!.description).toContain(
      'With comment, the same write posts it as a comment on the page — say what changed and why; it is' +
        ' left out when empty.',
    )
  })

  it('reaches the resolver, and the answer names the comment it posted', async () => {
    callAppSync.mockClear()
    callAppSync.mockResolvedValue({})
    await toolByName.get('write_page')!.handler({ title: 'a page', content: 'b', comment: 'why' }, ctx, 0)
    const [document, variables] = callAppSync.mock.calls[0] as [string, Record<string, unknown>]
    expect(variables.comment).toBe('why')
    expect(document).toContain('comment: $comment')
    expect(document).toMatch(/created commentId commentSk/)
  })

  it('is read back with the revision it was posted with, from read_page and page_history', () => {
    expect(MCP_DOCUMENTS.readPage).toMatch(/activeComments \{[^}]*postedWithRevisionId/)
    expect(MCP_DOCUMENTS.pageHistory).toContain('postedWithRevisionId')
  })
})

/**
 * The news, and the two lists that have to agree about it.
 *
 * An answer carries the block only if its document asked for it, and the
 * resolver's list of which fields assemble one lives in `decisions.ts`. A
 * document that asks where the resolver sends nothing is harmless; one that
 * does not ask where it does is four reads for nobody.
 */
describe('the documents ask for the news exactly where the resolver sends it', () => {
  const asks = (document: string) => /\blately\s*\{/.test(document)

  it('has a document recorded for every field that carries it', () => {
    for (const field of PAGE_FIELDS_CARRYING_LATELY) expect(Object.keys(MCP_DOCUMENTS)).toContain(field)
  })

  for (const [field, document] of Object.entries(MCP_DOCUMENTS)) {
    it(`${field} ${carriesLately(field) ? 'asks for it' : 'does not ask for it'}`, () => {
      expect(asks(document)).toBe(carriesLately(field))
    })
  }

  it('asks for the pageId on every row, which is what opens one', () => {
    for (const field of PAGE_FIELDS_CARRYING_LATELY) {
      const rows = /recent\s*\{([^{}]*)\}/.exec(MCP_DOCUMENTS[field]!)?.[1] ?? ''
      expect(rows).toContain('pageId')
    }
  })

  it('asks for the line that says what to do with a row, and for the keywords in use', () => {
    for (const field of PAGE_FIELDS_CARRYING_LATELY) {
      expect(MCP_DOCUMENTS[field]).toContain('readWith')
      expect(MCP_DOCUMENTS[field]).toMatch(/vocabulary\s*\{\s*keyword count\s*\}/)
    }
  })

  /**
   * And every one of them can say there is no time for it. AppSync refuses a
   * variable an operation does not declare, so a document without it would be
   * a write refused outright rather than a block quietly assembled.
   */
  it('declares the argument the batch says no in', () => {
    for (const field of PAGE_FIELDS_CARRYING_LATELY) {
      expect(MCP_DOCUMENTS[field]).toContain('$withLately: Boolean')
      expect(MCP_DOCUMENTS[field]).toContain('withLately: $withLately')
    }
  })

  it('declares it nowhere else, since nothing else answers with the block', () => {
    for (const [field, document] of Object.entries(MCP_DOCUMENTS)) {
      if (carriesLately(field)) continue
      expect(document).not.toContain('withLately')
    }
  })
})

/** The same, said in the names an agent actually types. */
describe('which tools an agent sees it on', () => {
  const carrying = ['write_page', 'comment_on_page', 'set_page_status', 'set_comment_status', 'pages_linking']
  const notCarrying = Object.keys(FIELD).filter((name) => !carrying.includes(name))

  it.each(carrying)('%s carries it', async (name) => {
    const [document] = await sent(name)
    expect(document).toContain('lately {')
  })

  it.each(notCarrying)('%s does not', async (name) => {
    const [document] = await sent(name)
    expect(document).not.toContain('lately {')
  })

  /**
   * And every one of them sends the document without it when told there is no
   * time — in the variables, because that is what reaches the resolver. The
   * document is unchanged: this says "no time", not "ask for less".
   */
  it.each(carrying)('%s says so in an argument when there is no time', async (name) => {
    const [document, variables] = await sent(name, false)
    expect(variables.withLately).toBe(false)
    expect(document).toContain('lately {')
  })

  it.each(carrying)('%s sends nothing at all when there is no reason to hurry', async (name) => {
    // Absent rather than `true`: only an explicit false declines, and sending
    // nothing keeps every caller that has not been taught about this served.
    const [, variables] = await sent(name, true)
    expect(variables).not.toHaveProperty('withLately')
  })
})

describe('list_pages offers the lists the resolver keeps', () => {
  it('names the same four, so the enum cannot offer one the resolver refuses', () => {
    expect([...LISTS]).toEqual([...DERIVED_LISTS])
    const schema = toolByName.get('list_pages')!.inputSchema as { properties: { list: { enum: string[] } } }
    expect(schema.properties.list.enum).toEqual([...DERIVED_LISTS])
  })
})

/**
 * What each description has to say (#127 §1).
 *
 * The description is all an agent has to go on — it never sees the resolver —
 * so the parts of the work that belong to one tool are said there, where they
 * are read in the moment the tool is about to be called.
 */
describe('what each tool tells an agent', () => {
  it.each([
    [
      'read_page',
      [
        'revisionId',
        'commentsCursor',
        'page_history',
        'currentRevisionId',
        'filesCursor: pass it back to read the files after the last one returned',
        'status pending',
        "another page's is refused as invalid:",
      ],
    ],
    ['write_page', ['expectedRevisionId', 'Read it with read_page first', 'nameTaken:', 'resolvesComments', 'into its body', '[[keyword]]']],
    ['comment_on_page', ['never conflict', 'closes the page (inactive) or reopens it (active)']],
    ['set_page_status', ['without a comment', 'set_comment_status']],
    [
      'mark_page_useful',
      ['useful to the work at hand', 'active list of list_pages', 'its updatedAt or its status', 'reading a page or finding it does not do this'],
    ],
    ['set_comment_status', ['not of the page', 'back to active', 'page_history']],
    ['delete_page', ['page_history', 'read_page with a revisionId']],
    [
      'redact_page_history',
      [
        'active administrator of this workspace only',
        'forbidden:',
        'API key that is no longer valid',
        'Past revisions only',
        'edit the page first with write_page',
        'An event, a status change, is refused too',
        'at most 25 together',
        'alreadyRedacted',
        'cannot be undone in the app',
        'exports or point-in-time backups made before, logs, copies anyone has taken elsewhere',
        'or files',
        'redactedAt and redactedByActorId',
      ],
    ],
    ['page_history', ['one list in time order', 'read_page', 'hidden ones included']],
    [
      'list_pages',
      [
        'open_issues',
        'closed_issues',
        'active (the active documents, most recently active first',
        'mark_page_useful',
        'ordered by updates',
        'recent',
        'ancient',
        'longest',
        'prefix',
        'contains',
        'short or empty and still carry a cursor',
        'since',
      ],
    ],
    ['pages_linking', ['before work starts', 'repo:github.com/<owner>/<name>', 'cursor']],
    ['list_keywords', ['vocabulary', 'wanted']],
    ['about_workspace', ['whole identity', 'what the server does', 'AGENTS.md block', 'shortened', 'writes nothing', 'read_page({title: "Home"})']],
    ['get_updates', ['since', 'deleted: true', 'list_pages({list: "recent", limit: 1})']],
    [
      'upload_file',
      [
        'HTTP PUT to uploadUrl',
        'Content-Type, Content-Length and If-None-Match: *',
        "curl --fail -X PUT -H 'Content-Type: <contentType>'",
        '15 minutes',
        'never store it, paste it into a page or a comment, or log it',
        '[label](alayashiki-file:<fileId>)',
        '![alt](alayashiki-file:<fileId>)',
        'Only an administrator can purge a file, one at a time',
        'never upload a secret',
        'a file whose bytes were never uploaded is not carried',
        'file_url',
      ],
    ],
    [
      'file_url',
      [
        '5 minutes',
        'attachment',
        'notFound:',
        'invalid:',
        'gone:',
        'one an administrator purged',
        'never store it, paste it into a page or a comment, or log it',
        '[label](alayashiki-file:<fileId>)',
        '![alt](alayashiki-file:<fileId>)',
      ],
    ],
    [
      'purge_file',
      [
        'active administrator of this workspace only',
        'forbidden:',
        'API key that is no longer valid',
        'deleted by its version id',
        'empty placeholder',
        'URL issued before the purge began or by a file_url request already under way when it began',
        '(one lasts 5 minutes, and fetches the bytes until the placeholder replaces them)',
        'a file_url request made after that is refused',
        'copies already downloaded, archives already exported',
        'point-in-time backups',
        'administers the AWS account',
        'when AWS physically erases deleted data',
        'While an export or an import holds the workspace it is refused',
        'a deleted page is purged whole, files and all, with purge_page',
        'send the same call again',
      ],
    ],
    [
      'purge_page',
      [
        'active administrator of this workspace only',
        'forbidden:',
        'API key that is no longer valid',
        'Only a page already deleted',
        'delete it first with delete_page',
        'every file on it its bytes',
        'keywordsKept',
        'linkedFrom names up to 25 pages',
        'read_page and page_history refuse the page as gone:',
        'archives already exported',
        'one imported puts everything back, so delete old archives',
        'point-in-time backups of the tables (up to 35 days)',
        'logs already written',
        'plain-text mentions in other pages',
        'It cannot be undone',
        'While an export or an import holds the workspace it is refused',
        'send the same call again',
      ],
    ],
  ])('%s says what it is for', (name, phrases) => {
    const description = toolByName.get(name)!.description
    for (const phrase of phrases) expect(description).toContain(phrase)
  })

  it('never puts a real URL into a description, only placeholders', () => {
    for (const tool of tools) expect(tool.description).not.toMatch(/https?:\/\//)
  })

  it('read_page lists the page\'s files, and never a URL for them', () => {
    expect(MCP_DOCUMENTS.readPage).toMatch(/files \{[^}]*fileId[^}]*status[^}]*\}/)
    expect(MCP_DOCUMENTS.readPage).toContain('filesCursor: $filesCursor')
    expect(MCP_DOCUMENTS.readPage).toMatch(/\}\s*filesCursor\s/)
    expect(MCP_DOCUMENTS.readPage).not.toContain('moreFiles')
    expect(/files \{([^}]*)\}/.exec(MCP_DOCUMENTS.readPage!)![1]).not.toMatch(/url/i)
  })

  it('tells every tool\'s reader how a refusal reads', () => {
    for (const tool of tools) expect(tool.description).toContain('the word before the colon')
  })
})

/**
 * A bare `#12` is indexed as this wiki's issue 12, and records of work kept
 * elsewhere were writing "PR #152" for GitHub's numbers — which filed them
 * under whatever issue here had that number (#170). write_page is where the
 * writer is when it matters, so it says how to write another tracker's number,
 * and every way it offers has to be one the index really leaves alone.
 */
describe('another tracker’s number, as write_page tells it', () => {
  it('is told: a bare #12 links this wiki’s issue, and how to write one from elsewhere', () => {
    const description = toolByName.get('write_page')!.description
    expect(description).toContain("A bare #12 is a link too, to this wiki's issue 12")
    expect(description).toContain('owner/repo#12')
  })

  it('is true: each way it offers links nothing, and the bare number does', async () => {
    const { extractKeywords } = await import('../../shared/wikitext')
    expect(extractKeywords('reviewed PR #152')).toEqual(['#152'])
    expect(
      extractKeywords(
        'reviewed heavymoons/alayashiki#152, https://github.com/heavymoons/alayashiki/pull/152 and `#152`',
      ),
    ).toEqual([])
  })
})

/**
 * A link written in a comment is not indexed — pages_linking reads what the
 * current bodies link — and in real use a comment on one issue said "#4 にまとめて"
 * while #4's backlinks stayed empty (#170). comment_on_page is where the
 * writer is when it matters, so it says so.
 */
describe('a link in a comment, as comment_on_page tells it', () => {
  it('is told: a comment links nothing, and a link to be found by goes in the body', () => {
    const description = toolByName.get('comment_on_page')!.description
    expect(description).toContain('A comment links nothing')
    expect(description).toContain('goes in the body')
  })
})

/**
 * Comments past the body (#176): the count and the suggestion are asked for
 * in the documents the tools send, and said in the descriptions an agent reads.
 */
describe('comments since the body, as read_page and comment_on_page carry them', () => {
  it('is asked for in both documents', () => {
    expect(MCP_DOCUMENTS.readPage).toContain('commentsSinceBody')
    expect(MCP_DOCUMENTS.commentOnPage).toMatch(/commentsSinceBody fold/)
  })

  it('is said in both descriptions', () => {
    expect(toolByName.get('read_page')!.description).toContain('commentsSinceBody counts the active comments')
    expect(toolByName.get('comment_on_page')!.description).toContain('says so in fold')
  })
})

/** Where a new document might belong (#179): asked for, and said where the writer reads. */
describe('placement, as write_page carries it', () => {
  it('is asked for in the document and said in the description', () => {
    expect(MCP_DOCUMENTS.writePage).toMatch(/commentsNotHidden \{ commentSk reason \} placement/)
    expect(toolByName.get('write_page')!.description).toContain("A new document's answer carries placement")
    expect(toolByName.get('write_page')!.description).toContain('not a full or exact count')
  })
})


/** survey_wiki (#181): read only, said as observations with no verdict. */
describe('survey_wiki', () => {
  it('is read only, takes only an optional cursor, and says it gives no score and writes nothing', () => {
    const tool = toolByName.get('survey_wiki')!
    expect(tool.readOnly).toBe(true)
    expect(tool.inputSchema).toEqual({
      type: 'object',
      properties: { pastBodyCursor: { type: 'string', description: expect.any(String) } },
    })
    expect(tool.description).toContain('It gives no score and no verdict, and writes nothing')
    // outOf too: an indicator that counts some of what it read says how many it read (#170).
    expect(MCP_DOCUMENTS.surveyWiki).toMatch(/indicators \{ name value complete approximate outOf scope basis/)
    expect(MCP_DOCUMENTS.surveyWiki).toContain('note cursor }')
    expect(MCP_DOCUMENTS.surveyWiki).toContain('surveyWiki(actorId: $actorId, pastBodyCursor: $pastBodyCursor)')
    expect(MCP_DOCUMENTS.surveyWiki).toContain('notMeasured { name why }')
    expect(tool.description).toContain('pass it back as pastBodyCursor')
  })
})

/** list_pages' unlinked (#183): offered, sent, and described as what it is. */
describe('list_pages unlinked', () => {
  it('is one of the lists, asks for scanned, and says how its pages and cursor behave', () => {
    expect(LISTS).toContain('unlinked')
    expect(MCP_DOCUMENTS.listDerivedPages).toMatch(/since\s+scanned/)
    const description = toolByName.get('list_pages')!.description
    expect(description).toContain('unlinked (candidates among the active documents no page links')
    expect(description).toContain('Not a full list')
    expect(description).toContain('a page can be short or empty and still carry a cursor')
    expect(description).toContain('a link made a moment ago may not show yet')
  })
})

/** list_pages narrowed by a keyword (#336): offered, sent, and described. */
describe('list_pages by keyword', () => {
  it('takes keyword and includeDescendants, sends both, and says what they narrow', () => {
    const properties = (toolByName.get('list_pages')!.inputSchema as { properties: Record<string, unknown> }).properties
    expect(properties).toHaveProperty('keyword')
    expect(properties).toHaveProperty('includeDescendants')
    expect(MCP_DOCUMENTS.listDerivedPages).toMatch(/keyword: \$keyword,\s+includeDescendants: \$includeDescendants/)
    const description = toolByName.get('list_pages')!.description
    expect(description).toContain('keyword narrows open_issues and closed_issues')
    expect(description).toContain('good only for the same list and keyword')
  })
})

/**
 * starter_pages (#270): the sample pages a new workspace starts with, read
 * from the bundled seed sets without asking the data API for anything, and
 * never mistaken for this workspace's rules.
 */
describe('starter_pages', () => {
  const tool = () => toolByName.get('starter_pages')!
  const call = (args: Record<string, unknown>) => tool().handler(args, ctx, 0) as Promise<Record<string, unknown>>

  it('is read only, takes an optional lang and title, and says the sample yields to this workspace and changes nothing', () => {
    expect(tool().readOnly).toBe(true)
    expect(Object.keys((tool().inputSchema as { properties: object }).properties).sort()).toEqual(['lang', 'title'])
    expect(tool().inputSchema).not.toHaveProperty('required')
    for (const phrase of [
      'an adaptable example, not this workspace\'s rules',
      'This workspace\'s own Home and pages take precedence',
      'edit only what they agree to',
      'against the revision you read',
      'Nothing here changes any page',
      'seeding never writes over one',
      'no bodies',
    ]) {
      expect(tool().description).toContain(phrase)
    }
  })

  it('is found from survey_wiki', () => {
    expect(toolByName.get('survey_wiki')!.description).toContain('starter_pages')
  })

  it('lists both sets, titles and a line each, with no body and nothing sent', async () => {
    const answer = (await call({})) as { note: string; sets: { lang: string; pages: Record<string, unknown>[] }[] }
    expect(callAppSync).not.toHaveBeenCalled()
    expect(answer.note).toContain('take precedence')
    expect(answer.note).toContain('Nothing here changes any page')
    expect(answer.sets.map((set) => set.lang)).toEqual(['en', 'ja'])
    for (const set of answer.sets) {
      const seeds = SEED_SETS[set.lang as 'en' | 'ja']
      expect(set.pages.map((page) => page.title)).toEqual(seeds.map((page) => page.title))
      for (const page of set.pages) {
        expect(Object.keys(page).sort()).toEqual(['about', 'bytes', 'title'])
        expect(String(page.about).length).toBeGreaterThan(0)
      }
    }
    // No body anywhere in it, not even Home's first line.
    const text = JSON.stringify(answer)
    for (const set of Object.values(SEED_SETS)) for (const page of set) expect(text).not.toContain(page.content.split('\n')[0]!)
  })

  it('lists one set when lang names it', async () => {
    const answer = (await call({ lang: 'ja' })) as { sets: { lang: string }[] }
    expect(answer.sets.map((set) => set.lang)).toEqual(['ja'])
  })

  it.each(['en', 'ja'] as const)('returns exactly the %s seed body for each title', async (lang) => {
    for (const page of SEED_SETS[lang]) {
      const answer = await call({ lang, title: page.title })
      expect(answer).toMatchObject({ lang, title: page.title, content: page.content })
      expect(answer.note).toContain('take precedence')
    }
    expect(callAppSync).not.toHaveBeenCalled()
  })

  it('finds a title in the set it belongs to when no lang is named, English where both have it', async () => {
    expect(await call({ title: '目次の育て方' })).toMatchObject({ lang: 'ja', content: SEED_SETS.ja[5]!.content })
    expect(await call({ title: 'growing the contents' })).toMatchObject({ lang: 'en', title: 'Growing the contents' })
    expect(await call({ title: 'Home' })).toMatchObject({ lang: 'en', content: SEED_SETS.en[0]!.content })
  })

  it('refuses a title no set has, or one not in the set named, as notFound:', async () => {
    await expect(call({ title: 'Our own page' })).rejects.toThrow(/^notFound: /)
    await expect(call({ lang: 'en', title: '目次の育て方' })).rejects.toThrow(/^notFound: .* in en;/)
  })

  it('refuses a language there is no set for, or a title that is not one, as invalid:', async () => {
    await expect(call({ lang: 'fr' })).rejects.toThrow(/^invalid: /)
    await expect(call({ title: 12 })).rejects.toThrow(/^invalid: /)
    await expect(call({ title: '  ' })).rejects.toThrow(/^invalid: /)
  })

  it('has a line for every page of every set', () => {
    for (const set of Object.values(SEED_SETS)) expect(STARTER_ROLES).toHaveLength(set.length)
  })
})

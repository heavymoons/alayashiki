import { GetCommand, QueryCommand } from '@aws-sdk/lib-dynamodb'
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { readPage } from './page-reads'

/**
 * Opening a page whose revision cannot be read.
 *
 * The page row names its current revision; the revision is a second read. If
 * that read comes back empty — an eventually consistent read that has not seen
 * the revision yet, or a revision that is simply not there — the page must not
 * open as an empty body under that revision's id, because an edit against it
 * would pass the compare-and-swap and write the emptiness back (#118 §8-13).
 * DynamoDB Local answers every read consistently, so the miss is injected here.
 */
beforeAll(() => {
  for (const variable of ['PAGE_TABLE', 'PAGE_REVISION_TABLE', 'COMMENT_TABLE']) {
    process.env[variable] = `${variable}-unit`
  }
})

afterEach(() => {
  vi.restoreAllMocks()
})

/** A client that has the page, has no revision, and records what it was asked. */
const missingRevision = () => {
  const asked: unknown[] = []
  const client = {
    send: async (command: unknown) => {
      asked.push(command)
      if (command instanceof GetCommand && command.input.TableName === 'PAGE_TABLE-unit') {
        return { Item: { workspaceId: 'w', pageId: 'page-1', currentRevisionId: 'rev-9' } }
      }
      if (command instanceof GetCommand) return {}
      if (command instanceof QueryCommand) return { Items: [] }
      throw new Error('unexpected command')
    },
  } as unknown as DynamoDBDocumentClient
  return { client, asked }
}

describe('opening a page', () => {
  it('reads the revision strongly, as it reads the page', async () => {
    const { client, asked } = missingRevision()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await readPage(client, 'page-1').catch(() => undefined)
    const revisionRead = asked.find(
      (command) => command instanceof GetCommand && command.input.TableName === 'PAGE_REVISION_TABLE-unit',
    ) as GetCommand
    expect(revisionRead.input.ConsistentRead).toBe(true)
  })

  it('refuses, and says so, rather than open a missing revision as an empty body', async () => {
    const { client } = missingRevision()
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    await expect(readPage(client, 'page-1')).rejects.toThrow(/rev-9/)
    expect(logged).toHaveBeenCalledTimes(1)
    expect(JSON.parse(String(logged.mock.calls[0]![0]))).toEqual({
      event: 'page.revision_missing',
      pageId: 'page-1',
      revisionId: 'rev-9',
    })
  })
})

/**
 * Every data API field the MCP function sends, by type (#140).
 *
 * The schema grants the function `query` and `mutate` as kinds
 * (`allow.resource(mcp)`), which Amplify turns into `appsync:GraphQL` on all of
 * `Query` and `Mutation`. The resolvers take `actorId` from an IAM caller as
 * given, so that grant would let the function act as any member on any field —
 * administrators' included. `backend.ts` denies its role every field but these,
 * so what it can reach is what it sends, and nothing a new field adds.
 *
 * One list, held to the documents in `tools.ts` by `operations.test.ts`: a field
 * sent and not listed here is refused by IAM, and the test fails first.
 */
export const MCP_OPERATIONS = {
  Query: [
    'fileUrl',
    'listDerivedPages',
    'listKeywords',
    'listPageChanges',
    'pageHistory',
    'pagesLinking',
    'readComments',
    'readPage',
    'readWorkspaceIdentity',
    'surveyWiki',
  ],
  Mutation: [
    'commentOnPage',
    'deletePage',
    'markPageUseful',
    'purgePage',
    'purgePageFile',
    'redactPageHistory',
    'requestFileUpload',
    'seedPages',
    'setCommentStatus',
    'setPageStatus',
    'writePage',
  ],
} as const

/**
 * The `ApiKey` attributes the MCP function may name in an `UpdateItem`: the
 * key, the usage stamp and the rate limiter's two. `backend.ts` grants the
 * update on these alone, and `operations.test.ts` holds the list to what the
 * handler's updates name.
 */
export const MCP_API_KEY_ATTRIBUTES = ['tokenHash', 'lastUsedAt', 'rateWindow', 'rateCount'] as const

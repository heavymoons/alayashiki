import { defineBackend } from '@aws-amplify/backend'
import { Duration, Stack } from 'aws-cdk-lib'
import { Alarm, ComparisonOperator, TreatMissingData } from 'aws-cdk-lib/aws-cloudwatch'
import { SnsAction } from 'aws-cdk-lib/aws-cloudwatch-actions'
import { AnyPrincipal, Effect, PolicyStatement } from 'aws-cdk-lib/aws-iam'
import { FunctionUrlAuthType } from 'aws-cdk-lib/aws-lambda'
import type { IFunction } from 'aws-cdk-lib/aws-lambda'
import { FilterPattern, MetricFilter } from 'aws-cdk-lib/aws-logs'
import type { ILogGroup } from 'aws-cdk-lib/aws-logs'
import { Topic } from 'aws-cdk-lib/aws-sns'
import { EmailSubscription } from 'aws-cdk-lib/aws-sns-subscriptions'

import { auth } from './auth/resource'
import { ACTIVE_ORDER_FILLED, ACTIVE_ORDER_PLACE, KEYWORD_RECOUNT_PLACE } from './shared/constants'
import { alarmEmail, relyingPartyId } from './shared/deployment'
import { lifecycleRules } from './shared/lifecycle'
import { data } from './data/resource'
import { apiKeys } from './functions/api-keys/resource'
import { bookmarks } from './functions/bookmarks/resource'
import { bootstrap } from './functions/bootstrap/resource'
import { exportWorkspace } from './functions/export/resource'
import { importWorkspace } from './functions/import/resource'
import { mcp } from './functions/mcp/resource'
import { MCP_API_KEY_ATTRIBUTES, MCP_OPERATIONS } from './functions/mcp/operations'
import { members } from './functions/members/resource'
import { reconcile } from './functions/reconcile/resource'
import { storage } from './storage/resource'
import { objects } from './functions/objects/resource'
import { preferences } from './functions/preferences/resource'
import { viewer } from './functions/viewer/resource'
import { webhookDelivery } from './functions/webhook-delivery/resource'
import { webhooks } from './functions/webhooks/resource'
import { WEBHOOK_LISTED_ATTRIBUTES, WEBHOOK_TOGGLED_ATTRIBUTES } from './shared/webhooks'
import { workspace } from './functions/workspace/resource'

const backend = defineBackend({
  auth,
  data,
  storage,
  apiKeys,
  bookmarks,
  bootstrap,
  exportWorkspace,
  importWorkspace,
  mcp,
  members,
  reconcile,
  objects,
  preferences,
  viewer,
  webhookDelivery,
  webhooks,
  workspace,
})

/**
 * Cognito mails a confirmation code, and the applicant confirms it themselves
 * (#114).
 *
 * That proves one thing: they receive mail at the address. It is not
 * admission. A confirmed user can sign in and holds a token, and the token
 * reaches nothing until an administrator approves them with `approveMember`,
 * which is what writes their `Member` row — and every request resolves that
 * row. `approveMember` and `claimWorkspace` both ask Cognito, not the token,
 * whether the address is verified, and refuse when it is not. The first
 * administrator confirms their address the same way; nothing auto-verifies it.
 */
const cfnUserPool = backend.auth.resources.cfnResources.cfnUserPool
const cfnUserPoolClient = backend.auth.resources.cfnResources.cfnUserPoolClient

cfnUserPool.autoVerifiedAttributes = ['email']

/**
 * A changed address stays the old, verified one until the new one is
 * confirmed. Without this, a member could change `email` to anything and have
 * Cognito report the unproven address as theirs until they verify it.
 */
cfnUserPool.userAttributeUpdateSettings = { attributesRequireVerificationBeforeUpdate: ['email'] }

/**
 * No unauthenticated identities.
 *
 * Amplify's default identity pool hands guests a role. Nothing in the schema
 * grants that role anything, but the rule is that no public surface exists at
 * all — declarative rules compose with OR, so this stays true by not having the
 * principal rather than by auditing what it can reach.
 */
backend.auth.resources.cfnResources.cfnIdentityPool.allowUnauthenticatedIdentities = false

/**
 * No composition rules on passwords, and the shortest minimum Cognito accepts.
 *
 * Character-class requirements push people towards one predictable substitution
 * of a short word, and towards writing it down; length is what actually costs
 * an attacker anything. Cognito will not go below six characters — that floor
 * is the service's, not a choice made here.
 */
cfnUserPool.policies = {
  passwordPolicy: {
    minimumLength: 6,
    requireLowercase: false,
    requireNumbers: false,
    requireSymbols: false,
    requireUppercase: false,
  },
  /**
   * Which factors may *start* a sign-in.
   *
   * Configuring the relying party is not enough on its own: unless `WEB_AUTHN`
   * is listed here, Cognito answers a registration attempt with "WebAuthn not
   * enabled for this pool", and the default list holds `PASSWORD` alone.
   * Password stays, because registering the first passkey requires a session
   * obtained some other way.
   */
  signInPolicy: {
    allowedFirstAuthFactors: ['PASSWORD', 'WEB_AUTHN'],
  },
}

/**
 * Passkeys.
 *
 * A passkey is bound to this origin and cannot be replayed elsewhere, which
 * removes the failure a shared workspace is most exposed to: one reused
 * password reaching everything, with no access control inside to contain it.
 *
 * Three settings make it work, and all three are Cognito's:
 *
 * - the **Essentials tier**, below which the feature does not exist. It is
 *   priced above Lite, which is worth knowing before deploying;
 * - the **relying party id**, which must be the domain the app is served from —
 *   a passkey registered under one is not offered under another. It arrives as
 *   worked out from the Amplify build environment rather than configured, since
 *   an owner who has to set it by hand and does not will register passkeys
 *   against `localhost` and discover it at sign-in rather than at deploy. A
 *   custom domain overrides it — and must, before anybody registers a passkey,
 *   because changing it invalidates every one already made;
 * - **user verification**, required rather than preferred: a passkey that
 *   authenticates without a biometric or PIN is only the device, not the person.
 */
cfnUserPool.userPoolTier = 'ESSENTIALS'
cfnUserPool.webAuthnRelyingPartyId = relyingPartyId(process.env)
cfnUserPool.webAuthnUserVerification = 'required'

/**
 * `USER_AUTH` is the flow that lets the client choose a factor, and it is what
 * a passkey sign-in negotiates over. The SRP and refresh flows stay for
 * password sign-in and for renewing a session.
 */
cfnUserPoolClient.explicitAuthFlows = [
  'ALLOW_USER_AUTH',
  'ALLOW_USER_SRP_AUTH',
  'ALLOW_REFRESH_TOKEN_AUTH',
]

/**
 * The schema's tables, which every function below is granted from.
 *
 * Every function here sits in the data stack with the tables, so these are
 * same-stack references, and a reference to the user pool points from data to
 * auth, the direction the data stack already depends in. Nothing in the auth
 * stack may reference a table: that would close a cycle, which CloudFormation
 * rejects outright — nested stacks cannot depend on each other in both
 * directions.
 */
const tables = backend.data.resources.tables

/**
 * Point-in-time recovery on every table the schema declares (#85, #67).
 *
 * The rows are the workspace: pages, their revisions and threads, names, the
 * issue counter, members, keys, audit. Nothing else kept them — no deletion
 * protection, and the export is run by hand — so a wrong write or a wrong
 * delete was for good. With this, a table can be restored, into a new table
 * beside it, to a second within its recovery window: from when recovery was
 * turned on for it (or 35 days ago, whichever is later) to a few minutes ago.
 * `describe-continuous-backups` gives each table's earliest and latest restore
 * time; right after this is first deployed, there is nothing earlier to go back to.
 *
 * It covers the tables and nothing else: the bytes of page files are in the
 * bucket, which keeps its own versions. And the tables answer to each other —
 * a page's row names its current revision, a name points at a page, the issue
 * counter is above every number given out, a file row needs its bytes — so a
 * restore is a recovery to plan across them, not rows to copy back one by one.
 * DEVELOPMENT.md says how.
 *
 * It is the cheap half of a backup: billed on the size of the table, which for
 * one person is cents a month. The other half, a copy outside the account, is
 * still the export.
 *
 * In place on an existing table: the table manager applies it with
 * `updateContinuousBackups`, and it touches no key and no index, so nothing is
 * replaced. Every table rather than a list, so a model added later is covered
 * without anyone remembering to add it here.
 */
for (const table of Object.values(backend.data.resources.cfnResources.amplifyDynamoDbTables)) {
  table.pointInTimeRecoveryEnabled = true
}

/**
 * Index reads need granting separately.
 *
 * `grantReadWriteData` covers the table's own ARN; a secondary index is a
 * distinct resource (`.../index/*`) and is not included, so every listing would
 * fail with "not authorized to perform: dynamodb:Query on .../index/byX".
 *
 * Only `Query` is granted here, never `Scan`. Every listing in this system is
 * answered by an index whose sort key is the order the caller pages in, so a
 * `Scan` would mean a design mistake — and this policy makes that mistake fail
 * at the IAM layer rather than quietly costing a full table read.
 */
const grantIndexQuery = (lambda: { addToRolePolicy: (statement: PolicyStatement) => void }, model: string) => {
  lambda.addToRolePolicy(
    new PolicyStatement({
      actions: ['dynamodb:Query'],
      resources: [`${tables[model]!.tableArn}/index/*`],
    }),
  )
}
const bootstrapLambda = backend.bootstrap.resources.lambda

/**
 * `claimWorkspace`: the first person to claim, with a confirmed and verified
 * address, writes the workspace and becomes its administrator (#114).
 */
const bootstrapTables = {
  BOOTSTRAP_TABLE: 'Bootstrap',
  WORKSPACE_TABLE: 'Workspace',
  MEMBER_TABLE: 'Member',
} as const

for (const [variable, model] of Object.entries(bootstrapTables)) {
  const table = tables[model]!
  backend.bootstrap.addEnvironment(variable, table.tableName)
  table.grantReadWriteData(bootstrapLambda)
}

/*
 * Cognito, read-only: whether the caller is confirmed, enabled and verified is
 * asked of the pool rather than read off the token.
 */
backend.bootstrap.addEnvironment('USER_POOL_ID', backend.auth.resources.userPool.userPoolId)
bootstrapLambda.addToRolePolicy(
  new PolicyStatement({
    actions: ['cognito-idp:AdminGetUser'],
    resources: [backend.auth.resources.userPool.userPoolArn],
  }),
)

/**
 * The page fields need the tables a page's transaction spans — and `Member` is
 * not one of them, which is why it is granted on its own below.
 */
const objectTables = {
  // The deployment's ref, and the import hold every write looks at first.
  WORKSPACE_TABLE: 'Workspace',
  // The wiki's tables (#117, keys in #118), written and read by the page
  // fields (`objects/page-resolvers.ts`, #123). Seeding reads `PageName` with
  // `BatchGetItem` and writes its finished row to `Sequence`; both are in
  // `grantReadWriteData`. `PageRevision` is not among them — see below.
  PAGE_TABLE: 'Page',
  PAGE_NAME_TABLE: 'PageName',
  PAGE_KEYWORD_TABLE: 'PageKeyword',
  COMMENT_TABLE: 'Comment',
  KEYWORD_STAT_TABLE: 'KeywordStat',
  SEQUENCE_TABLE: 'Sequence',
} as const

for (const [variable, model] of Object.entries(objectTables)) {
  const table = tables[model]!
  backend.objects.addEnvironment(variable, table.tableName)
  table.grantReadWriteData(backend.objects.resources.lambda)
  grantIndexQuery(backend.objects.resources.lambda, model)
}

/**
 * A page's history, granted by name: write a revision, read one, read a page's
 * history and somebody's recent ones — and redact a past one (#231).
 *
 * Not through the loop above, because `grantReadWriteData` includes
 * `DeleteItem`, and the canon says nothing deletes a revision. `UpdateItem` is
 * here for the one edit there is, an administrator's redaction, which empties
 * a past revision's body and title inside a transaction that holds the caller
 * an active administrator; nothing else in this function updates a revision.
 */
backend.objects.addEnvironment('PAGE_REVISION_TABLE', tables['PageRevision']!.tableName)
backend.objects.resources.lambda.addToRolePolicy(
  new PolicyStatement({
    actions: ['dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:Query', 'dynamodb:UpdateItem'],
    resources: [tables['PageRevision']!.tableArn],
  }),
)

/**
 * What a redaction holds inside its own transaction and does not otherwise
 * touch (#231): the caller's `Member` row (granted below), the API key an agent
 * authenticated with, and the audit row it leaves.
 *
 * `ConditionCheckItem` alone on `ApiKey`: a check that the key is still
 * unrevoked, unexpired and the actor's, which reads nothing back — this
 * function never reads, lists or writes a key. `PutItem` alone on
 * `AuditEvent`: the record of a redaction is added and never changed or
 * removed, here or anywhere.
 */
backend.objects.addEnvironment('API_KEY_TABLE', tables['ApiKey']!.tableName)
backend.objects.resources.lambda.addToRolePolicy(
  new PolicyStatement({
    actions: ['dynamodb:ConditionCheckItem'],
    resources: [tables['ApiKey']!.tableArn],
  }),
)
backend.objects.addEnvironment('AUDIT_EVENT_TABLE', tables['AuditEvent']!.tableName)
backend.objects.resources.lambda.addToRolePolicy(
  new PolicyStatement({
    actions: ['dynamodb:PutItem'],
    resources: [tables['AuditEvent']!.tableArn],
  }),
)
grantIndexQuery(backend.objects.resources.lambda, 'PageRevision')

/**
 * Who the caller is, read and never written.
 *
 * `Member` is the authority on role and status — it is what says a key belongs
 * to somebody active rather than banned. This function resolves the caller
 * against it on every single request and changes it never: membership is
 * granted, promoted and revoked through the `members` function, which is a
 * different function with a different surface.
 *
 * One action, named, because the helper grants the shape it is named after
 * rather than the shape that is wanted: `GetItem` is the caller's own row, by
 * key. A `grantReadWriteData` here would decide what a *compromise* of this
 * function could reach, and the answer would be the authorisation table.
 * `ConditionCheckItem` is the same row asked inside a redaction's transaction
 * (#231) — still an active administrator — and writes nothing.
 */
backend.objects.addEnvironment('MEMBER_TABLE', tables['Member']!.tableName)
backend.objects.resources.lambda.addToRolePolicy(
  new PolicyStatement({
    actions: ['dynamodb:GetItem', 'dynamodb:ConditionCheckItem'],
    resources: [tables['Member']!.tableArn],
  }),
)

// The workspace's own identity: its row, and the membership that says who may
// change it.
// So the settings page can say which domain passkeys bind to, and notice when
// it is not the one the site is served from.
backend.workspace.addEnvironment('WEBAUTHN_RP_ID', relyingPartyId(process.env))
backend.workspace.addEnvironment('WORKSPACE_TABLE', tables['Workspace']!.tableName)
backend.workspace.addEnvironment('MEMBER_TABLE', tables['Member']!.tableName)
tables['Workspace']!.grantReadWriteData(backend.workspace.resources.lambda)
tables['Member']!.grantReadData(backend.workspace.resources.lambda)

// Key issuance touches its own table and the membership it belongs to.
backend.apiKeys.addEnvironment('API_KEY_TABLE', tables['ApiKey']!.tableName)
backend.apiKeys.addEnvironment('MEMBER_TABLE', tables['Member']!.tableName)
tables['ApiKey']!.grantReadWriteData(backend.apiKeys.resources.lambda)
tables['Member']!.grantReadData(backend.apiKeys.resources.lambda)
// `byMemberCreated` lists a member's keys; `byKeyId` finds the row to revoke.
grantIndexQuery(backend.apiKeys.resources.lambda, 'ApiKey')

/**
 * The MCP endpoint.
 *
 * The Function URL is unauthenticated at the AWS layer because the credential
 * is ours: a `Bearer alk_...` key the handler verifies against `ApiKey` and the
 * `Member` row behind it. IAM auth on the URL would mean handing agents AWS
 * credentials, which is what the API key exists to avoid.
 */
const mcpUrl = backend.mcp.resources.lambda.addFunctionUrl({
  authType: FunctionUrlAuthType.NONE,
})

backend.mcp.addEnvironment('API_KEY_TABLE', tables['ApiKey']!.tableName)
backend.mcp.addEnvironment('MEMBER_TABLE', tables['Member']!.tableName)
backend.mcp.addEnvironment('APPSYNC_ENDPOINT', backend.data.resources.cfnResources.cfnGraphqlApi.attrGraphQlUrl)
/*
 * The `ApiKey` table, for what the endpoint does with it and no more (#140):
 * `GetItem` to verify a key, and `UpdateItem` on three attributes — the usage
 * stamp `lastUsedAt` and the rate limiter's `rateWindow` and `rateCount`.
 *
 * `grantReadWriteData` would also allow `PutItem`, `DeleteItem` and an
 * `UpdateItem` of any attribute, so a compromised function could mint a key or
 * repoint one at another member (`memberId`). The update is the
 * attribute-level pattern the sweep's grant on `Workspace` uses: every
 * attribute the request names must be the key or one of the three, and
 * `ReturnValues` may not hand back the rest. The rows it may still touch stay
 * readable, as verifying a key needs.
 */
backend.mcp.resources.lambda.addToRolePolicy(
  new PolicyStatement({
    actions: ['dynamodb:GetItem'],
    resources: [tables['ApiKey']!.tableArn],
  }),
)
backend.mcp.resources.lambda.addToRolePolicy(
  new PolicyStatement({
    actions: ['dynamodb:UpdateItem'],
    resources: [tables['ApiKey']!.tableArn],
    conditions: {
      'ForAllValues:StringEquals': { 'dynamodb:Attributes': [...MCP_API_KEY_ATTRIBUTES] },
      StringEquals: { 'dynamodb:ReturnValues': ['NONE', 'UPDATED_OLD', 'UPDATED_NEW'] },
    },
  }),
)
tables['Member']!.grantReadData(backend.mcp.resources.lambda)

/**
 * The MCP function may call the data API fields it sends, and no others (#140).
 *
 * `allow.resource(mcp).to(['query', 'mutate'])` in the schema stays — it is the
 * IAM grant the function calls the API with — but it allows `appsync:GraphQL`
 * on the whole of `Query` and `Mutation`. The resolvers take `actorId` from an
 * IAM caller as given, so under that grant the function could act as any
 * member on any field, an administrator's `describeWorkspace` included. It
 * never sends those: its documents are written in `tools.ts` and name their
 * fields. An explicit deny on every field but `MCP_OPERATIONS` takes the fields
 * it never sends out of its reach, whatever Amplify generates and whatever
 * field the schema gains later. The function is in the data stack, so this
 * adds no reference between stacks.
 *
 * It narrows the role; it does not make the role harmless. Whoever holds it can
 * still call those fields as any member, and keeps its table grants below. This
 * takes away only what the endpoint never needed.
 */
{
  const api = backend.data.resources.graphqlApi
  backend.mcp.resources.lambda.addToRolePolicy(
    new PolicyStatement({
      effect: Effect.DENY,
      actions: ['appsync:GraphQL'],
      notResources: Object.entries(MCP_OPERATIONS).flatMap(([type, fields]) =>
        fields.map((field) => `${api.arn}/types/${type}/fields/${field}`),
      ),
    }),
  )
}

/**
 * A ceiling on how fast agents can arrive.
 *
 * Member count does not bound this — an agent writes far faster than a person,
 * and the endpoint is reachable by anyone holding a key. Reserved concurrency
 * is the limit that exists whether or not anything else is configured, and it
 * also stops one workspace's agents from consuming the account's whole Lambda
 * capacity.
 */
/**
 * What the API refuses to attempt.
 *
 * AppSync has no per-caller request throttle to set here — that lives in the
 * MCP handler, per key — but it can refuse queries that would be expensive
 * whoever sent them. Nothing this schema exposes needs more than a few levels
 * or a handful of resolvers, so a request that does is a mistake or an attack.
 */
backend.data.resources.cfnResources.cfnGraphqlApi.queryDepthLimit = 8
backend.data.resources.cfnResources.cfnGraphqlApi.resolverCountLimit = 20

backend.mcp.resources.cfnResources.cfnFunction.reservedConcurrentExecutions = 10
backend.objects.resources.cfnResources.cfnFunction.reservedConcurrentExecutions = 20

backend.addOutput({ custom: { mcpEndpoint: mcpUrl.url } })

/**
 * Membership administration reads and writes the rows that decide who is in the
 * workspace, and reaches Cognito to list and check applicants and to disable.
 */
const memberTables = {
  MEMBER_TABLE: 'Member',
  WORKSPACE_TABLE: 'Workspace',
  API_KEY_TABLE: 'ApiKey',
  MEMBERSHIP_EVENT_TABLE: 'MembershipEvent',
} as const

for (const [variable, model] of Object.entries(memberTables)) {
  const table = tables[model]!
  backend.members.addEnvironment(variable, table.tableName)
  table.grantReadWriteData(backend.members.resources.lambda)
}
grantIndexQuery(backend.members.resources.lambda, 'ApiKey')

/*
 * Read-only, and deliberately not in the loop above.
 *
 * `/admin/audit` shows what has been destroyed beside who was let in, so this
 * function reads the table a purge writes. It must never write it: the canon
 * says the record of a purge cannot itself be purged, and a read grant is how
 * that stops being a property of nobody having written the call and starts
 * being a property of the role. The purge of the model from before the wiki
 * went with it (#159); the rows it wrote stay, and so does this.
 */
backend.members.addEnvironment('AUDIT_EVENT_TABLE', tables['AuditEvent']!.tableName)
tables['AuditEvent']!.grantReadData(backend.members.resources.lambda)

backend.members.addEnvironment('USER_POOL_ID', backend.auth.resources.userPool.userPoolId)
backend.members.resources.lambda.addToRolePolicy(
  new PolicyStatement({
    // Exactly the three the operations use: listing who is waiting, checking
    // an applicant's confirmation and verified address before letting them in,
    // and shutting someone out. Nothing here confirms or verifies anybody.
    actions: [
      'cognito-idp:ListUsers',
      'cognito-idp:AdminGetUser',
      'cognito-idp:AdminDisableUser',
    ],
    resources: [backend.auth.resources.userPool.userPoolArn],
  }),
)

/**
 * The bucket: where an export writes its archive and an import reads one, under
 * `exports/` and `imports/`.
 *
 * It used to hold the artifacts and long bodies of the model from before the
 * wiki, and its configuration is left exactly as that model set it (#159):
 * those bytes are still there, under `committed/`, `content/`, `pending/` and
 * `ephemeral/`, and nothing is removed from them except by somebody who has
 * looked at what they are.
 *
 * **Versioning is on**, and **`pending/` and `ephemeral/` expire while
 * `committed/` does not.** The rules themselves are in `shared/lifecycle.ts`,
 * where a test can read them. They delete bytes without asking anybody, and
 * the only way to check that kind of rule before it runs is to look at the
 * value being deployed.
 */
const bucket = backend.storage.resources.bucket
const cfnBucket = backend.storage.resources.cfnResources.cfnBucket
cfnBucket.versioningConfiguration = { status: 'Enabled' }
cfnBucket.lifecycleConfiguration = { rules: lifecycleRules() }

/**
 * Page files (#163): the row that says a file exists, and its bytes under
 * `files/`.
 *
 * The table is read and written by the page fields alone, and `byPage` is how
 * `readPage` lists a page's files. The bucket grant is the one prefix, and
 * only what the requests need: `PutObject` and `GetObject` so the presigned
 * `PUT` and `GET` it signs are allowed when they are used, and `GetObject`
 * again for the `HeadObject` that checks the bytes arrived. No `ListBucket`,
 * which would reach every key under every prefix; without it a missing key
 * answers 403, and the code reads that as "not uploaded yet" (`shared/files.ts`).
 *
 * **An administrator's purge of one file (#231)** adds three, and no more:
 * `ListBucketVersions`, limited by `s3:prefix` to `files/`, to find every
 * version and delete marker of the one key; `DeleteObjectVersion`, to delete
 * each by its version id; and `GetObjectVersion`, which S3 asks for when a
 * read names a version. Not `DeleteObject`: on a versioned bucket a delete
 * without a version id only adds a delete marker and removes nothing, and the
 * code never sends one (`purgeFileBytes`). The empty placeholder a purge
 * leaves is a conditional `PutObject`, already granted.
 */
backend.objects.addEnvironment('PAGE_FILE_TABLE', tables['PageFile']!.tableName)
tables['PageFile']!.grantReadWriteData(backend.objects.resources.lambda)
grantIndexQuery(backend.objects.resources.lambda, 'PageFile')
backend.objects.addEnvironment('FILES_BUCKET', bucket.bucketName)
backend.objects.resources.lambda.addToRolePolicy(
  new PolicyStatement({
    actions: ['s3:PutObject', 's3:GetObject', 's3:GetObjectVersion', 's3:DeleteObjectVersion'],
    resources: [bucket.arnForObjects('files/*')],
  }),
)
backend.objects.resources.lambda.addToRolePolicy(
  new PolicyStatement({
    actions: ['s3:ListBucketVersions'],
    resources: [bucket.bucketArn],
    conditions: { StringLike: { 's3:prefix': ['files/*'] } },
  }),
)

/**
 * **Nothing writes under `files/` without a condition** (#231), whoever it is:
 * a `Deny` for every principal on a `PutObject` there that carries neither
 * `If-None-Match` nor `If-Match`.
 *
 * Every writer the app has is conditional already — an upload's presigned
 * `PUT` and an import's write carry `If-None-Match: *`, and a purge's empty
 * placeholder carries `If-None-Match: *` or `If-Match` on the ETag it saw —
 * so this refuses nothing the app does. What it refuses is the one write a
 * purge could not account for: an unconditional `PUT` landing over the
 * placeholder, which a conditional write is not documented to be ordered
 * against. A `CopyObject` into `files/` is a `PutObject` too and carries no
 * such header, so it becomes impossible; nothing here uses one. It binds an
 * administrator at the console as much as anyone, until somebody who can
 * change the bucket policy changes it — which is the limit the purge's own
 * documentation states.
 */
bucket.addToResourcePolicy(
  new PolicyStatement({
    effect: Effect.DENY,
    principals: [new AnyPrincipal()],
    actions: ['s3:PutObject'],
    resources: [bucket.arnForObjects('files/*')],
    conditions: { Null: { 's3:if-none-match': 'true', 's3:if-match': 'true' } },
  }),
)

/**
 * The sweep's two passes, and nothing of the model from before the wiki.
 *
 * The first catches up keyword indexes a page's writer left behind:
 * `byIndexPending` is the work list, on `Page`, and the catch-up writes the
 * posting list, marks the page indexed and moves the keyword tallies. Of
 * `PageRevision` it reads one thing — when the revision it indexes was
 * written — so it is granted that read by name and nothing else.
 *
 * The second counts each keyword's rows on `PageKeyword.byKeyword` to check
 * the tally against them (#121), and corrects the tally.
 *
 * The third gives each page written before #266 its place in `byTypeActive`:
 * it reads `byTypeStatus` — a `Query`, which `index/*` already covers — and
 * updates the page row, which `grantReadWriteData` on `Page` covers.
 */
for (const [variable, model] of Object.entries({
  PAGE_TABLE: 'Page',
  PAGE_KEYWORD_TABLE: 'PageKeyword',
  KEYWORD_STAT_TABLE: 'KeywordStat',
} as const)) {
  const table = tables[model]!
  backend.reconcile.addEnvironment(variable, table.tableName)
  table.grantReadWriteData(backend.reconcile.resources.lambda)
}
grantIndexQuery(backend.reconcile.resources.lambda, 'Page')
grantIndexQuery(backend.reconcile.resources.lambda, 'PageKeyword')
backend.reconcile.addEnvironment('PAGE_REVISION_TABLE', tables['PageRevision']!.tableName)
backend.reconcile.resources.lambda.addToRolePolicy(
  new PolicyStatement({
    actions: ['dynamodb:GetItem'],
    resources: [tables['PageRevision']!.tableArn],
  }),
)

/*
 * `GetItem` for the one look at the import hold the catch-up asks before
 * sending (#121), and for where the keyword recount carries on from.
 */
backend.reconcile.addEnvironment('WORKSPACE_TABLE', tables['Workspace']!.tableName)
backend.reconcile.resources.lambda.addToRolePolicy(
  new PolicyStatement({
    actions: ['dynamodb:GetItem'],
    resources: [tables['Workspace']!.tableArn],
  }),
)
/*
 * `UpdateItem` on that row for three attributes: where the keyword recount
 * carries on from, `KEYWORD_RECOUNT_PLACE`, which the sweep sets when its share
 * runs out and removes when it reaches the end (#159);
 * `ACTIVE_ORDER_FILLED`, the mark it leaves once every live page has its place
 * in `byTypeActive` (#266), which the `active` list reads to leave its fallback;
 * and `ACTIVE_ORDER_PLACE`, where the walk that leads to that mark carries on.
 *
 * The row also holds `adminCount` — what stops the last admin being removed —
 * and the transfer hold an export or an import fences every writer with. The
 * sweep must never write either, and an unconditioned `UpdateItem` here would
 * let it write both. So the grant is the attribute-level pattern AWS documents
 * for an `UpdateItem`-only statement: every attribute the request names must be
 * the key or the place (the key has to be listed, or no request on the row is
 * allowed at all), and `ReturnValues` may not be `ALL_OLD` or `ALL_NEW`, which
 * would hand back the attributes it may not name. `StringEquals` rather than
 * `IfExists` because an `UpdateItem` always carries `ReturnValues` (`NONE`
 * when unset). No `PutItem` and no `DeleteItem`: either replaces the whole row.
 */
backend.reconcile.resources.lambda.addToRolePolicy(
  new PolicyStatement({
    actions: ['dynamodb:UpdateItem'],
    resources: [tables['Workspace']!.tableArn],
    conditions: {
      'ForAllValues:StringEquals': {
        'dynamodb:Attributes': ['workspaceId', KEYWORD_RECOUNT_PLACE, ACTIVE_ORDER_FILLED, ACTIVE_ORDER_PLACE],
      },
      StringEquals: { 'dynamodb:ReturnValues': ['NONE', 'UPDATED_OLD', 'UPDATED_NEW'] },
    },
  }),
)

/**
 * The export: reads every page of a personal workspace, writes it under
 * `exports/`, and deletes it from there again.
 *
 * Every grant is named, never asked for by helper: this function has no
 * business writing a single row of the workspace it copies, and `grantReadWriteData` on any of these
 * tables would say otherwise. The one write it makes is the transfer hold on
 * `Workspace`, an `UpdateItem` conditioned in `shared/transfer.ts`.
 *
 * No index is granted because none is read. Pages are a strong `Query` of the
 * workspace's partition of `Page`, and each page is read again by key, before
 * and after its revisions, comments and keyword rows — each one partition of
 * its base table, read strongly. The names, the counters, the members, the
 * audit rows and the page files (#165) are each one partition too. `KeywordStat`
 * is not granted at all: no archive carries it (#124 §6-1). Nor is anything of
 * the old model — `Object`, its facets, its revisions, the bytes under
 * `committed/`, `ephemeral/` and `content/` — which v2 no longer exports
 * (#124 §6-3).
 */
const exportTables = {
  WORKSPACE_TABLE: { model: 'Workspace', actions: ['dynamodb:GetItem', 'dynamodb:UpdateItem'] },
  PAGE_TABLE: { model: 'Page', actions: ['dynamodb:Query', 'dynamodb:GetItem'] },
  PAGE_REVISION_TABLE: { model: 'PageRevision', actions: ['dynamodb:Query'] },
  COMMENT_TABLE: { model: 'Comment', actions: ['dynamodb:Query'] },
  PAGE_KEYWORD_TABLE: { model: 'PageKeyword', actions: ['dynamodb:Query'] },
  PAGE_NAME_TABLE: { model: 'PageName', actions: ['dynamodb:Query'] },
  SEQUENCE_TABLE: { model: 'Sequence', actions: ['dynamodb:Query'] },
  MEMBER_TABLE: { model: 'Member', actions: ['dynamodb:Query'] },
  AUDIT_EVENT_TABLE: { model: 'AuditEvent', actions: ['dynamodb:Query'] },
  PAGE_FILE_TABLE: { model: 'PageFile', actions: ['dynamodb:Query'] },
} as const

for (const [variable, { model, actions }] of Object.entries(exportTables)) {
  const table = tables[model]!
  backend.exportWorkspace.addEnvironment(variable, table.tableName)
  backend.exportWorkspace.resources.lambda.addToRolePolicy(
    new PolicyStatement({ actions: [...actions], resources: [table.tableArn] }),
  )
}

backend.exportWorkspace.addEnvironment('ARTIFACT_BUCKET', bucket.bucketName)
const exportLambda = backend.exportWorkspace.resources.lambda
/*
 * Its own prefix, whole: the archive and the spool of a long page are written,
 * read back to resume, and deleted version by version.
 */
exportLambda.addToRolePolicy(
  new PolicyStatement({
    actions: [
      's3:PutObject',
      's3:GetObject',
      's3:GetObjectVersion',
      's3:DeleteObject',
      's3:DeleteObjectVersion',
    ],
    resources: [bucket.arnForObjects('exports/*')],
  }),
)
/*
 * Listing, for two reasons that are different.
 *
 * `ListBucketVersions`, limited to the prefix, is how `delete` finds every
 * version and delete marker to take out.
 *
 * `ListBucket` is not a listing this function makes at all. Without it S3
 * answers a read of a key that is not there with 403 rather than 404, and the
 * export asks exactly that question — has `progress.json` been written, is a
 * spool part there — expecting "no" as an ordinary answer. It cannot be limited
 * by `s3:prefix`, because a `GetObject` carries no prefix to compare, so it is
 * granted on the bucket; what it exposes is key names, which are ids.
 */
exportLambda.addToRolePolicy(
  new PolicyStatement({
    actions: ['s3:ListBucketVersions'],
    resources: [bucket.bucketArn],
    conditions: { StringLike: { 's3:prefix': ['exports/*'] } },
  }),
)
exportLambda.addToRolePolicy(
  new PolicyStatement({ actions: ['s3:ListBucket'], resources: [bucket.bucketArn] }),
)
/*
 * A page file's bytes, read to be carried (#165): `GetObject` on `files/*`,
 * which is also what its `HeadObject` asks for. Read only — the export never
 * writes, moves or deletes a file. With `ListBucket` above, a file never
 * uploaded answers 404 here, which is what lets it be counted as not carried.
 */
backend.exportWorkspace.addEnvironment('FILES_BUCKET', bucket.bucketName)
exportLambda.addToRolePolicy(
  new PolicyStatement({ actions: ['s3:GetObject'], resources: [bucket.arnForObjects('files/*')] }),
)

/**
 * The import: reads an archive out of `imports/`, writes the pages it
 * describes, and deletes the archive again.
 *
 * Named grant by named grant, as the export's are, because what this may do to
 * each table is genuinely different and a helper would flatten that. It writes
 * rows — that is the whole job — but only by a conditional `PutItem`, and never
 * deletes or updates one: an import into a deployment that already had
 * something in it is refused at the door rather than defended by IAM, and
 * `DeleteItem` anywhere here would be a capability nothing calls.
 *
 * `GetItem` on each page table is the read that recognises a row an earlier
 * invocation of this import wrote. `Query` on the four tables keyed by the
 * workspace, and `Scan` on the three keyed by a page, are the emptiness check —
 * a question about absence, which only a strong read of a base table answers —
 * and `Query` again is the last look for anything the archive does not carry
 * (#118 §8-21). Nothing of the model from before the wiki is granted (#159).
 * `UpdateItem` is on `Workspace` alone: the transfer hold and the workspace's
 * own label. `PageFile` is keyed by the workspace too: `PutItem` and `GetItem`
 * for its rows, `Query` for the emptiness check and the last look (#165).
 */
const importTables = {
  WORKSPACE_TABLE: { model: 'Workspace', actions: ['dynamodb:GetItem', 'dynamodb:UpdateItem'] },
  MEMBER_TABLE: { model: 'Member', actions: ['dynamodb:Query'] },
  PAGE_TABLE: { model: 'Page', actions: ['dynamodb:PutItem', 'dynamodb:GetItem', 'dynamodb:Query'] },
  PAGE_NAME_TABLE: { model: 'PageName', actions: ['dynamodb:PutItem', 'dynamodb:GetItem', 'dynamodb:Query'] },
  KEYWORD_STAT_TABLE: { model: 'KeywordStat', actions: ['dynamodb:PutItem', 'dynamodb:GetItem', 'dynamodb:Query'] },
  SEQUENCE_TABLE: { model: 'Sequence', actions: ['dynamodb:PutItem', 'dynamodb:GetItem', 'dynamodb:Query'] },
  PAGE_REVISION_TABLE: { model: 'PageRevision', actions: ['dynamodb:PutItem', 'dynamodb:GetItem', 'dynamodb:Scan'] },
  PAGE_KEYWORD_TABLE: { model: 'PageKeyword', actions: ['dynamodb:PutItem', 'dynamodb:GetItem', 'dynamodb:Scan'] },
  COMMENT_TABLE: { model: 'Comment', actions: ['dynamodb:PutItem', 'dynamodb:GetItem', 'dynamodb:Scan'] },
  AUDIT_EVENT_TABLE: { model: 'AuditEvent', actions: ['dynamodb:GetItem', 'dynamodb:PutItem'] },
  PAGE_FILE_TABLE: { model: 'PageFile', actions: ['dynamodb:PutItem', 'dynamodb:GetItem', 'dynamodb:Query'] },
} as const

for (const [variable, { model, actions }] of Object.entries(importTables)) {
  const table = tables[model]!
  backend.importWorkspace.addEnvironment(variable, table.tableName)
  backend.importWorkspace.resources.lambda.addToRolePolicy(
    new PolicyStatement({ actions: [...actions], resources: [table.tableArn] }),
  )
}

backend.importWorkspace.addEnvironment('ARTIFACT_BUCKET', bucket.bucketName)
const importLambda = backend.importWorkspace.resources.lambda
/*
 * The archive: read to verify it and to write from, the tallies counted from
 * it kept beside it, and all of it deleted version by version once every row
 * it describes is in place. A page carries its body in its revision item; the
 * only bytes put anywhere else are page files', granted below.
 */
importLambda.addToRolePolicy(
  new PolicyStatement({
    actions: [
      's3:GetObject',
      's3:GetObjectVersion',
      's3:PutObject',
      's3:DeleteObject',
      's3:DeleteObjectVersion',
    ],
    resources: [bucket.arnForObjects('imports/*')],
  }),
)
/*
 * Listing, for the two reasons the export has, and one of its own.
 *
 * `ListBucketVersions` over the prefix is how the last step finds every version
 * and delete marker of the archive to take out. `ListBucket` is what makes S3
 * answer a read of a key that is not there with 404 rather than 403, and this
 * asks that question — is the place there, are the counted tallies — expecting
 * "no" as an ordinary answer. It is also the `ListObjectsV2` over
 * `imports/{id}/files/` that checks every file's bytes are there at their size
 * before the hold (#165), a page of sizes at a time rather than a request per
 * file. Left unconditioned as the export's is: a `GetObject` carries no prefix
 * for the 404 to be conditioned on.
 */
importLambda.addToRolePolicy(
  new PolicyStatement({
    actions: ['s3:ListBucketVersions'],
    resources: [bucket.bucketArn],
    conditions: { StringLike: { 's3:prefix': ['imports/*'] } },
  }),
)
importLambda.addToRolePolicy(
  new PolicyStatement({ actions: ['s3:ListBucket'], resources: [bucket.bucketArn] }),
)
/*
 * A page file's bytes, put where the objects function serves them (#165):
 * `PutObject` to write them, conditioned on nothing being there, and
 * `GetObject` for the `HeadObject` (and, when S3 kept no SHA-256, the read)
 * that recognises bytes an earlier invocation already wrote. No delete.
 */
backend.importWorkspace.addEnvironment('FILES_BUCKET', bucket.bucketName)
importLambda.addToRolePolicy(
  new PolicyStatement({ actions: ['s3:PutObject', 's3:GetObject'], resources: [bucket.arnForObjects('files/*')] }),
)

/*
 * The viewer reads and writes nothing else. `getViewer` reads one row by key;
 * `listMemberNames` (#157) queries the workspace's partition of the same table
 * for two attributes. `grantReadData` already carries `dynamodb:Query` on the
 * table, so the second needed no new permission — what widened is what the
 * resolver lets a member ask, not what the function may read.
 */
backend.viewer.addEnvironment('MEMBER_TABLE', tables['Member']!.tableName)
tables['Member']!.grantReadData(backend.viewer.resources.lambda)

/*
 * Preferences writes its attributes — the language, and the display name
 * (#157) — on the caller's own row and reads nothing.
 *
 * `UpdateItem` alone, rather than `grantReadWriteData`: the membership check is
 * a condition on the write, so there is nothing to read, and a `PutItem` or a
 * `DeleteItem` from here would be a bug rather than a feature. The table name
 * has to be handed over separately — a permission is not an address.
 */
backend.preferences.addEnvironment('MEMBER_TABLE', tables['Member']!.tableName)
backend.preferences.resources.lambda.addToRolePolicy(
  new PolicyStatement({
    actions: ['dynamodb:UpdateItem'],
    resources: [tables['Member']!.tableArn],
  }),
)

/**
 * A member's own bookmarks (#307): its own table in full, and of the others
 * only what checking and listing need — the caller's `Member` row, and the
 * pages a bookmark names. Writes are transactions guarded by those two rows,
 * which is why `ConditionCheckItem` is on them and nothing that changes them.
 */
backend.bookmarks.addEnvironment('BOOKMARK_TABLE', tables['Bookmark']!.tableName)
backend.bookmarks.addEnvironment('MEMBER_TABLE', tables['Member']!.tableName)
backend.bookmarks.addEnvironment('PAGE_TABLE', tables['Page']!.tableName)
backend.bookmarks.resources.lambda.addToRolePolicy(
  new PolicyStatement({
    actions: ['dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:DeleteItem', 'dynamodb:Query'],
    resources: [tables['Bookmark']!.tableArn, `${tables['Bookmark']!.tableArn}/index/byMemberCreated`],
  }),
)
backend.bookmarks.resources.lambda.addToRolePolicy(
  new PolicyStatement({
    actions: ['dynamodb:GetItem', 'dynamodb:ConditionCheckItem'],
    resources: [tables['Member']!.tableArn],
  }),
)
backend.bookmarks.resources.lambda.addToRolePolicy(
  new PolicyStatement({
    actions: ['dynamodb:BatchGetItem', 'dynamodb:ConditionCheckItem'],
    resources: [tables['Page']!.tableArn],
  }),
)

/**
 * Signed outbound webhooks (#323): three roles, each with its own share.
 *
 * - **The admin fields** (`webhooks`) register, list, toggle and remove
 *   destinations. They write a destination's row — its signing secret among
 *   it — and read back only the attributes in `WEBHOOK_LISTED_ATTRIBUTES`:
 *   the `Query` is conditioned on naming only those (`dynamodb:Attributes`)
 *   and on `Select: SPECIFIC_ATTRIBUTES`, the pattern AWS documents for
 *   attribute-level reads. The toggle's `UpdateItem` may name only the
 *   attributes it sets and the key, and neither it nor the `DeleteItem` may
 *   ask for values back. `GetItem` on `Member` is the administrator check.
 * - **The delivery function** (`webhookDelivery`) reads every destination,
 *   secret included, to sign with — a `Query` and nothing else. It has no
 *   URL, no schedule, and no place in the data API.
 * - **The objects function** may invoke the delivery function and nothing
 *   more: `lambda:InvokeFunction` on that one function, which is the only
 *   path to it. It never reads the destinations.
 *
 * Whether DynamoDB enforces the attribute conditions as written is a deploy
 * check, as the bucket's condition keys are.
 */
const webhookTable = tables['WebhookDestination']!
const webhooksLambda = backend.webhooks.resources.lambda
backend.webhooks.addEnvironment('WEBHOOK_DESTINATION_TABLE', webhookTable.tableName)
backend.webhooks.addEnvironment('MEMBER_TABLE', tables['Member']!.tableName)
webhooksLambda.addToRolePolicy(
  new PolicyStatement({
    actions: ['dynamodb:PutItem'],
    resources: [webhookTable.tableArn],
    conditions: { StringEqualsIfExists: { 'dynamodb:ReturnValues': 'NONE' } },
  }),
)
webhooksLambda.addToRolePolicy(
  new PolicyStatement({
    actions: ['dynamodb:Query'],
    resources: [webhookTable.tableArn],
    conditions: {
      'ForAllValues:StringEquals': { 'dynamodb:Attributes': [...WEBHOOK_LISTED_ATTRIBUTES] },
      StringEquals: { 'dynamodb:Select': 'SPECIFIC_ATTRIBUTES' },
    },
  }),
)
webhooksLambda.addToRolePolicy(
  new PolicyStatement({
    actions: ['dynamodb:UpdateItem'],
    resources: [webhookTable.tableArn],
    conditions: {
      'ForAllValues:StringEquals': { 'dynamodb:Attributes': [...WEBHOOK_TOGGLED_ATTRIBUTES] },
      StringEquals: { 'dynamodb:ReturnValues': ['NONE'] },
    },
  }),
)
webhooksLambda.addToRolePolicy(
  new PolicyStatement({
    actions: ['dynamodb:UpdateItem'],
    resources: [webhookTable.tableArn],
    conditions: {
      'ForAllValues:StringEquals': { 'dynamodb:Attributes': ['workspaceId', 'destinationId', 'count'] },
      'ForAnyValue:StringEquals': { 'dynamodb:EnclosingOperation': ['TransactWriteItems'] },
      StringEqualsIfExists: { 'dynamodb:ReturnValues': 'NONE' },
    },
  }),
)
webhooksLambda.addToRolePolicy(
  new PolicyStatement({
    actions: ['dynamodb:DeleteItem'],
    resources: [webhookTable.tableArn],
    conditions: { StringEqualsIfExists: { 'dynamodb:ReturnValues': ['NONE'] } },
  }),
)
webhooksLambda.addToRolePolicy(
  new PolicyStatement({ actions: ['dynamodb:GetItem'], resources: [tables['Member']!.tableArn] }),
)

const deliveryLambda = backend.webhookDelivery.resources.lambda
backend.webhookDelivery.addEnvironment('WEBHOOK_DESTINATION_TABLE', webhookTable.tableName)
deliveryLambda.addToRolePolicy(
  new PolicyStatement({ actions: ['dynamodb:Query'], resources: [webhookTable.tableArn] }),
)

/*
 * Lambda's queue in front of delivery: an event throttled by the cap below
 * waits there, and an invocation that throws — the destinations could not be
 * read — is tried twice more with the same event id. Six hours is the most
 * Lambda keeps one; an event older than that is dropped, and receivers catch
 * up through the change feed.
 *
 * Two at a time at most, so a burst of writes becomes a queue rather than
 * many functions each opening connections to every destination.
 */
deliveryLambda.configureAsyncInvoke({ retryAttempts: 2, maxEventAge: Duration.hours(6) })
backend.webhookDelivery.resources.cfnResources.cfnFunction.reservedConcurrentExecutions = 2

backend.objects.addEnvironment('WEBHOOK_DELIVERY_FUNCTION', deliveryLambda.functionName)
backend.objects.resources.lambda.addToRolePolicy(
  new PolicyStatement({ actions: ['lambda:InvokeFunction'], resources: [deliveryLambda.functionArn] }),
)

/**
 * Telling somebody the sweep has stopped.
 *
 * Every pass of `reconcile` keeps its failure to itself, which is what the
 * pass behind it needs and what this has to pay for: a pass that throws
 * is caught inside the handler, so the invocation succeeds and the Lambda
 * `Errors` metric stays at zero. Isolating the passes and alarming only on that
 * metric would leave the sweep quieter about failing than it was before, which
 * is why the second alarm below is the load-bearing one rather than an extra.
 *
 * Three alarms, for three ways this can be broken, and no two of them are
 * visible in the same place:
 *
 * - **the function itself failed** — a bad deploy, a missing environment
 *   variable, an initialisation error. Nothing inside the handler can report
 *   this, because the handler did not run;
 * - **a pass failed** — caught, logged, and invisible to every Lambda metric;
 * - **nothing finished** — no `reconcile.finished` line in three hours. The
 *   schedule rule disabled, the function throttled to nothing, the trigger
 *   dropped by a deploy. This is the one failure that produces no signal of its
 *   own at all, and `treatMissingData: BREACHING` is the whole of how it is
 *   detected: a metric filter that never matches publishes no datapoints, so an
 *   alarm that treated missing data as anything else would sit in
 *   `INSUFFICIENT_DATA` for ever and never say so.
 *
 * They go in the function's own stack rather than a new one. The metric filters
 * have to name its log group and the alarms its metrics, and a stack of its own
 * would buy a cross-stack reference for each and nothing else.
 */
const reconcileLambda = backend.reconcile.resources.lambda
const alarmStack = Stack.of(reconcileLambda)

/**
 * The destination, if the owner named one.
 *
 * **No address means no topic and no subscription**, not a topic nobody is
 * subscribed to: an unsubscribed topic is a thing that costs nothing and
 * delivers nothing while looking like a notification path that works. The
 * alarms are created either way and go red in the console either way; what an
 * address adds is being told without looking.
 *
 * And a subscription is not a delivery either. SNS mails a confirmation link to
 * the address and the subscription stays `PendingConfirmation` until somebody
 * opens it, so a deploy on its own never finishes this — which is why SETUP
 * says so rather than leaving an owner to find out when the first alarm is not
 * delivered.
 */
const alarmTopic = (() => {
  const address = alarmEmail(process.env)
  if (!address) return undefined
  const topic = new Topic(alarmStack, 'ReconcileAlarms', { displayName: 'alayashiki alarms' })
  topic.addSubscription(new EmailSubscription(address))
  return topic
})()

/** One place that knows where an alarm goes, so that none of them forgets. */
const notify = (alarm: Alarm): Alarm => {
  if (alarmTopic) alarm.addAlarmAction(new SnsAction(alarmTopic))
  return alarm
}

/**
 * The handler itself, outside everything the handler can catch.
 *
 * One error is the threshold because a sweep that runs once an hour has no
 * tolerable error rate: there is no traffic for a failure to be a small
 * fraction of.
 */
notify(
  new Alarm(alarmStack, 'ReconcileInvocationFailed', {
    alarmDescription:
      'The reconcile function failed outside its own error handling — an initialisation error, a missing permission, a bad deploy.',
    metric: reconcileLambda.metricErrors({ period: Duration.hours(1), statistic: 'Sum' }),
    threshold: 0,
    comparisonOperator: ComparisonOperator.GREATER_THAN_THRESHOLD,
    evaluationPeriods: 1,
    // An hour with no invocation is not an hour with no errors, and the third
    // alarm is the one whose business that is.
    treatMissingData: TreatMissingData.NOT_BREACHING,
  }),
)

/**
 * The metrics the handler's own log lines become.
 *
 * A filter and not a `putMetricData` call from inside the function, because the
 * cases worth alarming on are the ones where the function is in no position to
 * report anything: a pass that threw has already stopped running, and a run
 * that never happened cannot publish a zero. A log line is written before
 * either of those, and CloudWatch does the counting.
 */
/*
 * The log group the function writes to, reached by a cast.
 *
 * Amplify types `resources.lambda` as `IFunction`, which does not carry a log
 * group, while the construct behind it is a `NodejsFunction` built with the one
 * `logging: { retention }` created — so the group exists and the type does not
 * admit it. Naming it instead (`LogGroup.fromLogGroupName`) would be worse than
 * a cast rather than safer: an imported group is a string, so CloudFormation
 * would be free to create these filters before the group they attach to and
 * fail the deploy on a race that is invisible in the source.
 */
const reconcileLogs = (reconcileLambda as IFunction & { logGroup: ILogGroup }).logGroup
const namespace = 'alayashiki/reconcile'

const passFailed = new MetricFilter(alarmStack, 'ReconcilePassFailedFilter', {
  logGroup: reconcileLogs,
  metricNamespace: namespace,
  metricName: 'PassFailed',
  filterPattern: FilterPattern.literal('{ $.event = "reconcile.pass_failed" }'),
  metricValue: '1',
})

const finished = new MetricFilter(alarmStack, 'ReconcileFinishedFilter', {
  logGroup: reconcileLogs,
  metricNamespace: namespace,
  metricName: 'Finished',
  filterPattern: FilterPattern.literal('{ $.event = "reconcile.finished" }'),
  metricValue: '1',
})

/**
 * A pass that failed, which no Lambda metric can see.
 *
 * `metric()` rather than the filter's own `metric()` default, so the statistic
 * and the period are stated: a `Sum` over the hour the schedule runs on, which
 * is one invocation's worth of passes.
 */
notify(
  new Alarm(alarmStack, 'ReconcilePassFailed', {
    alarmDescription:
      'A pass of the reconcile sweep failed and was isolated. The invocation succeeded, so no Lambda metric reports this. The pass name and the error are in the reconcile.pass_failed log line.',
    metric: passFailed.metric({ period: Duration.hours(1), statistic: 'Sum' }),
    threshold: 0,
    comparisonOperator: ComparisonOperator.GREATER_THAN_THRESHOLD,
    evaluationPeriods: 1,
    // No line is the ordinary hour, and no line is also no datapoint.
    treatMissingData: TreatMissingData.NOT_BREACHING,
  }),
)

/**
 * Nothing finished, for three hours running.
 *
 * Three hours rather than one, on a function that runs hourly, because one
 * missed hour is a retry and a cold start away from normal and this alarm is
 * about the sweep having stopped. One datapoint over a three-hour period is
 * what says "three hours with no run at all" and not "an average that came out
 * low".
 *
 * `BREACHING` is the whole mechanism, and it is the opposite of the default. A
 * metric filter publishes nothing when it matches nothing, so the absence this
 * alarm is about arrives as missing data rather than as a zero — on
 * `NOT_BREACHING` or `MISSING` the alarm would stay in `INSUFFICIENT_DATA` for
 * ever and the failure it exists for would be the one failure it cannot see.
 */
notify(
  new Alarm(alarmStack, 'ReconcileNotRunning', {
    alarmDescription:
      'The reconcile sweep has logged no reconcile.finished line in three hours, though it is scheduled hourly. The schedule, the function or the permission to invoke it is gone.',
    metric: finished.metric({ period: Duration.hours(3), statistic: 'Sum' }),
    threshold: 1,
    comparisonOperator: ComparisonOperator.LESS_THAN_THRESHOLD,
    evaluationPeriods: 1,
    treatMissingData: TreatMissingData.BREACHING,
  }),
)

import { defineBackend } from '@aws-amplify/backend'
import { Duration, Stack } from 'aws-cdk-lib'
import { Alarm, ComparisonOperator, TreatMissingData } from 'aws-cdk-lib/aws-cloudwatch'
import { SnsAction } from 'aws-cdk-lib/aws-cloudwatch-actions'
import { Effect, Policy, PolicyStatement } from 'aws-cdk-lib/aws-iam'
import { FunctionUrlAuthType } from 'aws-cdk-lib/aws-lambda'
import type { IFunction } from 'aws-cdk-lib/aws-lambda'
import { FilterPattern, MetricFilter } from 'aws-cdk-lib/aws-logs'
import type { ILogGroup } from 'aws-cdk-lib/aws-logs'
import { Topic } from 'aws-cdk-lib/aws-sns'
import { EmailSubscription } from 'aws-cdk-lib/aws-sns-subscriptions'

import { auth } from './auth/resource'
import { alarmEmail, relyingPartyId } from './shared/deployment'
import { lifecycleRules } from './shared/lifecycle'
import { artifacts } from './functions/artifacts/resource'
import { backfill } from './functions/backfill/resource'
import { postConfirmation } from './auth/post-confirmation/resource'
import { preSignUp } from './auth/pre-sign-up/resource'
import { TRIGGER_MUTATIONS } from './auth/trigger-operations'
import { data } from './data/resource'
import { apiKeys } from './functions/api-keys/resource'
import { bootstrap } from './functions/bootstrap/resource'
import { exportWorkspace } from './functions/export/resource'
import { importWorkspace } from './functions/import/resource'
import { mcp } from './functions/mcp/resource'
import { members } from './functions/members/resource'
import { reconcile } from './functions/reconcile/resource'
import { storage } from './storage/resource'
import { objects } from './functions/objects/resource'
import { preferences } from './functions/preferences/resource'
import { viewer } from './functions/viewer/resource'
import { workspace } from './functions/workspace/resource'

const backend = defineBackend({
  artifacts,
  backfill,
  auth,
  data,
  storage,
  preSignUp,
  postConfirmation,
  apiKeys,
  bootstrap,
  exportWorkspace,
  importWorkspace,
  mcp,
  members,
  reconcile,
  objects,
  preferences,
  viewer,
  workspace,
})

/**
 * No self-service email verification.
 *
 * With an auto-verified attribute Cognito mails a confirmation code, and anyone
 * who signs up can confirm themselves — walking straight past the admin
 * approval that is the system's only boundary. Approval is `AdminConfirmSignUp`
 * and nothing else. The consequence is that an approved member's address starts
 * out unverified, so the UI must offer verification after approval; otherwise a
 * forgotten password locks that member out for good.
 */
const cfnUserPool = backend.auth.resources.cfnResources.cfnUserPool
const cfnUserPoolClient = backend.auth.resources.cfnResources.cfnUserPoolClient

cfnUserPool.autoVerifiedAttributes = []

/**
 * And with no auto-verified attribute, nothing may require verification before
 * an update either. Amplify's default asks Cognito to verify `email` before an
 * address change, and Cognito rejects the pool outright when that names an
 * attribute it is not auto-verifying:
 *
 *   All attributes in AttributesRequireVerificationBeforeUpdate must exist in
 *   AutoVerifiedAttributes
 *
 * The two settings have to be cleared together.
 */
cfnUserPool.userAttributeUpdateSettings = undefined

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
 * Each Cognito trigger may call the mutations it calls, and no others (#140).
 *
 * The schema's `allow.resource(trigger).to(['mutate'])` is kept: it is what
 * hands a trigger the endpoint and the model introspection its data client is
 * built from. The IAM policy it generates allows `appsync:GraphQL` on the whole
 * `Mutation` type, and an IAM caller may name any `actorId`, so a trigger could
 * write a page or describe the workspace as any member. An explicit deny on
 * every field but its own takes that back, whatever Amplify generates: a deny
 * outranks the allow, and it does not depend on how the allow was built.
 *
 * Created in the data stack, as Amplify's own grant is, because it names the
 * API. A policy on the role in the auth stack would make auth depend on data,
 * which already depends on auth.
 */
const scopeTrigger = (name: keyof typeof TRIGGER_MUTATIONS, lambda: IFunction) => {
  const api = backend.data.resources.graphqlApi
  const role = lambda.role
  if (!role) throw new Error(`the ${name} trigger has no role to scope`)
  new Policy(Stack.of(api), `${name}MutationScope`, {
    roles: [role],
    statements: [
      new PolicyStatement({
        effect: Effect.DENY,
        actions: ['appsync:GraphQL'],
        notResources: TRIGGER_MUTATIONS[name].map((field) => `${api.arn}/types/Mutation/fields/${field}`),
      }),
    ],
  })
}
scopeTrigger('preSignUp', backend.preSignUp.resources.lambda)
scopeTrigger('postConfirmation', backend.postConfirmation.resources.lambda)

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
 * Table access belongs to the bootstrap function alone.
 *
 * It sits in the data stack with the tables, so these are same-stack
 * references. The Cognito triggers deliberately get none of this: a reference
 * from an auth-stack function to a data-stack table closes a cycle, because the
 * data stack already references the user pool as its authorization mode.
 * CloudFormation rejects the deployment outright — nested stacks cannot depend
 * on each other in both directions.
 */
const tables = backend.data.resources.tables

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

const bootstrapTables = {
  BOOTSTRAP_TABLE: 'Bootstrap',
  // Post confirmation consumes the administrator's approval; without one it
  // creates no member.
  APPROVAL_TABLE: 'Approval',
  WORKSPACE_TABLE: 'Workspace',
  MEMBER_TABLE: 'Member',
  OBJECT_TABLE: 'Object',
  REVISION_TABLE: 'ObjectRevision',
  FILE_FACET_TABLE: 'FileFacet',
} as const

for (const [variable, model] of Object.entries(bootstrapTables)) {
  const table = tables[model]!
  backend.bootstrap.addEnvironment(variable, table.tableName)
  table.grantReadWriteData(bootstrapLambda)
}

/**
 * The object writer needs the tables its transaction spans — and `Member` is
 * not one of them, which is why it is granted on its own below.
 */
const objectTables = {
  // The tree serialises structural change on `Workspace.treeVersion`.
  WORKSPACE_TABLE: 'Workspace',
  OBJECT_TABLE: 'Object',
  REVISION_TABLE: 'ObjectRevision',
  TASK_FACET_TABLE: 'TaskFacet',
  FILE_FACET_TABLE: 'FileFacet',
  OBJECT_TAG_TABLE: 'ObjectTag',
  // Which findings are current about one thing, written by the same transaction
  // as the tags it mirrors and read strongly when one has to be retired.
  FINDING_CURRENT_TABLE: 'FindingCurrent',
  TAG_STAT_TABLE: 'TagStat',
  // Co-occurrence between subjects, which is where relatedness comes from.
  TAG_PAIR_TABLE: 'TagPair',
  // Light file drops record their bytes here without a separate round trip.
  ARTIFACT_TABLE: 'Artifact',
  // Every key this writer puts bytes under is reserved here first.
  OBJECT_BLOB_TABLE: 'ObjectBlob',
  // What a delete still owes the vocabulary, written by the same transaction
  // that empties the tags and carried out before the request answers.
  CLEANUP_JOB_TABLE: 'CleanupJob',
  // That content was destroyed, who asked and when — written by the purge's own
  // transaction, because a record of a destruction that can fail to be written
  // is not a record of it.
  AUDIT_EVENT_TABLE: 'AuditEvent',
  // The wiki's tables (#117, keys in #118), written and read by the page
  // fields (`objects/page-resolvers.ts`, #123), which no tool reaches until the
  // surface is switched over. Seeding reads `PageName` with `BatchGetItem` and
  // writes its finished row to `Sequence`; both are in `grantReadWriteData`.
  // `PageRevision` is not among them — see below.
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
 * history and somebody's recent ones.
 *
 * Not through the loop above, because `grantReadWriteData` includes
 * `DeleteItem` and `UpdateItem`, and the canon says nothing deletes a revision
 * or edits one. The one edit there will ever be is the purge's redaction (#86),
 * which brings its own grant when it arrives. The same reasoning, and the same
 * shape, as `ObjectRevision` in the reconcile function below.
 */
backend.objects.addEnvironment('PAGE_REVISION_TABLE', tables['PageRevision']!.tableName)
backend.objects.resources.lambda.addToRolePolicy(
  new PolicyStatement({
    actions: ['dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:Query'],
    resources: [tables['PageRevision']!.tableArn],
  }),
)
grantIndexQuery(backend.objects.resources.lambda, 'PageRevision')

/**
 * Who the caller is, read and never written.
 *
 * `Member` is the authority on role and status — it is what says a key belongs
 * to somebody active rather than banned, and what says who may ask for a purge.
 * This function resolves the caller against it on every single request and
 * changes it never: membership is granted, promoted and revoked through the
 * `members` function, which is a different function with a different surface.
 *
 * It was granted here through the same loop as the tables a write spans, so
 * `grantReadWriteData` gave the content writer the ability to add a member,
 * promote one to administrator and lift a ban. Nothing reachable through this
 * API does any of that; what the grant decided is what a *compromise* of this
 * function, or of its execution credentials, would be able to reach — and the
 * answer was the authorisation table.
 *
 * Two actions, named, because the helper grants the shape it is named after
 * rather than the shape that is wanted. `GetItem` is the caller's own row, by
 * key, twice over — once for every request and once more where a purge asks
 * whether a person is active. `Query` is the count of active members, which
 * reads the one partition the table has with a filter on `status`: a base-table
 * query, with no index, because membership is not indexed by status. No
 * `grantIndexQuery` either, for the same reason.
 */
backend.objects.addEnvironment('MEMBER_TABLE', tables['Member']!.tableName)
backend.objects.resources.lambda.addToRolePolicy(
  new PolicyStatement({
    actions: ['dynamodb:GetItem', 'dynamodb:Query'],
    resources: [tables['Member']!.tableArn],
  }),
)

/*
 * Read-only, and the one table in this function's reach that it never writes.
 *
 * `purgeObject` refuses until the backfill that gave every pre-existing key an
 * `ObjectBlob` row has finished and settled — without it a purge walks the
 * relation, reads nothing, and completes with the bytes still in the bucket.
 * Asking is a read; writing the flag is the backfill's alone.
 */
backend.objects.addEnvironment('BACKFILL_STATE_TABLE', tables['BackfillState']!.tableName)
tables['BackfillState']!.grantReadData(backend.objects.resources.lambda)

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
tables['ApiKey']!.grantReadWriteData(backend.mcp.resources.lambda)
tables['Member']!.grantReadData(backend.mcp.resources.lambda)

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
 * workspace, and reaches Cognito to approve and to disable.
 */
const memberTables = {
  MEMBER_TABLE: 'Member',
  APPROVAL_TABLE: 'Approval',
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
 * function reads the table the purge request writes. It must never write it:
 * the canon says the record of a purge cannot itself be purged, and a read
 * grant is how that stops being a property of nobody having written the call
 * and starts being a property of the role. The purge worker does not reach this
 * table either — it walks revisions, tags, blobs and artifacts, and this is
 * none of them.
 */
backend.members.addEnvironment('AUDIT_EVENT_TABLE', tables['AuditEvent']!.tableName)
tables['AuditEvent']!.grantReadData(backend.members.resources.lambda)

backend.members.addEnvironment('USER_POOL_ID', backend.auth.resources.userPool.userPoolId)
backend.members.resources.lambda.addToRolePolicy(
  new PolicyStatement({
    // Exactly the three the operations use: listing who is waiting, letting
    // someone in, and shutting someone out.
    actions: [
      'cognito-idp:ListUsers',
      'cognito-idp:AdminConfirmSignUp',
      'cognito-idp:AdminDisableUser',
    ],
    resources: [backend.auth.resources.userPool.userPoolArn],
  }),
)

/**
 * Artifacts: the bucket, and the one function allowed to touch it.
 *
 * **Versioning is on.** A presigned PUT can be replayed while its window is
 * open, so a key alone does not identify bytes — the revision names a version,
 * and reads always ask for that version.
 *
 * **`pending/` and `ephemeral/` expire; `committed/` does not.** A lifecycle
 * rule cannot read an artifact's state, only a prefix — which is the whole
 * reason retention is declared at upload time and lands the bytes somewhere
 * different. Committed bytes are copied out of every rule's reach precisely so
 * that nothing meant for abandoned or temporary uploads can take away what
 * history points at.
 *
 * The rules themselves are in `shared/lifecycle.ts`, where a test can read
 * them. They delete bytes without asking anybody, and the only way to check
 * that kind of rule before it runs is to look at the value being deployed.
 */
const bucket = backend.storage.resources.bucket
const cfnBucket = backend.storage.resources.cfnResources.cfnBucket
cfnBucket.versioningConfiguration = { status: 'Enabled' }
cfnBucket.lifecycleConfiguration = { rules: lifecycleRules() }

/**
 * The artifact row goes when its bytes do.
 *
 * Epoch seconds in a Number, which is the only thing a TTL understands —
 * against a string, or against milliseconds, it is accepted and then silently
 * never fires. `expiresAt` beside it is an ISO string meaning something else
 * entirely (the hour a reservation has to commit in), which is why this is a
 * second attribute and not a reuse of that one.
 *
 * Permanent artifacts carry no such attribute and so are never swept. Nothing
 * reads this to decide whether bytes may be handed out: DynamoDB deletes within
 * a couple of days of the moment named, and "within a couple of days" is not a
 * deadline anybody can be told.
 */
backend.data.resources.cfnResources.amplifyDynamoDbTables['Artifact']!.timeToLiveAttribute = {
  attributeName: 'expiresAtEpoch',
  enabled: true,
}

const artifactTables = {
  OBJECT_TABLE: 'Object',
  REVISION_TABLE: 'ObjectRevision',
  FILE_FACET_TABLE: 'FileFacet',
  ARTIFACT_TABLE: 'Artifact',
  // An upload reserves both of its keys before a URL for either is handed out.
  OBJECT_BLOB_TABLE: 'ObjectBlob',
} as const

for (const [variable, model] of Object.entries(artifactTables)) {
  const table = tables[model]!
  backend.artifacts.addEnvironment(variable, table.tableName)
  table.grantReadWriteData(backend.artifacts.resources.lambda)
}

/**
 * Who the caller is, and one action to find out.
 *
 * The same rule as the object writer's `Member` grant above, and narrower: this
 * function reads the caller's own row by key to check that they are an active
 * member, and asks the table nothing else. It counts no members, so it does not
 * even need `Query`.
 */
backend.artifacts.addEnvironment('MEMBER_TABLE', tables['Member']!.tableName)
backend.artifacts.resources.lambda.addToRolePolicy(
  new PolicyStatement({
    actions: ['dynamodb:GetItem'],
    resources: [tables['Member']!.tableArn],
  }),
)

/**
 * The `Workspace` row, to condition on and never to write.
 *
 * An upload is an ordinary write, and every ordinary write is refused while an
 * import is restoring this deployment — `fenceForImport` in
 * `functions/shared/transfer.ts` says why. The fence is a `ConditionCheck`
 * inside the upload's own transaction, which IAM authorises as
 * `ConditionCheckItem` and as nothing else: this function has no business
 * changing a single attribute of that row, and `grantReadWriteData` would say
 * otherwise. The name has to be handed over separately, because a permission is
 * not an address.
 */
backend.artifacts.addEnvironment('WORKSPACE_TABLE', tables['Workspace']!.tableName)
backend.artifacts.resources.lambda.addToRolePolicy(
  new PolicyStatement({
    actions: ['dynamodb:ConditionCheckItem'],
    resources: [tables['Workspace']!.tableArn],
  }),
)

backend.artifacts.addEnvironment('ARTIFACT_BUCKET', bucket.bucketName)

// Bodies past the inline limit live in the same bucket, under `content/`.
backend.objects.addEnvironment('ARTIFACT_BUCKET', bucket.bucketName)
bucket.grantReadWrite(backend.objects.resources.lambda)

/**
 * The sweeper reads artifact rows and deletes versions nothing names.
 *
 * Write as well as read, because of the pass that is not a sweep. A purge job
 * resumed here destroys every stretch of bytes its object ever named, and an
 * `Artifact` row is one more copy of what those bytes were — its key, its size,
 * its checksum and the mime type the uploader declared. Leaving the row would
 * leave that.
 */
backend.reconcile.addEnvironment('ARTIFACT_TABLE', tables['Artifact']!.tableName)
backend.reconcile.addEnvironment('ARTIFACT_BUCKET', bucket.bucketName)
tables['Artifact']!.grantReadWriteData(backend.reconcile.resources.lambda)

/**
 * And the revisions, which the purge phases and the inbox pass touch — four
 * actions, named.
 *
 * A redaction is a `Query` over the object's own partition and an `UpdateItem`
 * per revision: the body and the artifact snapshot come off, and `redactedAt`,
 * `redactedByActorId` and `purgeJobId` go on.
 *
 * `GetItem` and `PutItem` are the inbox pass, which moves a task nobody has
 * touched for a month out of `inbox` and records the move as a revision like
 * any other change — it reads the body the object currently names and writes
 * the next revision in the same transaction as the move. **`PutItem` used to be
 * absent and the comment here said why: a purge writes no revision, and the
 * tombstone one belongs to the request.** What changed is that there is now a
 * write in this function that is a change to an object rather than a repair of
 * one, and a change to an object that left no revision would be the first
 * mutation in this system with no history — which is a worse thing to grant
 * than the action is.
 *
 * **`grantReadWriteData` would include `DeleteItem`, and the canon says no path
 * deletes a revision.** A capability nothing calls is still a capability, and
 * this is the one table where its existence contradicts something the design
 * promises rather than merely exceeding what the code needs. So the statement
 * is written out instead of asked for by name — the same thing `grantIndexQuery`
 * does above, for the same reason: the helper grants the shape it is named
 * after, not the shape that is wanted.
 *
 * No index, because none is read: the purge walk is over the base table's own
 * partition, which is the only read that can say it has seen every revision
 * there is, and the inbox pass reads one revision by its own key.
 */
backend.reconcile.addEnvironment('REVISION_TABLE', tables['ObjectRevision']!.tableName)
backend.reconcile.resources.lambda.addToRolePolicy(
  new PolicyStatement({
    actions: ['dynamodb:Query', 'dynamodb:UpdateItem', 'dynamodb:GetItem', 'dynamodb:PutItem'],
    resources: [tables['ObjectRevision']!.tableArn],
  }),
)

/**
 * The task facets, and the workspace row the write is fenced against.
 *
 * `TaskFacet` is what the inbox pass drives on and what it writes: `byStatusDue`
 * is the work list, read strongly again per row because the index is a GSI and
 * a task decided a moment ago is still in the `inbox` partition as far as it
 * knows.
 *
 * `Workspace` is `ConditionCheckItem` and nothing else. It is the import fence —
 * the same condition every write in the objects function carries — and a
 * revision written while an import is restoring this workspace would be in no
 * archive and would still be here when the import reported a restored
 * workspace. Read-nothing, write-nothing: the condition is evaluated inside the
 * transaction, which is the only place it can be, since a check beforehand is a
 * window rather than a guarantee.
 */
backend.reconcile.addEnvironment('TASK_FACET_TABLE', tables['TaskFacet']!.tableName)
tables['TaskFacet']!.grantReadWriteData(backend.reconcile.resources.lambda)
grantIndexQuery(backend.reconcile.resources.lambda, 'TaskFacet')
backend.reconcile.addEnvironment('WORKSPACE_TABLE', tables['Workspace']!.tableName)
/*
 * `ConditionCheckItem` for the fence the object sweeps carry inside their
 * transactions; `GetItem` for the one page catch-ups ask before sending
 * instead (#121). Neither writes the row.
 */
backend.reconcile.resources.lambda.addToRolePolicy(
  new PolicyStatement({
    actions: ['dynamodb:ConditionCheckItem', 'dynamodb:GetItem'],
    resources: [tables['Workspace']!.tableArn],
  }),
)

/**
 * Settling reservations is a write, not a read.
 *
 * The sweeper claims a lapsed row before touching its bytes and deletes the row
 * afterwards, which is what makes it and a writer unable to both win. `Query`
 * on the index is granted separately, as everywhere: `byStateReserved` is the
 * work list it drives on.
 */
backend.reconcile.addEnvironment('OBJECT_BLOB_TABLE', tables['ObjectBlob']!.tableName)
tables['ObjectBlob']!.grantReadWriteData(backend.reconcile.resources.lambda)
grantIndexQuery(backend.reconcile.resources.lambda, 'ObjectBlob')

// And the place the unbounded pass over `committed/` starts again from, which
// is what stops it reading the same opening range every day and never the rest.
backend.reconcile.addEnvironment('SWEEP_CURSOR_TABLE', tables['SweepCursor']!.tableName)
tables['SweepCursor']!.grantReadWriteData(backend.reconcile.resources.lambda)

/**
 * Read-only, and that is the whole of the relationship.
 *
 * The sweeper asks one question of this table — has the backfill finished — and
 * the answer is what lets it delete a version no row names. Writing the flag
 * from the thing the flag permits would make the permission circular.
 */
backend.reconcile.addEnvironment('BACKFILL_STATE_TABLE', tables['BackfillState']!.tableName)
tables['BackfillState']!.grantReadData(backend.reconcile.resources.lambda)

/**
 * And the rows for the fourth pass, which is not about bytes at all.
 *
 * A file made so that an upload had something to be reserved against, and then
 * abandoned, is a record nothing shows and nothing removes. Burying it is a
 * write to the object and a delete of its tag rows, and `byPending` is the work
 * list it is found on.
 */
for (const model of ['Object', 'ObjectTag'] as const) {
  const table = tables[model]!
  backend.reconcile.addEnvironment(`${model === 'Object' ? 'OBJECT' : 'OBJECT_TAG'}_TABLE`, table.tableName)
  table.grantReadWriteData(backend.reconcile.resources.lambda)
  grantIndexQuery(backend.reconcile.resources.lambda, model)
}

// And the tallies those rows are counted in, which have to come down with
// them: a burial that removed the tags and left the counts would leave the
// vocabulary naming a word nothing carries.
for (const [variable, model] of Object.entries({
  TAG_STAT_TABLE: 'TagStat',
  TAG_PAIR_TABLE: 'TagPair',
} as const)) {
  const table = tables[model]!
  backend.reconcile.addEnvironment(variable, table.tableName)
  table.grantReadWriteData(backend.reconcile.resources.lambda)
}

/**
 * The fifth pass, which owns no bytes.
 *
 * A delete carries out its own cleanup job in the request that made it, so what
 * is left here is what died halfway. No index is granted because none is read:
 * the open jobs are one strongly consistent `Query` over the base table's own
 * partition, which is the only kind of read that can say there are none.
 */
backend.reconcile.addEnvironment('CLEANUP_JOB_TABLE', tables['CleanupJob']!.tableName)
tables['CleanupJob']!.grantReadWriteData(backend.reconcile.resources.lambda)

/**
 * The eighth pass: keyword indexes a page's writer left behind.
 *
 * `byIndexPending` is the work list, on `Page`, and the catch-up writes the
 * posting list, marks the page indexed and moves the keyword tallies. Of
 * `PageRevision` it reads one thing — when the revision it indexes was
 * written — so it is granted that read by name and nothing else.
 *
 * And the ninth, which counts each keyword's rows on `PageKeyword.byKeyword`
 * to check the tally against them (#121), and corrects the tally.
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

/**
 * The backfill reaches almost everything, because its question is "every row".
 *
 * It walks the revisions and the artifacts to write the `ObjectBlob` rows that
 * predate them, and the tags and the objects to rebuild a vocabulary whose
 * counts were only ever maintained best-effort. `byTag` is granted because
 * recounting a tag means asking which objects carry it, which is the one
 * question here an index can answer.
 */
const backfillTables = {
  OBJECT_TABLE: 'Object',
  REVISION_TABLE: 'ObjectRevision',
  ARTIFACT_TABLE: 'Artifact',
  OBJECT_BLOB_TABLE: 'ObjectBlob',
  OBJECT_TAG_TABLE: 'ObjectTag',
  // The second relation it repairs: a row for every finding that is current
  // now, so that retirement may stop asking an index that lags.
  FINDING_CURRENT_TABLE: 'FindingCurrent',
  // The third: every due date written while one was an instant, and the sort
  // key that carries it.
  TASK_FACET_TABLE: 'TaskFacet',
  TAG_STAT_TABLE: 'TagStat',
  TAG_PAIR_TABLE: 'TagPair',
  BACKFILL_STATE_TABLE: 'BackfillState',
} as const

for (const [variable, model] of Object.entries(backfillTables)) {
  const table = tables[model]!
  backend.backfill.addEnvironment(variable, table.tableName)
  table.grantReadWriteData(backend.backfill.resources.lambda)
}
grantIndexQuery(backend.backfill.resources.lambda, 'ObjectTag')
bucket.grantReadWrite(backend.reconcile.resources.lambda)
bucket.grantReadWrite(backend.artifacts.resources.lambda)

/**
 * The export: reads every page of a personal workspace, writes it under
 * `exports/`, and deletes it from there again.
 *
 * Every grant is named, never asked for by helper, for the reason the purge
 * worker's revision grant is: this function has no business writing a single
 * row of the workspace it copies, and `grantReadWriteData` on any of these
 * tables would say otherwise. The one write it makes is the transfer hold on
 * `Workspace`, an `UpdateItem` conditioned in `shared/transfer.ts`.
 *
 * No index is granted because none is read. Pages are a strong `Query` of the
 * workspace's partition of `Page`, and each page is read again by key, before
 * and after its revisions, comments and keyword rows — each one partition of
 * its base table, read strongly. The names, the counters, the members, the
 * audit rows and the open cleanup jobs are each one partition too. `KeywordStat`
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
  // Read after the hold is taken, which is the whole of the serialisation with
  // a purge that got in first.
  CLEANUP_JOB_TABLE: { model: 'CleanupJob', actions: ['dynamodb:Query'] },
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
 * (#118 §8-21). `Scan` on `Object` stays for that same emptiness check until
 * stage 3 takes the old tables away; nothing else of the old model is granted.
 * `UpdateItem` is on `Workspace` alone: the transfer hold and the workspace's
 * own label.
 */
const importTables = {
  WORKSPACE_TABLE: { model: 'Workspace', actions: ['dynamodb:GetItem', 'dynamodb:UpdateItem'] },
  MEMBER_TABLE: { model: 'Member', actions: ['dynamodb:Query'] },
  OBJECT_TABLE: { model: 'Object', actions: ['dynamodb:Scan'] },
  PAGE_TABLE: { model: 'Page', actions: ['dynamodb:PutItem', 'dynamodb:GetItem', 'dynamodb:Query'] },
  PAGE_NAME_TABLE: { model: 'PageName', actions: ['dynamodb:PutItem', 'dynamodb:GetItem', 'dynamodb:Query'] },
  KEYWORD_STAT_TABLE: { model: 'KeywordStat', actions: ['dynamodb:PutItem', 'dynamodb:GetItem', 'dynamodb:Query'] },
  SEQUENCE_TABLE: { model: 'Sequence', actions: ['dynamodb:PutItem', 'dynamodb:GetItem', 'dynamodb:Query'] },
  PAGE_REVISION_TABLE: { model: 'PageRevision', actions: ['dynamodb:PutItem', 'dynamodb:GetItem', 'dynamodb:Scan'] },
  PAGE_KEYWORD_TABLE: { model: 'PageKeyword', actions: ['dynamodb:PutItem', 'dynamodb:GetItem', 'dynamodb:Scan'] },
  COMMENT_TABLE: { model: 'Comment', actions: ['dynamodb:PutItem', 'dynamodb:GetItem', 'dynamodb:Scan'] },
  AUDIT_EVENT_TABLE: { model: 'AuditEvent', actions: ['dynamodb:GetItem', 'dynamodb:PutItem'] },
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
 * it describes is in place. Nothing outside `imports/`: a page carries its body
 * in its revision item, so there are no bytes to put anywhere else.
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
 * Listing, for the two reasons the export has.
 *
 * `ListBucketVersions` over the prefix is how the last step finds every version
 * and delete marker of the archive to take out. `ListBucket` is not a listing
 * this makes at all: without it S3 answers a read of a key that is not there
 * with 403 rather than 404, and this asks that question — is the place there,
 * are the counted tallies — expecting "no" as an ordinary answer.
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

// The viewer query reads one row and writes nothing.
backend.viewer.addEnvironment('MEMBER_TABLE', tables['Member']!.tableName)
tables['Member']!.grantReadData(backend.viewer.resources.lambda)

/*
 * Preferences writes one attribute on the caller's own row and reads nothing.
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
 * Telling somebody the sweep has stopped.
 *
 * Every pass of `reconcile` now keeps its failure to itself, which is what the
 * five passes behind it needed and what this has to pay for: a pass that throws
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

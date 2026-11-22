import { execFileSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { beforeAll, describe, expect, it } from 'vitest'

import { MCP_API_KEY_ATTRIBUTES, MCP_OPERATIONS } from './operations'

type Statement = { Effect: string; Action?: string | string[]; Resource?: unknown; NotResource?: unknown }
type Resource = { Type: string; Properties: { Roles?: unknown; PolicyDocument?: { Statement: Statement[] } } }

/**
 * What the MCP function may call on the data API, as CloudFormation would be
 * asked for it (#140).
 *
 * Synthesised as a branch, as the other grants tests do, which needs no AWS
 * account: this checks the template, not whether IAM enforces it. That every
 * tool still works under the deny is a deploy check.
 */
describe('the IAM the MCP function is given for the data API', () => {
  let policies: { id: string; statements: Statement[] }[]

  beforeAll(() => {
    const out = mkdtempSync(join(tmpdir(), 'alayashiki-synth-'))
    try {
      execFileSync('npx', ['tsx', fileURLToPath(new URL('../../backend.ts', import.meta.url))], {
        env: {
          ...process.env,
          CDK_OUTDIR: out,
          CDK_CONTEXT_JSON: JSON.stringify({
            'amplify-backend-namespace': 'alayashiki',
            'amplify-backend-name': 'main',
            'amplify-backend-type': 'branch',
          }),
        },
        stdio: 'ignore',
      })
      // Inline and overflow policies alike: CDK moves what does not fit inline into managed ones.
      policies = readdirSync(out)
        .filter((file) => file.endsWith('.template.json'))
        .flatMap((file) =>
          Object.entries((JSON.parse(readFileSync(join(out, file), 'utf8')) as { Resources?: Record<string, Resource> }).Resources ?? {}),
        )
        .filter(
          ([, resource]) =>
            (resource.Type === 'AWS::IAM::Policy' || resource.Type === 'AWS::IAM::ManagedPolicy') &&
            JSON.stringify(resource.Properties.Roles ?? []).includes('mcphandlerlambda'),
        )
        .map(([id, resource]) => ({ id, statements: resource.Properties.PolicyDocument?.Statement ?? [] }))
      if (policies.length === 0) throw new Error('no IAM policy for the MCP role was synthesised')
    } finally {
      rmSync(out, { recursive: true, force: true })
    }
  }, 240_000)

  const actionsOf = (statement: Statement) => ([] as string[]).concat(statement.Action ?? [])

  /** A field ARN as the template writes it: the API's ARN, joined to the path. */
  const fieldArn = (type: string, field: string) => ({
    'Fn::Join': ['', [{ 'Fn::GetAtt': [expect.stringMatching(/^amplifyDataGraphQLAPI/), 'Arn'] }, `/types/${type}/fields/${field}`]],
  })

  it('denies it every data API field but the ones it sends', () => {
    const denies = policies
      .flatMap((policy) => policy.statements)
      .filter((statement) => statement.Effect === 'Deny' && actionsOf(statement).includes('appsync:GraphQL'))
    expect(denies).toHaveLength(1)
    expect(actionsOf(denies[0]!)).toEqual(['appsync:GraphQL'])
    expect(denies[0]!.Resource).toBeUndefined()
    const expected = Object.entries(MCP_OPERATIONS).flatMap(([type, fields]) => fields.map((field) => fieldArn(type, field)))
    expect(([] as unknown[]).concat(denies[0]!.NotResource)).toEqual(expected)
  })

  it('may get an ApiKey row, and update only the usage stamp and the rate limiter on it', () => {
    const onApiKey = policies
      .flatMap((policy) => policy.statements)
      .filter(
        (statement) =>
          statement.Effect === 'Allow' &&
          /ApiKey/.test(JSON.stringify(statement.Resource ?? '')) &&
          actionsOf(statement).some((action) => action.startsWith('dynamodb:')),
      )
    const actions = onApiKey.flatMap(actionsOf).sort()
    expect(actions).toEqual(['dynamodb:GetItem', 'dynamodb:UpdateItem'])
    const update = onApiKey.find((statement) => actionsOf(statement).includes('dynamodb:UpdateItem'))!
    expect(actionsOf(update)).toEqual(['dynamodb:UpdateItem'])
    expect((update as { Condition?: unknown }).Condition).toEqual({
      'ForAllValues:StringEquals': { 'dynamodb:Attributes': [...MCP_API_KEY_ATTRIBUTES] },
      StringEquals: { 'dynamodb:ReturnValues': ['NONE', 'UPDATED_OLD', 'UPDATED_NEW'] },
    })
  })

  it('keeps the grant the schema gives it, which the deny narrows', () => {
    const grants = policies.filter(
      (policy) =>
        policy.id.startsWith('GraphqlAccessPolicy') &&
        policy.statements.some((statement) => statement.Effect === 'Allow' && actionsOf(statement).includes('appsync:GraphQL')),
    )
    expect(grants.length).toBeGreaterThan(0)
  })
})

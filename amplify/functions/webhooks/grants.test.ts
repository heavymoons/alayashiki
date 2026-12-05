import { execFileSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { beforeAll, describe, expect, it } from 'vitest'

import { WEBHOOK_LISTED_ATTRIBUTES, WEBHOOK_TOGGLED_ATTRIBUTES } from '../../shared/webhooks'
import { MCP_OPERATIONS } from '../mcp/operations'

type Statement = { Effect: string; Action?: string | string[]; Resource?: unknown; Condition?: unknown }
type Resource = { Type: string; Properties: { Roles?: unknown; PolicyDocument?: { Statement: Statement[] } } }

/**
 * Who may reach webhook destinations, and how, as CloudFormation would be
 * asked for it (#323).
 *
 * Synthesised as a branch, as the other grants tests do, which needs no AWS
 * account: this checks the template, not whether IAM enforces the attribute
 * conditions — that is a deploy check.
 */
describe('the IAM around webhooks', () => {
  let byRole: Record<string, Statement[]>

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
      const policies = readdirSync(out)
        .filter((file) => file.endsWith('.template.json'))
        .flatMap((file) =>
          Object.values((JSON.parse(readFileSync(join(out, file), 'utf8')) as { Resources?: Record<string, Resource> }).Resources ?? {}),
        )
        .filter((resource) => resource.Type === 'AWS::IAM::Policy' || resource.Type === 'AWS::IAM::ManagedPolicy')
      const of = (role: string) =>
        policies
          .filter((resource) => JSON.stringify(resource.Properties.Roles ?? []).includes(role))
          .flatMap((resource) => resource.Properties.PolicyDocument?.Statement ?? [])
      byRole = {
        admin: of('webhookslambda'),
        delivery: of('webhookdeliverylambda'),
        objects: of('objectslambda'),
        mcp: of('mcphandlerlambda'),
      }
      for (const [role, statements] of Object.entries(byRole)) {
        if (statements.length === 0) throw new Error(`no IAM statements for the ${role} role were synthesised`)
      }
    } finally {
      rmSync(out, { recursive: true, force: true })
    }
  }, 240_000)

  const actionsOf = (statement: Statement) => ([] as string[]).concat(statement.Action ?? [])
  const onDestinations = (statements: Statement[]) =>
    statements.filter((statement) => statement.Effect === 'Allow' && /WebhookDestination/.test(JSON.stringify(statement.Resource ?? '')))

  it('lets the admin fields write rows and read back only what is not the secret', () => {
    const statements = onDestinations(byRole.admin!)
    expect(statements.flatMap(actionsOf).sort()).toEqual(['dynamodb:DeleteItem', 'dynamodb:PutItem', 'dynamodb:Query', 'dynamodb:UpdateItem', 'dynamodb:UpdateItem'])
    const query = statements.find((statement) => actionsOf(statement).includes('dynamodb:Query'))!
    expect(query.Condition).toEqual({
      'ForAllValues:StringEquals': { 'dynamodb:Attributes': [...WEBHOOK_LISTED_ATTRIBUTES] },
      StringEquals: { 'dynamodb:Select': 'SPECIFIC_ATTRIBUTES' },
    })
    expect(WEBHOOK_LISTED_ATTRIBUTES).not.toContain('signingSecret')
    const update = statements.find((statement) => actionsOf(statement).includes('dynamodb:UpdateItem'))!
    expect(update.Condition).toEqual({
      'ForAllValues:StringEquals': { 'dynamodb:Attributes': [...WEBHOOK_TOGGLED_ATTRIBUTES] },
      StringEquals: { 'dynamodb:ReturnValues': ['NONE'] },
    })
    const remove = statements.find((statement) => actionsOf(statement).includes('dynamodb:DeleteItem'))!
    expect(remove.Condition).toEqual({ StringEqualsIfExists: { 'dynamodb:ReturnValues': ['NONE'] } })
    const put = statements.find((statement) => actionsOf(statement).includes('dynamodb:PutItem'))!
    expect(put.Condition).toEqual({ StringEqualsIfExists: { 'dynamodb:ReturnValues': 'NONE' } })
    // No unconditioned read of a row.
    expect(statements.flatMap(actionsOf)).not.toContain('dynamodb:GetItem')
    expect(statements.flatMap(actionsOf)).not.toContain('dynamodb:Scan')
  })

  it('lets the delivery function query the destinations and touch nothing else in DynamoDB or AppSync', () => {
    const dynamo = byRole.delivery!.filter((statement) => actionsOf(statement).some((action) => action.startsWith('dynamodb:')))
    expect(dynamo.flatMap(actionsOf)).toEqual(['dynamodb:Query'])
    expect(onDestinations(dynamo)).toHaveLength(1)
    expect(byRole.delivery!.flatMap(actionsOf).filter((action) => action.startsWith('appsync:') || action.startsWith('lambda:'))).toEqual([])
  })

  it('lets the objects function invoke the delivery function and no other, and never read a destination', () => {
    const invokes = byRole.objects!.filter((statement) => actionsOf(statement).some((action) => action.startsWith('lambda:')))
    expect(invokes.flatMap(actionsOf)).toEqual(['lambda:InvokeFunction'])
    expect(JSON.stringify(invokes[0]!.Resource)).toMatch(/webhookdeliverylambda/)
    expect(onDestinations(byRole.objects!)).toEqual([])
  })

  it('gives the MCP role no path to destinations: no table grant, and no admin field among those it may call', () => {
    expect(onDestinations(byRole.mcp!)).toEqual([])
    const fields = Object.values(MCP_OPERATIONS).flat() as string[]
    for (const field of ['listWebhookDestinations', 'createWebhookDestination', 'setWebhookDestinationEnabled', 'removeWebhookDestination']) {
      expect(fields).not.toContain(field)
    }
  })
})

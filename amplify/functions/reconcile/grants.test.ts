import { execFileSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { beforeAll, describe, expect, it } from 'vitest'

import { ACTIVE_ORDER_FILLED, ACTIVE_ORDER_PLACE, KEYWORD_RECOUNT_PLACE } from '../../shared/constants'

type Statement = { Effect: string; Action: string | string[]; Resource?: unknown; Condition?: unknown }
type Resource = { Type: string; Properties: { Roles?: unknown; PolicyDocument?: { Statement: Statement[] } } }

/**
 * What the sweep may do to the `Workspace` row, as CloudFormation would be
 * asked for it (#159).
 *
 * The row holds `adminCount` and the transfer hold beside the place the
 * keyword recount keeps, and the sweep must only ever write the place. That is
 * the grant's job, not the handler's, so this reads the grant: synthesised as
 * a branch, the way DEVELOPMENT.md shows, which needs no AWS account. Whether
 * IAM enforces the condition as written is a deploy check.
 */
describe('the IAM the sweep is given on the Workspace row', () => {
  let statements: Statement[]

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
      const data = readdirSync(out).find((file) => /data[0-9A-F]{8}\.nested\.template\.json$/.test(file))
      if (!data) throw new Error('no data stack template was synthesised')
      const resources = (JSON.parse(readFileSync(join(out, data), 'utf8')) as { Resources: Record<string, Resource> })
        .Resources
      statements = Object.values(resources)
        .filter(
          (resource) =>
            resource.Type === 'AWS::IAM::Policy' &&
            JSON.stringify(resource.Properties.Roles ?? []).includes('reconcileartifactslambda'),
        )
        .flatMap((resource) => resource.Properties.PolicyDocument!.Statement)
    } finally {
      rmSync(out, { recursive: true, force: true })
    }
  }, 240_000)

  /** The statements naming the `Workspace` table, by the table ARN the template refers to. */
  const onWorkspace = () =>
    statements.filter((statement) => /amplifyDataWorkspaceWorkspaceTable/.test(JSON.stringify(statement.Resource)))
  const actionsOf = (statement: Statement) => ([] as string[]).concat(statement.Action)

  it('lets it update the row only for the two places, the active-order mark and the key, and hand back nothing else', () => {
    const updates = onWorkspace().filter((statement) => actionsOf(statement).includes('dynamodb:UpdateItem'))
    expect(updates).toHaveLength(1)
    expect(actionsOf(updates[0]!)).toEqual(['dynamodb:UpdateItem'])
    expect(updates[0]).toMatchObject({ Effect: 'Allow' })
    expect(updates[0]!.Condition).toEqual({
      'ForAllValues:StringEquals': { 'dynamodb:Attributes': ['workspaceId', KEYWORD_RECOUNT_PLACE, ACTIVE_ORDER_FILLED, ACTIVE_ORDER_PLACE] },
      StringEquals: { 'dynamodb:ReturnValues': ['NONE', 'UPDATED_OLD', 'UPDATED_NEW'] },
    })
  })

  it('gives it no other write on the row', () => {
    const actions = onWorkspace().flatMap(actionsOf).sort()
    expect(actions).toEqual(['dynamodb:GetItem', 'dynamodb:UpdateItem'])
    // Nor a wildcard grant that would cover the row some other way.
    for (const statement of statements) {
      for (const action of actionsOf(statement)) expect(action).not.toMatch(/^dynamodb:\*$|^\*$/)
    }
  })
})

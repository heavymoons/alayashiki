import { execFileSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { beforeAll, describe, expect, it } from 'vitest'

import { TRIGGER_MUTATIONS } from './trigger-operations'

const HANDLERS: Record<keyof typeof TRIGGER_MUTATIONS, string> = {
  preSignUp: fileURLToPath(new URL('./pre-sign-up/handler.ts', import.meta.url)),
  postConfirmation: fileURLToPath(new URL('./post-confirmation/handler.ts', import.meta.url)),
}

/**
 * What each trigger may call is a list, and the list is only right while it
 * names what the handler calls (#140). One it leaves out is denied at sign-up,
 * which a deployed workspace finds out from somebody who could not register.
 */
describe('the operations each Cognito trigger calls', () => {
  it.each(Object.keys(HANDLERS) as (keyof typeof TRIGGER_MUTATIONS)[])('are what %s is allowed', (name) => {
    const source = readFileSync(HANDLERS[name], 'utf8')
    const called = [...source.matchAll(/client\.mutations\.([A-Za-z]+)/g)].map((match) => match[1])
    expect([...new Set(called)].sort()).toEqual([...TRIGGER_MUTATIONS[name]].sort())
    // Only mutations are scoped; a query or a model call would be denied too.
    expect(source).not.toMatch(/client\.(queries|models|subscriptions)\./)
  })
})

type Statement = { Effect: string; Action: string | string[]; Resource?: unknown; NotResource?: unknown }
type Resource = { Type: string; Properties: { Roles?: unknown; PolicyDocument?: { Statement: Statement[] } } }

/**
 * The deny, as CloudFormation would be asked for it.
 *
 * The backend is synthesised the way DEVELOPMENT.md shows, as a branch, which
 * needs no AWS account: what this checks is the template, not whether IAM
 * enforces it. That a trigger still does its job under it is a deploy check.
 */
describe('the IAM a Cognito trigger is given for the data API', () => {
  let resources: Record<string, Resource>

  beforeAll(() => {
    // The synthesised assets are tens of megabytes, so the directory goes as
    // soon as the one template is read — whether the synth worked or not.
    const out = mkdtempSync(join(tmpdir(), 'alayashiki-synth-'))
    try {
      execFileSync('npx', ['tsx', fileURLToPath(new URL('../backend.ts', import.meta.url))], {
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
      resources = (JSON.parse(readFileSync(join(out, data), 'utf8')) as { Resources: Record<string, Resource> }).Resources
    } finally {
      rmSync(out, { recursive: true, force: true })
    }
  }, 240_000)

  /** The role a policy is attached to, by the trigger's name in the reference CloudFormation makes for it. */
  const rolesOf = (resource: Resource) => JSON.stringify(resource.Properties.Roles ?? [])
  const lambdaName = { preSignUp: 'presignuplambda', postConfirmation: 'postconfirmationlambda' } as const

  /** A field ARN as the template writes it: the API's ARN, joined to the path. */
  const fieldArn = (field: string) => ({
    'Fn::Join': ['', [{ 'Fn::GetAtt': [expect.stringMatching(/^amplifyDataGraphQLAPI/), 'Arn'] }, `/types/Mutation/fields/${field}`]],
  })

  it.each(Object.keys(lambdaName) as (keyof typeof lambdaName)[])(
    'denies %s every data API operation but its own',
    (name) => {
      const denies = Object.values(resources).filter(
        (resource) =>
          resource.Type === 'AWS::IAM::Policy' &&
          rolesOf(resource).includes(lambdaName[name]) &&
          resource.Properties.PolicyDocument!.Statement.some((statement) => statement.Effect === 'Deny'),
      )
      expect(denies).toHaveLength(1)
      const [statement] = denies[0]!.Properties.PolicyDocument!.Statement
      expect(statement).toMatchObject({ Effect: 'Deny', Action: 'appsync:GraphQL' })
      expect(statement!.Resource).toBeUndefined()
      const notResources = ([] as unknown[]).concat(statement!.NotResource)
      expect(notResources).toEqual(TRIGGER_MUTATIONS[name].map(fieldArn))
    },
  )

  it.each(Object.keys(lambdaName) as (keyof typeof lambdaName)[])(
    'keeps the grant Amplify gives %s, which its data client is configured from',
    (name) => {
      // The deny narrows this; without the grant there is no endpoint, no model
      // introspection to read, and nothing for the deny to narrow.
      const grants = Object.entries(resources).filter(
        ([id, resource]) =>
          id.startsWith('GraphqlAccessPolicy') && resource.Type === 'AWS::IAM::Policy' && rolesOf(resource).includes(lambdaName[name]),
      )
      expect(grants).toHaveLength(1)
      const actions = grants[0]![1].Properties.PolicyDocument!.Statement.flatMap((statement) => statement.Action)
      expect(actions).toEqual(expect.arrayContaining(['appsync:GraphQL', 's3:GetObject']))
    },
  )
})

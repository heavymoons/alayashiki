import { execFileSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { beforeAll, describe, expect, it } from 'vitest'

type Statement = {
  Effect: string
  Action?: string | string[]
  Resource?: unknown
  Condition?: unknown
  Principal?: unknown
}
type Resource = { Type: string; Properties: { Roles?: unknown; PolicyDocument?: { Statement: Statement[] } } }

/**
 * What the objects function may do under `files/`, and what nobody may, as
 * CloudFormation would be asked for it (#231).
 *
 * A file's purge deletes every stored version of one key by version id and
 * leaves a placeholder that nothing may write over. Two halves of that are
 * grants rather than code: the function holds no plain `DeleteObject` — which
 * on a versioned bucket only adds a delete marker — and the bucket refuses an
 * unconditional `PutObject` under `files/` from anybody. Synthesised as a
 * branch, as `reconcile/grants.test.ts` does, which needs no AWS account.
 * Whether S3 enforces the condition keys as written is a deploy check.
 */
describe('the grants a file purge rests on', () => {
  let objectsStatements: Statement[]
  let bucketStatements: Statement[]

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
      const resources = readdirSync(out)
        .filter((file) => file.endsWith('.template.json'))
        .flatMap((file) =>
          Object.values((JSON.parse(readFileSync(join(out, file), 'utf8')) as { Resources?: Record<string, Resource> }).Resources ?? {}),
        )
      // The objects role holds more than one inline policy can: CDK moves what
      // does not fit into `AWS::IAM::ManagedPolicy` overflow policies attached
      // to the same role, so both kinds are read.
      objectsStatements = resources
        .filter(
          (resource) =>
            (resource.Type === 'AWS::IAM::Policy' || resource.Type === 'AWS::IAM::ManagedPolicy') &&
            JSON.stringify(resource.Properties.Roles ?? []).includes('objectslambda'),
        )
        .flatMap((resource) => resource.Properties.PolicyDocument?.Statement ?? [])
      bucketStatements = resources
        .filter((resource) => resource.Type === 'AWS::S3::BucketPolicy')
        .flatMap((resource) => resource.Properties.PolicyDocument?.Statement ?? [])
      if (objectsStatements.length === 0) throw new Error('no IAM statements for the objects role were synthesised')
      if (bucketStatements.length === 0) throw new Error('no bucket policy was synthesised')
    } finally {
      rmSync(out, { recursive: true, force: true })
    }
  }, 240_000)

  const actionsOf = (statement: Statement) => ([] as string[]).concat(statement.Action ?? [])
  const s3Actions = () => objectsStatements.flatMap(actionsOf).filter((action) => action.startsWith('s3:'))

  it('lets the objects function delete a version, read one, and list versions under files/ only', () => {
    const onFiles = objectsStatements.filter((statement) => JSON.stringify(statement.Resource).includes('/files/*'))
    expect(onFiles.flatMap(actionsOf).sort()).toEqual(
      ['s3:DeleteObjectVersion', 's3:GetObject', 's3:GetObjectVersion', 's3:PutObject'].sort(),
    )
    const listing = objectsStatements.filter((statement) => actionsOf(statement).includes('s3:ListBucketVersions'))
    expect(listing).toHaveLength(1)
    // A one-value condition may be rendered as the value or as a list of it.
    const prefix = (listing[0]!.Condition as { StringLike?: Record<string, unknown> } | undefined)?.StringLike?.['s3:prefix']
    expect(([] as unknown[]).concat(prefix)).toEqual(['files/*'])
  })

  it('gives it no plain delete, no listing of keys, and no wildcard', () => {
    expect(s3Actions()).not.toContain('s3:DeleteObject')
    expect(s3Actions()).not.toContain('s3:ListBucket')
    for (const action of objectsStatements.flatMap(actionsOf)) expect(action).not.toMatch(/^s3:\*$|^\*$/)
  })

  it('refuses everybody a PutObject under files/ that carries neither If-None-Match nor If-Match', () => {
    const denies = bucketStatements.filter(
      (statement) => statement.Effect === 'Deny' && actionsOf(statement).includes('s3:PutObject'),
    )
    expect(denies).toHaveLength(1)
    expect(actionsOf(denies[0]!)).toEqual(['s3:PutObject'])
    expect(denies[0]!.Effect).toBe('Deny')
    expect(JSON.stringify(denies[0]!.Resource)).toContain('/files/*')
    expect(JSON.stringify(denies[0]!.Principal)).toContain('*')
    expect(denies[0]!.Condition).toEqual({ Null: { 's3:if-none-match': 'true', 's3:if-match': 'true' } })
  })
})

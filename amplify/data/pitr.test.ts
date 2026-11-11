import { execFileSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { beforeAll, describe, expect, it } from 'vitest'

type Resource = { Type: string; Properties: Record<string, unknown> }

/** Every model the schema declares, read from its source the way schema-drift does. */
const models = () =>
  [...readFileSync(fileURLToPath(new URL('./resource.ts', import.meta.url)), 'utf8').matchAll(/^ {4}([A-Z][A-Za-z]+): a\s*\n\s*\.model\(/gm)].map(
    (match) => match[1]!,
  )

/**
 * Every table is restorable to a point in time (#85).
 *
 * Read from the synthesised template, as a branch deploys it, which needs no
 * AWS account. That the table manager applies it in place is the library's;
 * that it is asked for, on every table, is this.
 */
describe('point-in-time recovery', () => {
  let tables: { name: string; resource: Resource }[]

  beforeAll(() => {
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
      tables = readdirSync(out)
        .filter((file) => file.endsWith('.template.json'))
        .flatMap((file) =>
          Object.entries((JSON.parse(readFileSync(join(out, file), 'utf8')) as { Resources?: Record<string, Resource> }).Resources ?? {})
            .filter(([, resource]) => resource.Type === 'Custom::AmplifyDynamoDBTable')
            .map(([name, resource]) => ({ name, resource })),
        )
    } finally {
      rmSync(out, { recursive: true, force: true })
    }
  }, 240_000)

  it('finds a table for every model, so the check below covers them all', () => {
    expect(models().length).toBeGreaterThan(10)
    expect(tables).toHaveLength(models().length)
  })

  it('is on for every table', () => {
    const off = tables.filter(
      ({ resource }) =>
        (resource.Properties.pointInTimeRecoverySpecification as { pointInTimeRecoveryEnabled?: boolean } | undefined)
          ?.pointInTimeRecoveryEnabled !== true,
    )
    expect(off.map(({ name }) => name)).toEqual([])
  })
})

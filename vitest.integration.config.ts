import { availableParallelism } from 'node:os'

import { defineConfig } from 'vitest/config'

/**
 * How the integration suite is run, and why it is not run under the defaults.
 *
 * These tests talk to a database over a socket, and every file running at that
 * moment is talking to the same single instance of it. Five seconds is a budget
 * for a pure function; here it is the reason a suite passes on an idle machine
 * and fails on a loaded one, with nothing wrong in the code either time. So the
 * default for a test is sixty seconds, and only something that needs longer
 * than that says so for itself.
 *
 * The hook budget is larger again because each file's `beforeAll` readies every
 * table in `amplify/testing/tables.ts` — fifteen of them, one at a time — before
 * the first test in that file runs, against the same instance every other file
 * is busy with. In a run that holds the lock `global-setup.ts` takes, that is
 * mostly emptying the tables the same file left in the previous run; without
 * it, or the first time a file runs against a database, it is creating them,
 * which is what stalls everyone else (#194).
 *
 * The teardown budget is larger than Vitest's ten seconds because that
 * teardown releases the lock only once every worker that used a kept table has
 * exited, and Vitest gives a worker up to sixty seconds to stop before it kills
 * it. Workers that exit when asked, which is all of them so far, cost nothing.
 *
 * And at most four files at once, because the database is what they wait on,
 * not the CPU (#194). More workers do not make one DynamoDB Local answer
 * faster: on a ten-core machine the default nine ran the suite no sooner than
 * four (437–543 s against 431–432 s), with every request queued longer: every
 * full run at nine had a test or a hook run out of time, and at four, with
 * tables still created per file, one run in two did. Where there are fewer
 * cores the default is fewer still, and is kept.
 */
const MAX_WORKERS = Math.max(1, Math.min(4, availableParallelism() - 1))

export default defineConfig({
  test: {
    include: ['**/*.integration.test.ts'],
    exclude: ['node_modules/**', '.next/**', 'out/**', '.amplify/**'],
    testTimeout: 60_000,
    hookTimeout: 120_000,
    teardownTimeout: 90_000,
    maxWorkers: MAX_WORKERS,
    globalSetup: ['amplify/testing/global-setup.ts'],
  },
})

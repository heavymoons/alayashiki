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
 * The hook budget is larger again because each file's `beforeAll` creates every
 * table in `amplify/testing/tables.ts` — fourteen of them, one at a time — before
 * the first test in that file runs, against the same instance every other file
 * is busy with.
 *
 * And at most four files at once (#194). What the suite waits on is the
 * database, not the CPU: while DynamoDB Local creates a table, requests to
 * every other table stall, and a run creates around a hundred sets, so more
 * workers only queue more requests behind each stall. On a ten-core machine
 * the default nine ran out of a test's minute in three full runs of four and
 * of a hook's two minutes in two; at four, in six runs, no hook ran out and one
 * test did. Where there are fewer cores the default is fewer still, and is kept
 * — CI runs three. It does not keep the tests with a wall-clock bound of their
 * own inside it: #194 lists the ones seen.
 */
const MAX_WORKERS = Math.max(1, Math.min(4, availableParallelism() - 1))
export default defineConfig({
  test: {
    include: ['**/*.integration.test.ts'],
    exclude: ['node_modules/**', '.next/**', 'out/**', '.amplify/**'],
    testTimeout: 60_000,
    hookTimeout: 120_000,
    maxWorkers: MAX_WORKERS,
  },
})

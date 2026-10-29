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
 * table in `amplify/testing/tables.ts` — twenty-seven of them, one at a time — before
 * the first test in that file runs, against the same instance every other file
 * is busy with.
 */
export default defineConfig({
  test: {
    include: ['**/*.integration.test.ts'],
    exclude: ['node_modules/**', '.next/**', 'out/**', '.amplify/**'],
    testTimeout: 60_000,
    hookTimeout: 120_000,
  },
})

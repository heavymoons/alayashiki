/**
 * Checks an export archive on disk, with no AWS anywhere.
 *
 *   aws s3 sync s3://<bucket>/exports/<exportId>/ ./backup/
 *   pnpm export:verify ./backup
 *   pnpm export:verify ./backup --accept-missing
 *
 * Everything it decides is `verifyArchive` in `amplify/shared/export-format.ts`,
 * the same function an import runs before it writes anything. This only reads
 * files and prints what that function found, so a copy that passes here is a
 * copy the import would accept, and one that fails says where and why.
 *
 * **What the exit code says.**
 *
 * - `0`: the archive is sound and complete — or sound, records `ready` files
 *   it does not carry, and `--accept-missing` was given. Files that were never
 *   uploaded are listed as information and never change the code.
 * - `1`: something is wrong with the archive; every problem is listed.
 * - `2`: it was not run with a directory.
 * - `3`: the archive is sound and **incomplete**: its export was told to
 *   finish without some `ready` files whose bytes were missing or of another
 *   size (`acceptMissingFiles`), and they are listed. It is the archive the
 *   export said it was, and not a whole backup of the workspace.
 *
 * `progress.json` sits beside the archive after a sync and is not part of it;
 * nothing that the manifest does not list is read.
 */
import { readFile } from 'node:fs/promises'
import { resolve, sep } from 'node:path'

import { isMissingFile, verifyArchive } from '../amplify/shared/export-format'
import type { ArchiveFileNotCarried } from '../amplify/shared/export-format'

const EXIT_OK = 0
const EXIT_BROKEN = 1
const EXIT_USAGE = 2
const EXIT_INCOMPLETE = 3

const describe = (entry: ArchiveFileNotCarried): string =>
  `- file ${entry.fileId} ${JSON.stringify(entry.name)} (${entry.sizeBytes} bytes) on page ${entry.pageId}: ` +
  (entry.reason === 'size-mismatch'
    ? `size mismatch, the bucket held ${String(entry.foundBytes)} bytes`
    : entry.reason === 'missing'
      ? 'missing, its bytes were not in the bucket'
      : 'never uploaded')

const main = async (): Promise<number> => {
  const args = process.argv.slice(2)
  const acceptMissing = args.includes('--accept-missing')
  const targets = args.filter((arg) => arg !== '--accept-missing')
  const target = targets[0]
  if (!target || targets.length > 1 || target.startsWith('--')) {
    console.error('usage: pnpm export:verify <directory holding manifest.json> [--accept-missing]')
    return EXIT_USAGE
  }
  const root = resolve(target)

  const result = await verifyArchive(async (path) => {
    const full = resolve(root, path)
    // The verifier refuses unsafe paths itself; this is the second lock on the
    // same door, because this is the side that touches the disk.
    if (!full.startsWith(root + sep)) return undefined
    try {
      return await readFile(full)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
  })

  if (!result.ok) {
    console.error(`FAILED: ${result.problems.length} problem(s) in ${root}`)
    for (const { path, problem } of result.problems) console.error(`- ${path}: ${problem}`)
    return EXIT_BROKEN
  }

  const manifest = result.manifest!
  const missing = result.notCarried.filter(isMissingFile)
  const neverUploaded = result.notCarried.filter((entry) => !isMissingFile(entry))

  if (missing.length > 0) {
    const lines = [
      `INCOMPLETE: export ${manifest.exportId} is sound, and does not carry ${missing.length} file(s) that were` +
        ' ready in the workspace. Its export was told to finish without them (acceptMissingFiles); restoring it' +
        ' restores everything else and not these:',
      ...missing.map(describe),
    ]
    if (!acceptMissing) {
      for (const line of lines) console.error(line)
      console.error('Pass --accept-missing to accept this archive as it is.')
      return EXIT_INCOMPLETE
    }
    for (const line of lines) console.warn(line)
    console.warn('Accepted as it is (--accept-missing).')
  }

  console.log(`ok: export ${manifest.exportId} (format ${manifest.formatVersion}), ${manifest.files.length} files`)
  console.log(JSON.stringify(manifest.counts))
  if (neverUploaded.length > 0) {
    console.log(`${neverUploaded.length} file(s) not carried because they were never usable:`)
    for (const entry of neverUploaded) console.log(describe(entry))
  }
  return EXIT_OK
}

process.exitCode = await main()

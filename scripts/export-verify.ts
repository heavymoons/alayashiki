/**
 * Checks an export archive on disk, with no AWS anywhere.
 *
 *   aws s3 sync s3://<bucket>/exports/<exportId>/ ./backup/
 *   pnpm export:verify ./backup
 *
 * Everything it decides is `verifyArchive` in `amplify/shared/export-format.ts`,
 * the same function an import runs before it writes anything. This only reads
 * files and prints what that function found, so a copy that passes here is a
 * copy the import would accept, and one that fails says where and why.
 *
 * `progress.json` sits beside the archive after a sync and is not part of it;
 * nothing that the manifest does not list is read.
 */
import { readFile } from 'node:fs/promises'
import { resolve, sep } from 'node:path'

import { verifyArchive } from '../amplify/shared/export-format'

const main = async (): Promise<number> => {
  const target = process.argv[2]
  if (!target) {
    console.error('usage: pnpm export:verify <directory holding manifest.json>')
    return 2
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

  if (result.ok) {
    const manifest = result.manifest!
    console.log(`ok: export ${manifest.exportId} (format ${manifest.formatVersion}), ${manifest.files.length} files`)
    console.log(JSON.stringify(manifest.counts))
    return 0
  }

  console.error(`FAILED: ${result.problems.length} problem(s) in ${root}`)
  for (const { path, problem } of result.problems) console.error(`- ${path}: ${problem}`)
  return 1
}

process.exitCode = await main()

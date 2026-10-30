/**
 * One deployment, its bucket and the real handlers, for the export suites.
 *
 * The same deployment the import suites build, because what an export reads is
 * what the page fields write and nothing else: one fixture that writes pages
 * the way production does is one place where "the way production does" can be
 * wrong. Described as personal, because an export refuses anything else.
 */
import { describeWorkspaceRow, startDeployment } from '../import/fixture'
import type { Deployment } from '../import/fixture'

export {
  archiveOf,
  commentOn,
  createPage,
  deletePage,
  deleteToCompletion,
  editPage,
  expireLease,
  exportOnFrom,
  exportToCompletion,
  failureOf,
  json,
  leaveALeaseBehind,
  setCommentStatus,
  setStatus,
  verifyFiles,
  workspaceRow,
} from '../import/fixture'
export type { Deployment, Written } from '../import/fixture'

export const OWNER = 'member-owner'

export const startExportFixture = async (name: string): Promise<Deployment> => {
  const fx = await startDeployment(name, OWNER)
  await describeWorkspaceRow(fx, { label: 'mine', purpose: 'personal', projectScope: ['alayashiki'] })
  return fx
}

/** Every version and delete marker left under an export's prefix. */
export const versionsUnder = (fx: Deployment, exportId: string): number =>
  fx.fake
    .keys()
    .filter((key) => key.startsWith(`exports/${exportId}/`))
    .reduce((n, key) => n + fx.fake.versions(key).length, 0)

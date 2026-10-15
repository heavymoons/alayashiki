import { defineStorage } from '@aws-amplify/backend'

/**
 * Where file bodies live once they outgrow a DynamoDB item.
 *
 * No access rules are declared, and that is the point: nothing reaches this
 * bucket on its own. Every read and write happens through a short-lived
 * presigned URL issued by a function that has already resolved a `Member`, so
 * bytes stay behind the same single authenticated surface the rows are behind.
 */
export const storage = defineStorage({
  name: 'alayashikiArtifacts',
  /*
   * The bucket is not taken down with the app.
   *
   * Without this, deleting the app — one action in the console — empties the
   * bucket and removes it, because the construct asks for `DESTROY` and
   * `autoDeleteObjects` unless told otherwise. What goes with it is every
   * file's bytes, every body too large to have stayed in its item, and any
   * archive an export left under `exports/`.
   *
   * That archive is the part worth keeping, and the reason this is set: it is
   * the one thing that reads back into a new deployment. The rows still go with
   * the stack, so this is not a way to undo a deletion — a workspace survives
   * because somebody exported it, not because the bucket outlived the app. What
   * it prevents is deleting the app and finding the archive deleted too.
   *
   * A sandbox ignores it, which is what `pnpm sandbox:delete` needs: the
   * construct warns and deletes anyway. Only a branch deployment keeps it.
   *
   * It leaves the bucket behind to pay for, and deploying the same app and
   * branch again may ask for a name that is taken. `SETUP.md` says so where
   * somebody is about to delete the app.
   */
  keepOnDelete: true,
})

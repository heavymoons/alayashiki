/**
 * Asking again while an answer is empty but says there is more.
 *
 * No React and no network, so that the stopping rules can be tested alone.
 *
 * A search that reads titles in order (`listDerivedPages` with `contains`)
 * counts what it *read*, not what it found, so an answer can be empty and still
 * carry a cursor. Shown as it is, that is an empty list with only *More* under
 * it, when matches may lie further on.
 */
export type Answer<T> = { items: readonly T[]; cursor?: string | null }

/**
 * Asks from `cursor` on, and again from each cursor an empty answer returns,
 * until something is found, nothing is left, or `maxCalls` have been made.
 *
 * It stops at the first answer that has an item — what it found is not
 * extended with a further read — and hands back the cursor that answer
 * returned, `undefined` once nothing is left. A failed `ask` throws out of
 * here, with what was collected dropped: the caller asks again from where it
 * was.
 */
export const readUntilFound = async <T>(
  ask: (cursor: string | null) => Promise<Answer<T>>,
  cursor: string | null,
  maxCalls: number,
): Promise<{ items: T[]; cursor: string | undefined }> => {
  const items: T[] = []
  let next: string | null = cursor
  let last: string | undefined
  for (let call = 0; call < maxCalls; call += 1) {
    const answer = await ask(next)
    items.push(...answer.items)
    last = answer.cursor ?? undefined
    if (items.length > 0 || last === undefined) break
    next = last
  }
  return { items, cursor: last }
}

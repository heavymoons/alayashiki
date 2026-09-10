import { describe, expect, it } from 'vitest'

import { DUE_AT_SENTINEL, INLINE_CONTENT_LIMIT_BYTES, LEGACY_DUE_AT_SENTINEL } from './constants'
import { storesInline, utf8ByteLength } from './content'
import {
  actorSk,
  addressedTag,
  apiKeyIdPk,
  apiKeyMemberSk,
  findingCurrentPk,
  kindTitlePk,
  kindUpdatedPk,
  kindUpdatedSk,
  linkTag,
  normalizeName,
  parentNamePk,
  parentNameSk,
  participantTag,
  statusDuePk,
  statusDueSk,
  tagPk,
  tagSk,
  workspaceObjectId,
  wsUpdatedPk,
  wsUpdatedSk,
} from './keys'

describe('partition keys carry the workspace', () => {
  it('names the workspace in every key addressing workspace-scoped data', () => {
    expect(wsUpdatedPk('ws-default')).toBe('WS#ws-default')
    expect(kindUpdatedPk('ws-default', 'note')).toBe('WS#ws-default#KIND#note')
    expect(kindTitlePk('ws-default', 'task')).toBe('WS#ws-default#KIND#task')
    expect(statusDuePk('ws-default', 'next')).toBe('WS#ws-default#STATUS#next')
    expect(parentNamePk('ws-default', 'root')).toBe('WS#ws-default#PARENT#root')
    expect(tagPk('ws-default', 'project:x')).toBe('WS#ws-default#TAG#project:x')
    expect(apiKeyIdPk('ws-default', 'key-1')).toBe('WS#ws-default#KEY#key-1')
  })

  it('scopes revision history by workspace and object together', () => {
    expect(workspaceObjectId('ws-default', 'obj-1')).toBe('ws-default#obj-1')
  })
})

describe('time-ordered sort keys end in the item id', () => {
  // Two items written in the same millisecond must stay distinguishable to a
  // cursor. Without the id suffix one of them is silently skipped.
  const sameMs = '2026-08-28T00:00:00.000Z'

  it('distinguishes objects updated in the same millisecond', () => {
    expect(wsUpdatedSk(sameMs, 'obj-a')).not.toBe(wsUpdatedSk(sameMs, 'obj-b'))
    expect(kindUpdatedSk(sameMs, 'obj-a')).not.toBe(kindUpdatedSk(sameMs, 'obj-b'))
    expect(tagSk(sameMs, 'obj-a')).not.toBe(tagSk(sameMs, 'obj-b'))
  })

  it('distinguishes revisions and keys created in the same millisecond', () => {
    expect(actorSk(sameMs, 'rev-a')).not.toBe(actorSk(sameMs, 'rev-b'))
    expect(apiKeyMemberSk(sameMs, 'key-a')).not.toBe(apiKeyMemberSk(sameMs, 'key-b'))
  })

  it('sorts lexicographically in the order the caller consumes', () => {
    const earlier = wsUpdatedSk('2026-08-28T00:00:00.000Z', 'obj-b')
    const later = wsUpdatedSk('2026-08-28T00:00:01.000Z', 'obj-a')
    expect([later, earlier].sort()).toEqual([earlier, later])
  })
})

describe('undated tasks stay in byStatusDue', () => {
  const AT = '2026-08-30T00:00:00.000Z'

  it('sorts a task with no due date under the sentinel', () => {
    expect(statusDueSk(undefined, AT, 0, 'obj-1')).toBe(`${DUE_AT_SENTINEL}#${AT}#00#obj-1`)
    expect(statusDueSk(null, AT, 0, 'obj-1')).toBe(`${DUE_AT_SENTINEL}#${AT}#00#obj-1`)
  })

  it('sorts every dated task ahead of every undated one', () => {
    const dated = statusDueSk('2099-01-01', AT, 0, 'obj-1')
    const undated = statusDueSk(null, AT, 0, 'obj-0')
    expect([undated, dated].sort()).toEqual([dated, undated])
  })

  it('keeps undated last against the sentinel it used to carry', () => {
    // Both sentinels are in the index until the migration has run, and what
    // matters is not which of the two comes first but that neither of them
    // comes before a dated task. An undated one that stopped sorting last would
    // land in the middle of the dates.
    const dated = statusDueSk('2099-01-01', AT, 0, 'obj-1')
    const legacyDated = statusDueSk('2099-01-01T00:00:00.000Z', AT, 0, 'obj-2')
    const undated = statusDueSk(null, AT, 0, 'obj-0')
    const legacyUndated = statusDueSk(LEGACY_DUE_AT_SENTINEL, AT, 0, 'obj-3')
    expect([legacyUndated, undated, legacyDated, dated].sort()).toEqual([
      dated,
      legacyDated,
      undated,
      legacyUndated,
    ])
  })

  it('orders undated tasks by when they were captured, oldest first', () => {
    const older = statusDueSk(null, '2026-08-29T00:00:00.000Z', 0, 'zzz')
    const newer = statusDueSk(null, '2026-08-30T00:00:00.000Z', 0, 'aaa')
    // Ids sort the other way round, which is exactly what must not decide this.
    expect([newer, older].sort()).toEqual([older, newer])
  })

  it('keeps one capture in input order, though every item shares a createdAt', () => {
    // The whole batch is one transaction and one instant. Without `seq` these
    // would fall back to random id order.
    const first = statusDueSk(null, AT, 0, 'zzz')
    const second = statusDueSk(null, AT, 1, 'aaa')
    expect([second, first].sort()).toEqual([first, second])
  })

  it('orders the two forms of one date by the day, whichever way it is spelled', () => {
    /*
     * The property the migration rests on: both forms may be in the index at
     * once, and the day is decided by the ten characters they share. The day
     * before sorts before both spellings of the day, and the day after sorts
     * after both — so a listing read while the table is half converted is still
     * in date order.
     */
    const before = statusDueSk('2026-09-01T00:00:00.000Z', AT, 0, 'obj-before')
    const day = statusDueSk('2026-09-02', AT, 0, 'obj-day')
    const instant = statusDueSk('2026-09-02T00:00:00.000Z', AT, 0, 'obj-instant')
    const after = statusDueSk('2026-09-03', AT, 0, 'obj-after')

    expect([after, instant, day, before].sort()).toEqual([before, day, instant, after])
  })

  it('pads the position so ten does not sort before two', () => {
    const second = statusDueSk(null, AT, 2, 'obj')
    const tenth = statusDueSk(null, AT, 10, 'obj')
    expect([tenth, second].sort()).toEqual([second, tenth])
  })
})

describe('normalizeName', () => {
  // Locale-sensitive case folding, width normalization and kana handling are
  // called out in the Data Model as requiring explicit tests.
  it('applies NFKC width normalization', () => {
    expect(normalizeName('ＦＩＬＥ')).toBe('file')
    expect(normalizeName('ｶﾀｶﾅ')).toBe('カタカナ')
  })

  it('case-folds and trims', () => {
    expect(normalizeName('  Notes.MD  ')).toBe('notes.md')
  })

  it('preserves kana distinctions that are not width or case', () => {
    // NFKC folds half-width kana into full width, but never kana into kana.
    expect(normalizeName('ひらがな')).not.toBe(normalizeName('カタカナ'))
    expect(normalizeName('が')).toBe(normalizeName('が'.normalize('NFD')))
  })

  it('does not fold different names together', () => {
    expect(normalizeName('設計メモ')).not.toBe(normalizeName('設計ノート'))
  })

  it('leaves the display value free to differ from its key', () => {
    const title = '  Design Notes  '
    expect(normalizeName(title)).toBe('design notes')
    expect(title).toBe('  Design Notes  ')
  })
})

describe('parentNameSk', () => {
  it('orders siblings by normalized name and stays unique per object', () => {
    expect(parentNameSk('a.txt', 'obj-1')).toBe('a.txt#obj-1')
    // Names are not unique within a directory in the first slice; ids are.
    expect(parentNameSk('a.txt', 'obj-1')).not.toBe(parentNameSk('a.txt', 'obj-2'))
  })
})

describe('machine-maintained tag namespaces', () => {
  it('keeps the three namespaces distinct', () => {
    expect(participantTag('m-1')).toBe('userId:m-1')
    expect(addressedTag('m-1')).toBe('user:m-1')
    expect(linkTag('obj-1')).toBe('objectId:obj-1')
    expect(new Set([participantTag('m-1'), addressedTag('m-1')]).size).toBe(2)
  })
})

describe('the inline storage boundary', () => {
  it('measures UTF-8 bytes, not characters', () => {
    expect(utf8ByteLength('abc')).toBe(3)
    expect(utf8ByteLength('日本語')).toBe(9)
  })

  it('stores inline at the limit and spills to S3 past it', () => {
    const atLimit = 'a'.repeat(INLINE_CONTENT_LIMIT_BYTES)
    expect(storesInline(atLimit)).toBe(true)
    expect(storesInline(`${atLimit}a`)).toBe(false)
  })

  it('spills Japanese text three times sooner than its character count suggests', () => {
    const japanese = 'あ'.repeat(Math.floor(INLINE_CONTENT_LIMIT_BYTES / 3) + 1)
    expect(japanese.length).toBeLessThan(INLINE_CONTENT_LIMIT_BYTES)
    expect(storesInline(japanese)).toBe(false)
  })
})

describe('the finding index key', () => {
  it('tells two different anchors apart when one of them contains the separator', () => {
    // The one composite key here whose components are both free-form. A `url:`
    // tag may hold anything, `#` included, so without the anchor's length in
    // the key these two would be the same string — and one finding would retire
    // another it has nothing to do with.
    const one = findingCurrentPk('w', 'url:a', 'research', 'research#b')
    const other = findingCurrentPk('w', 'url:a#research', 'research', 'b')
    expect(one).not.toBe(other)
  })

  it('gives the same three components the same key every time', () => {
    expect(findingCurrentPk('w', 'repo:x', 'plan', 'rollout')).toBe(
      findingCurrentPk('w', 'repo:x', 'plan', 'rollout'),
    )
  })

  it('keeps a finding with no subject in a partition of its own', () => {
    expect(findingCurrentPk('w', 'repo:x', 'plan', '')).not.toBe(
      findingCurrentPk('w', 'repo:x', 'plan', 'rollout'),
    )
  })
})

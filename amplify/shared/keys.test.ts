import { describe, expect, it } from 'vitest'

import { utf8ByteLength } from './content'
import { actorSk, apiKeyIdPk, apiKeyMemberSk, normalizeName, wsUpdatedPk, wsUpdatedSk } from './keys'

describe('partition keys carry the workspace', () => {
  it('names the workspace in every key addressing workspace-scoped data', () => {
    expect(wsUpdatedPk('ws-default')).toBe('WS#ws-default')
    expect(apiKeyIdPk('ws-default', 'key-1')).toBe('WS#ws-default#KEY#key-1')
  })
})

describe('time-ordered sort keys end in the item id', () => {
  // Two items written in the same millisecond must stay distinguishable to a
  // cursor. Without the id suffix one of them is silently skipped.
  const sameMs = '2026-08-28T00:00:00.000Z'

  it('distinguishes objects updated in the same millisecond', () => {
    expect(wsUpdatedSk(sameMs, 'obj-a')).not.toBe(wsUpdatedSk(sameMs, 'obj-b'))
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

describe('how a body is measured', () => {
  it('measures UTF-8 bytes, not characters', () => {
    expect(utf8ByteLength('abc')).toBe(3)
    expect(utf8ByteLength('日本語')).toBe(9)
  })

})


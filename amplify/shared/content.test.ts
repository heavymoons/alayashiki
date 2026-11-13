import { describe, expect, it } from 'vitest'

import { clampBytes, oneLine, utf8ByteLength } from './content'

// Built from code points rather than written as escapes: a source file that
// holds a literal U+2028 or U+0085 is one that editors and tools mangle.
const NEL = String.fromCharCode(0x85)
const LINE_SEPARATOR = String.fromCharCode(0x2028)
const PARAGRAPH_SEPARATOR = String.fromCharCode(0x2029)
const ELLIPSIS = '…'
const EMOJI = '\u{1F600}'

/** No half of a surrogate pair anywhere in it. */
const wellFormed = (text: string) => !/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(text)

describe('oneLine', () => {
  it.each([
    ['NUL', '\u0000'],
    ['ESC', '\u001b'],
    ['NEL', NEL],
    ['DEL', '\u007f'],
    ['tab', '\t'],
    ['CR', '\r'],
    ['LF', '\n'],
    ['line separator', LINE_SEPARATOR],
    ['paragraph separator', PARAGRAPH_SEPARATOR],
  ])('turns %s into a space', (_name, character) => {
    expect(oneLine(`a${character}b`)).toBe('a b')
  })

  it('folds a run of breaks and whitespace into one space', () => {
    expect(oneLine(`a \r\n${LINE_SEPARATOR} \u0000\t b`)).toBe('a b')
  })

  it('trims both ends, including breaks', () => {
    expect(oneLine(`\n${LINE_SEPARATOR}  a b \u0000\t`)).toBe('a b')
    expect(oneLine('\u0000\n')).toBe('')
  })

  it('leaves a clean line alone', () => {
    expect(oneLine('日本語 and more')).toBe('日本語 and more')
  })

  describe('with a byte budget', () => {
    it('keeps text that fits exactly, with no ellipsis', () => {
      expect(oneLine('abcde', 5)).toBe('abcde')
    })

    it('cuts text over the budget, ending in an ellipsis, within the budget', () => {
      const out = oneLine('abcdefghij', 6)
      expect(out).toBe(`abc${ELLIPSIS}`)
      expect(utf8ByteLength(out)).toBeLessThanOrEqual(6)
    })

    it('measures after folding, not before', () => {
      expect(oneLine('a\n\n\n\nb', 3)).toBe('a b')
    })

    it('never splits a three-byte character', () => {
      const japanese = 'あいうえおかきくけこ'
      for (let budget = 3; budget <= 20; budget += 1) {
        const out = oneLine(japanese, budget)
        expect(wellFormed(out)).toBe(true)
        expect(utf8ByteLength(out)).toBeLessThanOrEqual(budget)
        expect(japanese.startsWith(out.replace(ELLIPSIS, ''))).toBe(true)
      }
    })

    it('never splits a four-byte emoji', () => {
      const text = `a${EMOJI.repeat(5)}`
      for (let budget = 3; budget <= 20; budget += 1) {
        const out = oneLine(text, budget)
        expect(wellFormed(out)).toBe(true)
        expect(utf8ByteLength(out)).toBeLessThanOrEqual(budget)
      }
      expect(oneLine(`a${EMOJI}${EMOJI}`, 8)).toBe(`a${EMOJI}${ELLIPSIS}`)
    })
  })
})

describe('clampBytes', () => {
  it('returns text that fits exactly, unchanged', () => {
    expect(clampBytes('abc', 3)).toBe('abc')
    expect(clampBytes('', 0)).toBe('')
  })

  it('cuts one byte over to the room left by the ellipsis', () => {
    expect(clampBytes('abcd', 3)).toBe(ELLIPSIS)
    expect(clampBytes('abcde', 4)).toBe(`a${ELLIPSIS}`)
  })

  it('drops a character that would straddle the room', () => {
    // Room is 4 bytes: one three-byte character fits, and half of the next does not.
    expect(clampBytes('ああああ', 7)).toBe(`あ${ELLIPSIS}`)
  })

  it('does not throw when the budget is smaller than the ellipsis, and gives only the ellipsis', () => {
    // Current behaviour, not a promise: the result is then larger than the budget.
    expect(() => clampBytes('abcdef', 2)).not.toThrow()
    expect(clampBytes('abcdef', 2)).toBe(ELLIPSIS)
    expect(clampBytes('abcdef', 0)).toBe(ELLIPSIS)
    expect(clampBytes('abcdef', -1)).toBe(ELLIPSIS)
  })
})

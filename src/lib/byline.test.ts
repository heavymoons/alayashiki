import { describe, expect, it } from 'vitest'

import { byline } from './byline'
import { translate, type MessageKey } from './i18n'

const ja = (key: MessageKey) => translate(key, 'ja')
const en = (key: MessageKey) => translate(key, 'en')

const me = '97d47a38-e0a1-7060-ccc9-dca999c34cc8'
const other = '07744af8-b081-7087-17ee-26ad0320755b'

/** Who wrote something, for a person reading it (#157). */
describe('byline', () => {
  it('says the reader wrote it, and keeps the whole id to compare', () => {
    expect(byline(me, null, me, ja)).toEqual({ text: 'あなた', title: me })
    expect(byline(me, undefined, me, en)).toEqual({ text: 'you', title: me })
  })

  it('leads with an agent label, so one member’s agents are told apart', () => {
    expect(byline(me, 'claude code', me, ja).text).toBe('claude code（あなた）')
    expect(byline(other, 'codex', me, en).text).toBe('codex (member 07744af8)')
  })

  it('names anybody else as a member and the head of their id', () => {
    expect(byline(other, null, me, ja)).toEqual({ text: 'メンバー 07744af8', title: other })
  })

  it('calls nobody "you" when who is reading is not known', () => {
    expect(byline(me, null, null, ja).text).toBe('メンバー 97d47a38')
    expect(byline(me, null, undefined, en).text).toBe('member 97d47a38')
  })

  it('says it is not known when there is no id', () => {
    expect(byline(null, null, me, ja)).toEqual({ text: '不明' })
    expect(byline('', 'codex', me, en)).toEqual({ text: 'codex (unknown)' })
  })

  it('keeps a label that looks like a placeholder as typed, in every branch', () => {
    expect(byline(me, 'bot-{who}', me, en).text).toBe('bot-{who} (you)')
    expect(byline(other, 'bot-{who}', me, ja).text).toBe('bot-{who}（メンバー 07744af8）')
    expect(byline(null, 'bot-{who}', me, en).text).toBe('bot-{who} (unknown)')
    expect(byline(other, '{agent}{id}', me, en).text).toBe('{agent}{id} (member 07744af8)')
  })

  it('ignores a blank label, and keeps $ patterns in one as typed', () => {
    expect(byline(other, '   ', me, en).text).toBe('member 07744af8')
    expect(byline(other, "$&$'", me, en).text).toBe("$&$' (member 07744af8)")
  })
})

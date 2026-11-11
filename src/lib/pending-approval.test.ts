import { describe, expect, it } from 'vitest'

import { STRINGS } from './i18n'
import {
  cancelConfirm,
  canApprove,
  confirmText,
  noConfirming,
  pendingDisplay,
  resetConfirm,
  startConfirm,
} from './pending-approval'

describe('what a waiting row shows', () => {
  it('is always unverified', () => {
    expect(pendingDisplay({ username: 'u1', email: 'a@example.com' }).unverified).toBe(true)
    expect(pendingDisplay({ username: 'u1' }).unverified).toBe(true)
  })

  it('shows the address typed at sign-up', () => {
    expect(pendingDisplay({ username: 'u1', email: 'a@example.com' }).address).toBe('a@example.com')
  })

  it('falls back to the username when the address is missing or empty', () => {
    expect(pendingDisplay({ username: 'u1' }).address).toBe('u1')
    expect(pendingDisplay({ username: 'u1', email: null }).address).toBe('u1')
    expect(pendingDisplay({ username: 'u1', email: '' }).address).toBe('u1')
  })
})

describe('the two-step approval', () => {
  it('starts with nothing confirming, so nothing can be approved', () => {
    expect(canApprove(noConfirming, 'a')).toBe(false)
  })

  it('starting a confirm for one row replaces another’s', () => {
    expect(canApprove(startConfirm('a'), 'a')).toBe(true)
    const second = startConfirm('b')
    expect(second).toBe('b')
    expect(canApprove(second, 'a')).toBe(false)
    expect(canApprove(second, 'b')).toBe(true)
  })

  it('cancel clears it', () => {
    const cancelled = cancelConfirm()
    expect(cancelled).toBe(noConfirming)
    expect(canApprove(cancelled, 'a')).toBe(false)
  })

  it('a reload or a failure clears it', () => {
    const reset = resetConfirm()
    expect(reset).toBe(noConfirming)
    expect(canApprove(reset, 'a')).toBe(false)
  })

  it('allows approval only for the row being confirmed', () => {
    const confirming = startConfirm('a')
    expect(canApprove(confirming, 'a')).toBe(true)
    expect(canApprove(confirming, 'b')).toBe(false)
  })
})

describe('the members.* messages', () => {
  const keys = Object.keys(STRINGS.en).filter((key) => key.startsWith('members.'))

  it('exist', () => {
    expect(keys.length).toBeGreaterThan(0)
  })

  it('are present and non-empty in both languages', () => {
    const table = STRINGS as Record<'en' | 'ja', Record<string, string>>
    for (const key of keys) {
      expect(table.en[key]?.trim(), `en ${key}`).toBeTruthy()
      expect(table.ja[key]?.trim(), `ja ${key}`).toBeTruthy()
    }
    const ja = Object.keys(STRINGS.ja).filter((key) => key.startsWith('members.'))
    expect(ja.sort()).toEqual([...keys].sort())
  })

  it('keep the {address} placeholder in the confirmation, in both languages', () => {
    expect(STRINGS.en['members.confirmAsk']).toContain('{address}')
    expect((STRINGS.ja as Record<string, string>)['members.confirmAsk']).toContain('{address}')
  })
})

describe('the confirmation line', () => {
  it('puts the address in as typed, even one holding replacement patterns', () => {
    for (const address of ["x$&y@example.com", "x$`y@example.com", "x$'y@example.com", 'x$$y@example.com']) {
      expect(confirmText('Approve {address}? It is unverified.', address)).toBe(`Approve ${address}? It is unverified.`)
    }
  })
})

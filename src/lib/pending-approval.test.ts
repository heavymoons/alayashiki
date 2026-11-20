import { describe, expect, it } from 'vitest'

import { STRINGS } from './i18n'
import {
  approveArgs,
  cancelConfirm,
  canApprove,
  confirmText,
  emptyPendingNote,
  noConfirming,
  pendingDisplay,
  resetConfirm,
  startConfirm,
} from './pending-approval'

describe('what a waiting row shows', () => {
  it('is verified only when the server says so and there is an address', () => {
    expect(pendingDisplay({ username: 'u1', email: 'a@example.com', emailVerified: true }).verified).toBe(true)
    expect(pendingDisplay({ username: 'u1', email: 'a@example.com', emailVerified: false }).verified).toBe(false)
    expect(pendingDisplay({ username: 'u1', email: 'a@example.com' }).verified).toBe(false)
    expect(pendingDisplay({ username: 'u1', email: 'a@example.com', emailVerified: null }).verified).toBe(false)
    expect(pendingDisplay({ username: 'u1', emailVerified: true }).verified).toBe(false)
    expect(pendingDisplay({ username: 'u1', email: '', emailVerified: true }).verified).toBe(false)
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

describe('what approving sends', () => {
  it('sends the username and the address shown, for a verified row', () => {
    expect(approveArgs({ username: 'u1', email: 'a@example.com', emailVerified: true })).toEqual({
      username: 'u1',
      email: 'a@example.com',
    })
  })

  it('refuses a row that is not verified or has no address', () => {
    expect(approveArgs({ username: 'u1', email: 'a@example.com', emailVerified: false })).toBeNull()
    expect(approveArgs({ username: 'u1', email: 'a@example.com' })).toBeNull()
    expect(approveArgs({ username: 'u1', emailVerified: true })).toBeNull()
    expect(approveArgs({ username: 'u1', email: null, emailVerified: true })).toBeNull()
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
      expect(confirmText('Approve {address}? Confirm first.', address)).toBe(`Approve ${address}? Confirm first.`)
    }
  })
})

describe('an empty pending list', () => {
  it('says nobody is waiting only when no cursor is left', () => {
    expect(emptyPendingNote(0, undefined)).toBe('members.noneWaiting')
    expect(emptyPendingNote(0, null)).toBe('members.noneWaiting')
    expect(emptyPendingNote(0, '')).toBe('members.noneWaiting')
  })

  it('says there may be more when a page came back empty with a cursor', () => {
    // The server drops users who are already members, so an empty page can
    // still have people waiting behind it.
    expect(emptyPendingNote(0, 'next')).toBe('members.noneYet')
  })

  it('says nothing while rows are shown', () => {
    expect(emptyPendingNote(2, 'next')).toBeNull()
    expect(emptyPendingNote(1, undefined)).toBeNull()
  })

  it('has both messages in both languages', () => {
    for (const locale of ['en', 'ja'] as const) {
      expect(STRINGS[locale]['members.noneWaiting']).toBeTruthy()
      expect(STRINGS[locale]['members.noneYet']).toBeTruthy()
    }
  })
})

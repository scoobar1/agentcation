import test from 'node:test'
import assert from 'node:assert/strict'
import {
  enqueueMobileCommand,
  getMobileStatusAndEvents,
  handleDesktopEvent,
  handleDesktopPoll,
  RELAY_ONLINE_TTL_MS,
  resetRelayForTest,
} from './devuse-relay'
import { SlidingWindowLimiter } from './rate-limit'

test('mobile command is rejected when desktop is offline and accepted when online', () => {
  resetRelayForTest()
  const t0 = 100_000
  const offlineRes = enqueueMobileCommand(
    'user-1',
    { action: 'submit', id: 'c1', sessionId: 's1', text: 'افتح كرسر' },
    t0,
    new SlidingWindowLimiter(20, 60_000),
  )
  assert.equal(offlineRes.status, 503)
  assert.equal(offlineRes.body.error, 'desktop_offline')

  handleDesktopPoll('user-1', 'dev-1', 'DESKTOP-PC', t0)
  const onlineRes = enqueueMobileCommand(
    'user-1',
    { action: 'submit', id: 'c1', sessionId: 's1', text: 'افتح كرسر' },
    t0 + 1000,
    new SlidingWindowLimiter(20, 60_000),
  )
  assert.equal(onlineRes.status, 200)

  const polled = handleDesktopPoll('user-1', 'dev-1', 'DESKTOP-PC', t0 + 1500)
  assert.equal(polled.actions.length, 1)
  assert.equal(polled.actions[0]?.action, 'submit')

  // After TTL expires, desktop is offline again
  const expired = getMobileStatusAndEvents('user-1', 0, t0 + 1500 + RELAY_ONLINE_TTL_MS + 1)
  assert.equal(expired.desktopOnline, false)
})

test('relay isolates users and delivers events incrementally by seq', () => {
  resetRelayForTest()
  const t0 = 200_000
  handleDesktopPoll('user-a', 'dev-a', 'PC-A', t0)
  handleDesktopEvent('user-a', 'dev-a', { type: 'arming', id: 'c1', remainingMs: 3000 }, t0)
  handleDesktopEvent('user-a', 'dev-a', { type: 'result', id: 'c1', ok: true, summary: 'Done' }, t0)

  const otherUser = getMobileStatusAndEvents('user-b', 0, t0)
  assert.equal(otherUser.desktopOnline, false)
  assert.equal(otherUser.events.length, 0)

  const first = getMobileStatusAndEvents('user-a', 0, t0)
  assert.equal(first.desktopOnline, true)
  assert.equal(first.deviceName, 'PC-A')
  assert.equal(first.events.length, 2)

  const second = getMobileStatusAndEvents('user-a', first.nextSeq, t0)
  assert.equal(second.events.length, 0)
})

test('Phase 7: relay prevents duplicate submit IDs and enforces confirmation expiry', () => {
  resetRelayForTest()
  const now = 5_000_000
  const limiter = new SlidingWindowLimiter(25, 60_000)

  handleDesktopPoll('u-rel', 'win-1', 'MyPC', now)

  const first = enqueueMobileCommand(
    'u-rel',
    { action: 'submit', id: 'same-id', sessionId: 's1', text: 'افتح كرسر' },
    now + 100,
    limiter,
  )
  assert.equal(first.status, 200)
  assert.equal(first.body.accepted, true)

  const dup = enqueueMobileCommand(
    'u-rel',
    { action: 'submit', id: 'same-id', sessionId: 's1', text: 'افتح كرسر' },
    now + 200,
    limiter,
  )
  assert.equal(dup.status, 200)
  assert.equal(dup.body.accepted, false)
  assert.equal(dup.body.duplicate, true)

  handleDesktopEvent(
    'u-rel',
    'win-1',
    { type: 'needs_confirmation', id: 'c-1', action: 'npm run dev', risk: 'high', expiresAt: now + 5000 },
    now + 300,
  )

  const expired = enqueueMobileCommand(
    'u-rel',
    { action: 'confirm', id: 'c-1', approved: true },
    now + 6000,
    limiter,
  )
  assert.equal(expired.status, 410)
  assert.equal(expired.body.error, 'confirmation_expired')

  handleDesktopEvent(
    'u-rel',
    'win-1',
    { type: 'needs_confirmation', id: 'c-2', action: 'npm test', risk: 'high', expiresAt: now + 15000 },
    now + 6100,
  )
  const validConfirm = enqueueMobileCommand(
    'u-rel',
    { action: 'confirm', id: 'c-2', approved: true },
    now + 7000,
    limiter,
  )
  assert.equal(validConfirm.status, 200)
  assert.equal(validConfirm.body.accepted, true)
})

test('P0: relay strips screenshot thumbnails and imageDataUrl from desktop events', () => {
  resetRelayForTest()
  const t0 = 6_000_000
  handleDesktopPoll('u-thumb', 'win-1', 'MyPC', t0)
  handleDesktopEvent(
    'u-thumb',
    'win-1',
    {
      type: 'describe_result',
      id: 'c-img',
      text: 'Screen summary',
      thumbnailDataUrl: 'data:image/jpeg;base64,AAAA',
      imageDataUrl: 'data:image/jpeg;base64,BBBB',
    },
    t0 + 100,
  )
  const status = getMobileStatusAndEvents('u-thumb', 0, t0 + 200)
  assert.equal(status.events.length, 1)
  assert.equal(status.events[0]?.event.text, 'Screen summary')
  assert.equal('thumbnailDataUrl' in (status.events[0]?.event ?? {}), false)
  assert.equal('imageDataUrl' in (status.events[0]?.event ?? {}), false)
})

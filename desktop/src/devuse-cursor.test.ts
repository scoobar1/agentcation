import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import {
  CURSOR_DEMO_SEQUENCE,
  normalizedToOverlayDip,
  sanitizeCursorCaption,
} from './devuse-cursor-model'

test('Phase 2: sanitizeCursorCaption strips secrets, tokens, emails, .env, and clamps length', () => {
  assert.equal(sanitizeCursorCaption('Click Run button'), 'Click Run button')
  assert.equal(
    sanitizeCursorCaption('Bearer sk-or-v1-1234567890abcdef1234567890abcdef'),
    '[redacted]',
  )
  const pwd = sanitizeCursorCaption('Typing password=SuperSecret123 into form')
  assert.equal(pwd.includes('SuperSecret123'), false)
  assert.equal(pwd.includes('[redacted]'), true)

  const env = sanitizeCursorCaption('Reading .env.local for token=abc123456789')
  assert.equal(env.includes('abc123456789'), false)
  assert.equal(env.includes('.env.local'), false)

  const email = sanitizeCursorCaption('Sending to user@example.com')
  assert.equal(email.includes('user@example.com'), false)

  const long = sanitizeCursorCaption('A'.repeat(120))
  assert.ok(long.length <= 60)
  assert.ok(long.endsWith('…'))
})

test('Phase 2: normalizedToOverlayDip maps 0..1 coordinates accurately across 100%, 125%, and 150% DPI scaling', () => {
  // 100% scaling on 1920x1080 physical -> 1920x1080 DIPs
  assert.deepEqual(normalizedToOverlayDip(0.5, 0.25, { width: 1920, height: 1080 }), {
    x: 960,
    y: 270,
  })
  // 125% scaling on 1920x1080 physical -> 1536x864 DIPs
  assert.deepEqual(normalizedToOverlayDip(0.5, 0.25, { width: 1536, height: 864 }), {
    x: 768,
    y: 216,
  })
  // 150% scaling on 1920x1080 physical -> 1280x720 DIPs
  assert.deepEqual(normalizedToOverlayDip(0.5, 0.25, { width: 1280, height: 720 }), {
    x: 640,
    y: 180,
  })
  // Out-of-range coordinates are safely clamped
  assert.deepEqual(normalizedToOverlayDip(-0.4, 1.8, { width: 1280, height: 720 }), {
    x: 0,
    y: 720,
  })
})

test('Phase 2: CURSOR_DEMO_SEQUENCE covers all 7 states, ends hidden, and runs ~20 seconds', () => {
  const states = new Set(CURSOR_DEMO_SEQUENCE.map((k) => k.state))
  for (const required of ['thinking', 'moving', 'click', 'typing', 'success', 'failed', 'paused'] as const) {
    assert.ok(states.has(required), `Missing required demo state: ${required}`)
  }
  assert.equal(CURSOR_DEMO_SEQUENCE[CURSOR_DEMO_SEQUENCE.length - 1]?.state, 'hidden')

  const totalMs = CURSOR_DEMO_SEQUENCE.reduce((acc, k) => acc + k.delayMs, 0)
  assert.ok(totalMs >= 18_000 && totalMs <= 22_000, `Expected ~20s demo, got ${totalMs}ms`)
})

test('Phase 2: cursor overlay enforces click-through, non-focusable, and capture exclusion', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'devuse-cursor.ts'), 'utf8')
  assert.ok(src.includes('focusable: false'))
  assert.ok(src.includes('win.setFocusable(false)'))
  assert.ok(src.includes('win.setContentProtection(true)'))
  assert.ok(src.includes('setIgnoreMouseEvents(true'))
  assert.ok(src.includes('win.showInactive()'))
  assert.ok(src.includes('skipTaskbar: true'))
})

import assert from 'node:assert/strict'
import test from 'node:test'
import { clickCaptionFromUia, friendlyAppName } from './app-name'
import { UserInputArbiter, type Point } from './user-input-arbiter'

function makeArbiter() {
  let now = 1_000
  let cursor: Point = { x: 500, y: 400 }
  const arb = new UserInputArbiter(
    { getCursor: () => cursor, now: () => now },
    { idleMs: 3000, autoPoll: false },
  )
  return {
    arb,
    move: (x: number, y: number) => {
      cursor = { x, y }
    },
    advance: (ms: number) => {
      now += ms
    },
  }
}

test('Arbiter: the agent\'s own moves never count as the user', () => {
  const { arb, move } = makeArbiter()
  arb.start()
  arb.beginAgentMove()
  move(900, 300) // agent glides the real mouse
  arb.poll()
  assert.equal(arb.getOwner(), 'agent')
  arb.endAgentMove({ x: 900, y: 300 })
  arb.poll()
  assert.equal(arb.getOwner(), 'agent')
})

test('Arbiter: user movement takes control, agent waits, resumes only after 3s of stillness', async () => {
  const { arb, move, advance } = makeArbiter()
  arb.start()
  move(640, 410) // user touched the mouse (not an agent move)
  arb.poll()
  assert.equal(arb.getOwner(), 'user')

  let released = false
  void arb.waitUntilUserIdle().then(() => {
    released = true
  })

  advance(2000)
  move(700, 420) // user still moving -> the 3s window restarts
  arb.poll()
  advance(2900)
  arb.poll()
  await Promise.resolve()
  assert.equal(arb.getOwner(), 'user')
  assert.equal(released, false)

  advance(200) // 3.1s since the last movement
  arb.poll()
  await Promise.resolve()
  assert.equal(arb.getOwner(), 'agent')
  assert.equal(released, true)
})

test('Arbiter: reports a 3,2,1 resume countdown and stop() releases waiters', async () => {
  const { arb, move, advance } = makeArbiter()
  const seen: number[] = []
  arb.onChange((s) => {
    if (s.owner === 'user') seen.push(s.resumeInSec)
  })
  arb.start()
  move(10, 10)
  arb.poll()
  advance(1100)
  arb.poll()
  advance(1000)
  arb.poll()
  assert.deepEqual(seen, [3, 2, 1])

  let released = false
  void arb.waitUntilUserIdle().then(() => {
    released = true
  })
  arb.stop()
  await Promise.resolve()
  assert.equal(released, true)
})

test('Arbiter: jitter below the threshold is ignored', () => {
  const { arb, move } = makeArbiter()
  arb.start()
  move(503, 402)
  arb.poll()
  assert.equal(arb.getOwner(), 'agent')
})

test('friendlyAppName prefers known apps, hides Agentication, trims long names', () => {
  assert.equal(friendlyAppName('Google Chrome', 'chrome'), 'Google Chrome')
  assert.equal(friendlyAppName('Microsoft Visual Studio Code', 'Code'), 'VS Code')
  assert.equal(friendlyAppName('Figma', 'Figma'), 'Figma')
  assert.equal(friendlyAppName('Agentication', 'Agentication'), null)
  assert.equal(friendlyAppName('', 'electron'), null)
  assert.equal(friendlyAppName('', 'somethingcool'), 'Somethingcool')
})

test('clickCaptionFromUia builds smart, short captions', () => {
  assert.equal(clickCaptionFromUia({ name: 'Send', controlType: 'Button' }), 'Click: Send')
  assert.equal(clickCaptionFromUia({ name: 'Search', controlType: 'Edit' }), 'Focus: Search')
  assert.equal(clickCaptionFromUia(null, 'double'), 'Double-click')
  assert.equal(clickCaptionFromUia({ name: '', controlType: 'Pane' }, 'right'), 'Right-click')
  assert.ok(clickCaptionFromUia({ name: 'x'.repeat(80), controlType: 'Button' }).length <= 40)
})

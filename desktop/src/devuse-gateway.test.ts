import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {
  createDevuseEngine,
  LearnedGuidesService,
  normalizeAllowedKey,
  validateGatewayPlan,
  type EngineEvent,
} from '@devuse/engine'
import { GatewayBrainAdapter, sanitizeOutgoingBrainRequest } from './devuse-gateway'

test('sanitizeOutgoingBrainRequest strips non-allowlisted fields and local store sentinels', () => {
  const dirty = {
    taskType: 'plan' as const,
    text: 'open something',
    locale: 'ar',
    candidates: ['Cursor', 'Notepad'],
    clientVersion: '0.1.1',
    appIndex: 'SENTINEL_APP_INDEX_PATH',
    actionMemory: 'SENTINEL_ACTION_MEMORY',
    userAliases: 'SENTINEL_USER_ALIASES',
    username: 'SENTINEL_USERNAME',
  }
  const clean = sanitizeOutgoingBrainRequest(dirty)
  const serialized = JSON.stringify(clean)
  assert.equal(serialized.includes('SENTINEL_'), false)
  assert.deepEqual(Object.keys(clean).sort(), ['candidates', 'clientVersion', 'locale', 'taskType', 'text'])
})

test('GatewayBrainAdapter maps 401, 429, 503, and network errors cleanly', async () => {
  const unauth = new GatewayBrainAdapter('https://agintication.com', async () => ({
    ok: false,
    status: 401,
    json: async () => ({ ok: false, error: 'unauthenticated' }),
  }))
  assert.deepEqual(
    await unauth.plan({ taskType: 'plan', text: 'hi', clientVersion: '0.1.1' }),
    { ok: false, error: 'unauthenticated' },
  )

  const disabled = new GatewayBrainAdapter('https://agintication.com', async () => ({
    ok: false,
    status: 503,
    json: async () => ({ ok: false, error: 'disabled' }),
  }))
  assert.deepEqual(
    await disabled.plan({ taskType: 'plan', text: 'hi', clientVersion: '0.1.1' }),
    { ok: false, error: 'disabled' },
  )

  const unreachable = new GatewayBrainAdapter('https://agintication.com', async () => {
    throw new Error('ECONNREFUSED')
  })
  assert.deepEqual(
    await unreachable.plan({ taskType: 'plan', text: 'hi', clientVersion: '0.1.1' }),
    { ok: false, error: 'unreachable' },
  )
})

test('desktop/src never sends screenshots to our server and contains zero static provider keys', () => {
  const srcDir = path.resolve(__dirname, '../src')
  const files = fs.readdirSync(srcDir).filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))
  for (const file of files) {
    const content = fs.readFileSync(path.join(srcDir, file), 'utf8')
    assert.equal(content.includes('api.openai.com'), false, `${file} must not reference api.openai.com`)
    assert.equal(content.includes('OPENROUTER_PROVISIONING_KEY'), false, `${file} must never reference OPENROUTER_PROVISIONING_KEY`)
    assert.equal(content.includes('OPENROUTER_API_KEY'), false, `${file} must never reference OPENROUTER_API_KEY`)
    if (file === 'devuse-gateway.ts') {
      assert.equal(content.includes('imageDataUrl'), false, 'devuse-gateway.ts must never send imageDataUrl to our server')
    }
    if (file !== 'devuse-direct-vision.ts') {
      assert.equal(content.includes('openrouter.ai'), false, `${file} must not reference openrouter.ai directly`)
    }
  }
})

test('integration: compound local command makes 0 gateway calls, 5 unparsed commands hit gateway and validate', async () => {
  let gatewayCalls = 0
  const gateway = new GatewayBrainAdapter('https://agintication.com', async (_url, init) => {
    gatewayCalls++
    const body = JSON.parse(init.body) as { text: string }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        plan: {
          tasks: [{ id: 't1', tool: 'open_app', args: { query: body.text.replace(/^unparsed:/, '') } }],
        },
      }),
    }
  })

  const engine = createDevuseEngine(
    {
      settings: { getSettings: () => ({ armingDelayMs: 0, allowedProjectDirs: [] }) },
      visibility: { isWidgetVisible: () => true, showWidget: () => undefined },
      model: gateway,
      clientVersion: '0.1.1',
      disableDirectProvider: true,
      disableDescribeScreen: true,
    },
    async (text) => {
      if (text === 'افتح كرسر وريل واي وشات جي بي تي') {
        return {
          handled: true,
          ok: true,
          summary: 'Opened Cursor, Railway, ChatGPT.',
          parsed: {
            intent: 'open_app',
            rawText: text,
            normalizedText: text,
            confidence: 1,
            slots: {},
            needsLlm: false,
            tParseMs: 1,
          },
          plan: null,
          taskResults: [],
          telemetry: {
            rawText: text,
            intent: 'open_app',
            t_parse: 1,
            t_arming: 0,
            t_plan: 1,
            t_resolve: 1,
            t_launch: 1,
            t_verify: 1,
            t_foreground: 1,
            t_total: 6,
            route: 'index',
            attempt: 1,
            confidence: 1,
            llmCalled: false,
            vlmCalled: false,
            ok: true,
          },
        }
      }
      if (text.startsWith('unparsed:')) {
        return {
          handled: false,
          ok: false,
          handoffToVlm: true,
          summary: '',
          parsed: {
            intent: 'open_app',
            rawText: text,
            normalizedText: text,
            confidence: 0,
            slots: {},
            needsLlm: true,
            tParseMs: 1,
          },
          plan: null,
          taskResults: [],
          telemetry: {
            rawText: text,
            intent: 'unknown',
            t_parse: 1,
            t_arming: 0,
            t_plan: 0,
            t_resolve: 0,
            t_launch: 0,
            t_verify: 0,
            t_foreground: 0,
            t_total: 1,
            route: 'none',
            attempt: 0,
            confidence: 0,
            llmCalled: false,
            vlmCalled: false,
            ok: false,
          },
        }
      }
      return {
        handled: true,
        ok: true,
        summary: `Executed ${text}`,
        parsed: {
          intent: 'open_app',
          rawText: text,
          normalizedText: text,
          confidence: 1,
          slots: {},
          needsLlm: false,
          tParseMs: 1,
        },
        plan: null,
        taskResults: [],
        telemetry: {
          rawText: text,
          intent: 'open_app',
          t_parse: 1,
          t_arming: 0,
          t_plan: 1,
          t_resolve: 1,
          t_launch: 1,
          t_verify: 1,
          t_foreground: 1,
          t_total: 6,
          route: 'index',
          attempt: 1,
          confidence: 1,
          llmCalled: false,
          vlmCalled: false,
          ok: true,
        },
      }
    },
  )

  async function run(text: string): Promise<EngineEvent[]> {
    const out: EngineEvent[] = []
    for await (const ev of engine.submitCommand({ id: `id-${Math.random()}`, sessionId: 's', text })) {
      out.push(ev)
    }
    return out
  }

  const localEvents = await run('افتح كرسر وريل واي وشات جي بي تي')
  assert.equal(gatewayCalls, 0)
  assert.equal(localEvents[localEvents.length - 1]?.type, 'result')

  const unparsedPrompts = [
    'unparsed:جهز بيئة العمل',
    'unparsed:افتح ادوات التطوير',
    'unparsed:شغل مساحة المشروع',
    'unparsed:افتح موقع الشركة',
    'unparsed:ابدا جلسة المراجعة',
  ]
  for (const p of unparsedPrompts) {
    const evs = await run(p)
    const last = evs[evs.length - 1]
    assert.equal(last?.type, 'result')
    if (last?.type === 'result') {
      assert.equal(last.ok, true)
    }
  }
  assert.equal(gatewayCalls, 5)
  engine.stop()
})

test('normalizeAllowedKey supports Editor/Word/Excel shortcuts and blocks emergency stop chord', () => {
  assert.equal(normalizeAllowedKey('ctrl+s'), 'Ctrl+S')
  assert.equal(normalizeAllowedKey('ctrl+shift+p'), 'Ctrl+Shift+P')
  assert.equal(normalizeAllowedKey('alt+shift+f'), 'Alt+Shift+F')
  assert.equal(normalizeAllowedKey('ctrl+/'), 'Ctrl+/')
  assert.equal(normalizeAllowedKey('alt+='), 'Alt+=')
  assert.equal(normalizeAllowedKey('f2'), 'F2')
  assert.equal(normalizeAllowedKey('win+left'), 'Win+Left')
  // Emergency stop shortcut must never be emitted by the agent
  assert.equal(normalizeAllowedKey('ctrl+shift+x'), null)
  assert.equal(normalizeAllowedKey('alt+f4'), null)
})

test('validateGatewayPlan accepts arrange_windows and rejects > 4 apps', () => {
  const ok = validateGatewayPlan({
    tasks: [{ id: 't1', tool: 'arrange_windows', args: { apps: ['cursor', 'chrome'] } }],
  })
  assert.equal(ok.ok, true)

  const tooMany = validateGatewayPlan({
    tasks: [{ id: 't1', tool: 'arrange_windows', args: { apps: ['a', 'b', 'c', 'd', 'e'] } }],
  })
  assert.equal(tooMany.ok, false)

  const okWait = validateGatewayPlan({
    tasks: [{ id: 't1', tool: 'wait', args: { ms: 3000 } }],
  })
  assert.equal(okWait.ok, true)

  const badWait = validateGatewayPlan({
    tasks: [{ id: 't1', tool: 'wait', args: { ms: 60000 } }],
  })
  assert.equal(badWait.ok, false)

  assert.equal(
    validateGatewayPlan({
      tasks: [
        { id: 't1', tool: 'scroll', args: { direction: 'down', amount: 5 } },
        { id: 't2', tool: 'wait_for_window', args: { app: 'Cursor' } },
        { id: 't3', tool: 'in_app_search', args: { query: 'page.tsx', shortcut: 'ctrl+p' } },
        { id: 't4', tool: 'click_on_screen', args: { target: '90plus', clickType: 'double' } },
      ],
    }).ok,
    true,
  )
  assert.equal(
    validateGatewayPlan({
      tasks: [{ id: 't1', tool: 'scroll', args: { direction: 'sideways' } }],
    }).ok,
    false,
  )
})

test('engine forwards conversation context and executes self-healing recovery on step failure', async () => {
  const seenRecent: Array<string[] | undefined> = []
  let recoverCalled = 0
  let scrolledDown = 0

  const engine = createDevuseEngine(
    {
      settings: {
        getSettings: () => ({
          armingDelayMs: 0,
          allowedProjectDirs: [],
          visionConsentGranted: true,
          language: 'ar',
        }),
      },
      capture: {
        listSources: async () => [],
        capturePrimaryScreenDataUrl: async () => 'data:image/jpeg;base64,/9j/4AAQSkZJRg==',
      },
      scrollAt: async (dir) => {
        if (dir === 'down') scrolledDown += 1
        return { ok: true }
      },
      model: {
        plan: async (req) => {
          seenRecent.push(req.recentCommands)
          if (req.text.includes('trigger-heal')) {
            return {
              ok: true,
              plan: {
                tasks: [{ id: 't1', tool: 'open_app', args: { query: 'nonexistent-test-app' } }],
              },
            }
          }
          return {
            ok: true,
            plan: { tasks: [{ id: 't1', tool: 'scroll', args: { direction: 'down', amount: 4 } }] },
          }
        },
        recover: async () => {
          recoverCalled += 1
          return {
            ok: true,
            recovery: {
              action: 'retry_plan',
              explanation: 'تم التمرير للأسفل لتصحيح الخطوة',
              tasks: [{ id: 'r1', tool: 'scroll', args: { direction: 'down', amount: 6 } }],
            },
          }
        },
      },
    },
    async (text) => ({
      handled: false,
      ok: false,
      handoffToVlm: true,
      summary: text.includes('nonexistent') ? 'app not found' : '',
      parsed: {
        intent: 'open_app',
        rawText: text,
        normalizedText: text,
        confidence: 0,
        slots: {},
        needsLlm: true,
        tParseMs: 1,
      },
      plan: null,
      taskResults: [],
      telemetry: {
        rawText: text,
        intent: 'unknown',
        t_parse: 1,
        t_arming: 0,
        t_plan: 0,
        t_resolve: 0,
        t_launch: 0,
        t_verify: 0,
        t_foreground: 0,
        t_total: 1,
        route: 'none',
        attempt: 0,
        confidence: 0,
        llmCalled: false,
        vlmCalled: false,
        ok: false,
      },
    }),
  )

  async function run(text: string): Promise<EngineEvent[]> {
    const evs: EngineEvent[] = []
    for await (const ev of engine.submitCommand({ id: `id-${Math.random()}`, sessionId: 'sess-1', text })) {
      evs.push(ev)
    }
    return evs
  }

  await run('انزل تحت')
  const healEvents = await run('trigger-heal')
  engine.stop()

  assert.equal(seenRecent[0], undefined)
  assert.deepEqual(seenRecent[1], ['انزل تحت'])
  assert.equal(recoverCalled, 1)
  assert.equal(scrolledDown >= 2, true)
  const finalEv = healEvents[healEvents.length - 1]
  assert.equal(finalEv?.type, 'result')
  if (finalEv?.type === 'result') {
    assert.equal(finalEv.ok, true)
    assert.equal(finalEv.summary.includes('تم التصحيح التلقائي'), true)
  }
})

test('engine asks clarification on ambiguous typo and executes proposedCommand when user replies آه', async () => {
  let executedFollowUp = ''
  const engine = createDevuseEngine(
    {
      settings: {
        getSettings: () => ({ armingDelayMs: 0, allowedProjectDirs: [], language: 'ar' }),
      },
      model: {
        plan: async () => ({
          ok: true,
          plan: {
            clarification: {
              question: 'تقصد أفتح Cursor؟',
              options: ['آه، افتح Cursor', 'إلغاء'],
              proposedCommand: 'افتح كرسر',
            },
          },
        }),
      },
    },
    async (text) => {
      if (text === 'افتح كرسر') {
        executedFollowUp = text
        return {
          handled: true,
          ok: true,
          summary: 'تم فتح Cursor',
          parsed: {
            intent: 'open_app',
            rawText: text,
            normalizedText: text,
            confidence: 1,
            slots: {},
            needsLlm: false,
            tParseMs: 1,
          },
          plan: null,
          taskResults: [],
          telemetry: {
            rawText: text,
            intent: 'open_app',
            t_parse: 1,
            t_arming: 0,
            t_plan: 1,
            t_resolve: 1,
            t_launch: 1,
            t_verify: 1,
            t_foreground: 1,
            t_total: 6,
            route: 'index',
            attempt: 1,
            confidence: 1,
            llmCalled: false,
            vlmCalled: false,
            ok: true,
          },
        }
      }
      return {
        handled: false,
        ok: false,
        handoffToVlm: true,
        summary: '',
        parsed: {
          intent: 'open_app',
          rawText: text,
          normalizedText: text,
          confidence: 0,
          slots: {},
          needsLlm: true,
          tParseMs: 1,
        },
        plan: null,
        taskResults: [],
        telemetry: {
          rawText: text,
          intent: 'unknown',
          t_parse: 1,
          t_arming: 0,
          t_plan: 0,
          t_resolve: 0,
          t_launch: 0,
          t_verify: 0,
          t_foreground: 0,
          t_total: 1,
          route: 'none',
          attempt: 0,
          confidence: 0,
          llmCalled: false,
          vlmCalled: false,
          ok: false,
        },
      }
    },
  )

  const evs: EngineEvent[] = []
  for await (const ev of engine.submitCommand({ id: 'clar-1', sessionId: 's-clar', text: 'افتح كير' })) {
    evs.push(ev)
    if (ev.type === 'question') {
      engine.answer('clar-1', 'آه')
    }
  }
  engine.stop()

  assert.equal(evs.some((e) => e.type === 'question'), true)
  assert.equal(executedFollowUp, 'افتح كرسر')
  const last = evs[evs.length - 1]
  assert.equal(last?.type, 'result')
  if (last?.type === 'result') {
    assert.equal(last.ok, true)
  }
})

test('engine executes multi-step Brain plans strictly sequentially and LearnedGuidesService persists guidance', async () => {
  const order: string[] = []
  const engine = createDevuseEngine(
    {
      settings: {
        getSettings: () => ({ armingDelayMs: 0, allowedProjectDirs: [], language: 'ar' }),
      },
      scrollAt: async (dir) => {
        order.push(`scroll:${dir}:start`)
        await new Promise((r) => setTimeout(r, 30))
        order.push(`scroll:${dir}:end`)
        return { ok: true }
      },
      model: {
        plan: async () => ({
          ok: true,
          plan: {
            tasks: [
              { id: 't1', tool: 'scroll', args: { direction: 'down', amount: 3 } },
              { id: 't2', tool: 'scroll', args: { direction: 'up', amount: 3 } },
            ],
          },
        }),
      },
    },
    async (text) => ({
      handled: false,
      ok: false,
      handoffToVlm: true,
      summary: '',
      parsed: {
        intent: 'open_app',
        rawText: text,
        normalizedText: text,
        confidence: 0,
        slots: {},
        needsLlm: true,
        tParseMs: 1,
      },
      plan: null,
      taskResults: [],
      telemetry: {
        rawText: text,
        intent: 'unknown',
        t_parse: 1,
        t_arming: 0,
        t_plan: 0,
        t_resolve: 0,
        t_launch: 0,
        t_verify: 0,
        t_foreground: 0,
        t_total: 1,
        route: 'none',
        attempt: 0,
        confidence: 0,
        llmCalled: false,
        vlmCalled: false,
        ok: false,
      },
    }),
  )

  for await (const _ of engine.submitCommand({ id: 'seq-1', sessionId: 's-seq', text: 'انزل واطلع' })) {
    // drain
  }
  engine.stop()

  // Strict sequential order: t1 must finish before t2 starts!
  assert.deepEqual(order, [
    'scroll:down:start',
    'scroll:down:end',
    'scroll:up:start',
    'scroll:up:end',
  ])

  const tmpGuideFile = path.join(process.cwd(), 'dist', `learned-guides-test-${Date.now()}.json`)
  const guides = new LearnedGuidesService(tmpGuideFile)
  guides.remember('افتح فيجما ومشروع 90plus', 'اضغط على Drafts وبعدها دبل كليك على 90plus')
  const reloaded = new LearnedGuidesService(tmpGuideFile)
  const hit = reloaded.findMatch('افتح فيجما ومشروع 90plus')
  assert.equal(hit?.guidance, 'اضغط على Drafts وبعدها دبل كليك على 90plus')
  fs.rmSync(tmpGuideFile, { force: true })
})

test('engine retries click when screen does not change and sends post-task screenshot for follow-up', async () => {
  let clickCount = 0
  let captureCount = 0
  const imgBefore = 'data:image/jpeg;base64,' + 'A'.repeat(500)
  const imgAfterOpen = 'data:image/jpeg;base64,' + 'B'.repeat(2200)

  const engine = createDevuseEngine(
    {
      settings: {
        getSettings: () => ({
          armingDelayMs: 0,
          allowedProjectDirs: [],
          visionConsentGranted: true,
          language: 'ar',
        }),
      },
      capture: {
        listSources: async () => [],
        capturePrimaryScreenDataUrl: async () => {
          captureCount += 1
          // Capture 1 (locate) & Capture 2 (post-click #1) look identical -> triggers retry click!
          // Capture 3 (post-click #2) & Capture 4 (end-of-task screenshot) show screen changed!
          return captureCount <= 2 ? imgBefore : imgAfterOpen
        },
      },
      clickAt: async () => {
        clickCount += 1
        return { ok: true }
      },
      model: {
        plan: async () => ({
          ok: true,
          plan: { tasks: [{ id: 't1', tool: 'click_on_screen', args: { target: '90plus' } }] },
        }),
        locate: async () => ({
          ok: true,
          target: { found: true, xNorm: 0.5, yNorm: 0.5, label: '90plus' },
        }),
      },
    },
    async (text) => ({
      handled: false,
      ok: false,
      handoffToVlm: true,
      summary: '',
      parsed: {
        intent: 'open_app',
        rawText: text,
        normalizedText: text,
        confidence: 0,
        slots: {},
        needsLlm: true,
        tParseMs: 1,
      },
      plan: null,
      taskResults: [],
      telemetry: {
        rawText: text,
        intent: 'unknown',
        t_parse: 1,
        t_arming: 0,
        t_plan: 0,
        t_resolve: 0,
        t_launch: 0,
        t_verify: 0,
        t_foreground: 0,
        t_total: 1,
        route: 'none',
        attempt: 0,
        confidence: 0,
        llmCalled: false,
        vlmCalled: false,
        ok: false,
      },
    }),
  )

  const evs: EngineEvent[] = []
  for await (const ev of engine.submitCommand({
    id: 'verify-1',
    sessionId: 's-verify',
    text: 'اضغط بعدها على 90plus',
  })) {
    evs.push(ev)
  }
  engine.stop()

  assert.equal(clickCount, 2)
  assert.equal(
    evs.some((e) => e.type === 'describe_result' && e.thumbnailDataUrl === imgAfterOpen),
    true,
  )
  const last = evs[evs.length - 1]
  assert.equal(last?.type, 'result')
  if (last?.type === 'result') {
    assert.equal(last.ok, true)
    assert.equal(last.summary.includes('تأكدت إنه فتح فعلاً'), true)
  }
})

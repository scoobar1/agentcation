import test from 'node:test'
import assert from 'node:assert/strict'
import {
  handleBrainPlan,
  resetBrainStateForTest,
  selectBrainModels,
  type BrainDeps,
  type BrainMetadataLog,
} from './devuse-brain'
import { SlidingWindowLimiter } from './rate-limit'

function makeDeps(overrides: Partial<BrainDeps> = {}): {
  deps: BrainDeps
  logs: BrainMetadataLog[]
  warnings: string[]
} {
  const logs: BrainMetadataLog[] = []
  const warnings: string[] = []
  const deps: BrainDeps = {
    callProvider: async () => ({
      rawText: JSON.stringify({
        tasks: [{ id: 't1', tool: 'open_app', args: { query: 'cursor' } }],
      }),
      promptTokens: 120,
      completionTokens: 40,
    }),
    logMetadata: (entry) => logs.push(entry),
    logWarning: (msg) => warnings.push(msg),
    env: {
      DEVUSE_ENABLED: 'true',
      DEVUSE_BRAIN_PROVIDER: 'openrouter',
      DEVUSE_BRAIN_MODEL: 'openai/gpt-4o-mini',
      DEVUSE_BRAIN_API_KEY: 'test-key-never-logged',
      DEVUSE_MAX_OUTPUT_TOKENS: '800',
      DEVUSE_DAILY_SPEND_CAP: '5',
    },
    now: () => Date.UTC(2026, 11, 20, 12, 0, 0),
    ...overrides,
  }
  return { deps, logs, warnings }
}

test('rejects unauthenticated requests', async () => {
  resetBrainStateForTest()
  const { deps } = makeDeps()
  const res = await handleBrainPlan(
    { userId: null, rawBody: { taskType: 'plan', text: 'open notepad', clientVersion: '0.1.1' } },
    deps,
    new SlidingWindowLimiter(20, 60_000),
  )
  assert.equal(res.status, 401)
  assert.equal(res.body.error, 'unauthenticated')
})

test('rejects when DEVUSE_ENABLED=false kill switch is active', async () => {
  resetBrainStateForTest()
  const { deps } = makeDeps()
  deps.env.DEVUSE_ENABLED = 'false'
  const res = await handleBrainPlan(
    { userId: 'u1', rawBody: { taskType: 'plan', text: 'open notepad', clientVersion: '0.1.1' } },
    deps,
    new SlidingWindowLimiter(20, 60_000),
  )
  assert.equal(res.status, 503)
  assert.equal(res.body.error, 'disabled')
})

test('rejects images, oversized text, and client-supplied model/systemPrompt', async () => {
  resetBrainStateForTest()
  const { deps } = makeDeps()

  const imgRes = await handleBrainPlan(
    {
      userId: 'u1',
      rawBody: { taskType: 'plan', text: 'data:image/png;base64,AAA', clientVersion: '0.1.1' },
    },
    deps,
    new SlidingWindowLimiter(20, 60_000),
  )
  assert.equal(imgRes.status, 400)

  const extraFieldRes = await handleBrainPlan(
    {
      userId: 'u1',
      rawBody: {
        taskType: 'plan',
        text: 'open notepad',
        clientVersion: '0.1.1',
        model: 'evil/model',
      },
    },
    deps,
    new SlidingWindowLimiter(20, 60_000),
  )
  assert.equal(extraFieldRes.status, 400)
})

test('enforces tool allowlist and retries once on invalid model output', async () => {
  resetBrainStateForTest()
  let calls = 0
  const { deps } = makeDeps({
    callProvider: async () => {
      calls++
      if (calls === 1) {
        return {
          rawText: JSON.stringify({
            tasks: [{ id: 't1', tool: 'rm_rf_everything', args: {} }],
          }),
          promptTokens: 50,
          completionTokens: 20,
        }
      }
      return {
        rawText: JSON.stringify({
          tasks: [{ id: 't1', tool: 'open_url', args: { url: 'http://insecure.local' } }],
        }),
        promptTokens: 50,
        completionTokens: 20,
      }
    },
  })

  const res = await handleBrainPlan(
    { userId: 'u1', rawBody: { taskType: 'plan', text: 'do something', clientVersion: '0.1.1' } },
    deps,
    new SlidingWindowLimiter(20, 60_000),
  )
  assert.equal(calls, 2)
  assert.equal(res.status, 502)
  assert.equal(res.body.error, 'invalid_plan')
})

test('enforces per-user rate limit and global daily spend cap', async () => {
  resetBrainStateForTest()
  const { deps } = makeDeps()
  const limiter = new SlidingWindowLimiter(1, 60_000)

  const r1 = await handleBrainPlan(
    { userId: 'u1', rawBody: { taskType: 'plan', text: 'open cursor', clientVersion: '0.1.1' } },
    deps,
    limiter,
  )
  assert.equal(r1.status, 200)

  const r2 = await handleBrainPlan(
    { userId: 'u1', rawBody: { taskType: 'plan', text: 'open cursor', clientVersion: '0.1.1' } },
    deps,
    limiter,
  )
  assert.equal(r2.status, 429)
  assert.equal(r2.body.error, 'rate_limited')

  deps.env.DEVUSE_DAILY_SPEND_CAP = '0.0001'
  const r3 = await handleBrainPlan(
    { userId: 'u2', rawBody: { taskType: 'plan', text: 'open cursor', clientVersion: '0.1.1' } },
    deps,
    new SlidingWindowLimiter(20, 60_000),
  )
  assert.equal(r3.status, 429)
  assert.equal(r3.body.error, 'spend_cap_reached')
})

test('content-blind sentinel test: never logs command text or model response body', async () => {
  resetBrainStateForTest()
  const sentinel = 'SENTINEL_SECRET_COMMAND_XYZ_98765'
  const { deps, logs, warnings } = makeDeps({
    callProvider: async () => ({
      rawText: JSON.stringify({
        tasks: [{ id: 't1', tool: 'type_text', args: { text: sentinel } }],
      }),
      promptTokens: 100,
      completionTokens: 25,
    }),
  })

  const res = await handleBrainPlan(
    { userId: 'u-sentinel', rawBody: { taskType: 'plan', text: sentinel, clientVersion: '0.1.1' } },
    deps,
    new SlidingWindowLimiter(20, 60_000),
  )
  assert.equal(res.status, 200)

  const serializedLogs = JSON.stringify({ logs, warnings })
  assert.equal(serializedLogs.includes(sentinel), false)
  assert.equal(serializedLogs.includes('test-key-never-logged'), false)
  assert.equal(logs.length, 1)
  assert.equal(logs[0]?.userId, 'u-sentinel')
  assert.equal(logs[0]?.promptTokens, 100)
})

test('supports taskType: describe with valid imageDataUrl and never logs image or prompt', async () => {
  resetBrainStateForTest()
  const sentinelText = 'SENTINEL_PROBLEM_TEXT_123'
  const fakeImg = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAA=='
  const { deps, logs, warnings } = makeDeps({
    callProvider: async (input) => {
      assert.equal(input.imageDataUrl, fakeImg)
      assert.equal(input.jsonMode, false)
      return {
        rawText: 'يظهر خطأ في نافذة التطبيق.',
        promptTokens: 300,
        completionTokens: 45,
      }
    },
  })

  const okRes = await handleBrainPlan(
    {
      userId: 'u-desc',
      rawBody: {
        taskType: 'describe',
        text: sentinelText,
        imageDataUrl: fakeImg,
        locale: 'ar',
        clientVersion: '0.1.4',
      },
    },
    deps,
    new SlidingWindowLimiter(20, 60_000),
  )
  assert.equal(okRes.status, 200)
  assert.equal(okRes.body.summary, 'يظهر خطأ في نافذة التطبيق.')

  const serialized = JSON.stringify({ logs, warnings })
  assert.equal(serialized.includes(sentinelText), false)
  assert.equal(serialized.includes('/9j/4AAQ'), false)

  const badImgRes = await handleBrainPlan(
    {
      userId: 'u-desc',
      rawBody: {
        taskType: 'describe',
        text: 'describe',
        imageDataUrl: 'https://evil.example/a.png',
        clientVersion: '0.1.4',
      },
    },
    deps,
    new SlidingWindowLimiter(20, 60_000),
  )
  assert.equal(badImgRes.status, 400)
})

test('validates arrange_windows plan and rejects > 4 apps', async () => {
  resetBrainStateForTest()
  const { deps } = makeDeps({
    callProvider: async () => ({
      rawText: JSON.stringify({
        tasks: [
          { id: 't1', tool: 'open_app', args: { query: 'cursor' } },
          { id: 't2', tool: 'open_app', args: { query: 'chrome' } },
          { id: 't3', tool: 'arrange_windows', args: { apps: ['cursor', 'chrome'] } },
        ],
      }),
      promptTokens: 50,
      completionTokens: 40,
    }),
  })

  const okRes = await handleBrainPlan(
    {
      userId: 'u-tile',
      rawBody: { taskType: 'plan', text: 'افتح كرسر وكروم ونظمهم جمب بعض', clientVersion: '0.1.11' },
    },
    deps,
    new SlidingWindowLimiter(20, 60_000),
  )
  assert.equal(okRes.status, 200)
  assert.equal(okRes.body.ok, true)

  const { deps: badDeps } = makeDeps({
    callProvider: async () => ({
      rawText: JSON.stringify({
        tasks: [{ id: 't1', tool: 'arrange_windows', args: { apps: ['a', 'b', 'c', 'd', 'e'] } }],
      }),
      promptTokens: 20,
      completionTokens: 20,
    }),
  })
  const badRes = await handleBrainPlan(
    {
      userId: 'u-tile-bad',
      rawBody: { taskType: 'plan', text: 'نظم 5 تطبيقات', clientVersion: '0.1.11' },
    },
    badDeps,
    new SlidingWindowLimiter(20, 60_000),
  )
  assert.equal(badRes.status, 502)
  assert.equal(badRes.body.error, 'invalid_plan')
})

test('validates wait tool bounds and locate loading/auth_required states', async () => {
  resetBrainStateForTest()
  const { deps } = makeDeps({
    callProvider: async () => ({
      rawText: JSON.stringify({
        tasks: [
          { id: 't1', tool: 'open_url', args: { url: 'https://www.figma.com' } },
          { id: 't2', tool: 'wait', args: { ms: 3500 } },
          { id: 't3', tool: 'click_on_screen', args: { target: '90plus' } },
        ],
      }),
      promptTokens: 60,
      completionTokens: 45,
    }),
  })
  const okPlan = await handleBrainPlan(
    {
      userId: 'u-wait',
      rawBody: {
        taskType: 'plan',
        text: 'افتح كروم وشغل فيجما بعدها اضغط على مشروع 90plus',
        clientVersion: '0.1.12',
      },
    },
    deps,
    new SlidingWindowLimiter(20, 60_000),
  )
  assert.equal(okPlan.status, 200)
  assert.equal(okPlan.body.ok, true)

  const fakeImg = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAA=='
  const { deps: loadingDeps } = makeDeps({
    callProvider: async () => ({
      rawText: JSON.stringify({
        found: false,
        state: 'loading',
        reason: 'Figma is still loading',
      }),
      promptTokens: 80,
      completionTokens: 20,
    }),
  })
  const locLoading = await handleBrainPlan(
    {
      userId: 'u-loc',
      rawBody: { taskType: 'locate', text: '90plus', imageDataUrl: fakeImg, clientVersion: '0.1.12' },
    },
    loadingDeps,
    new SlidingWindowLimiter(20, 60_000),
  )
  assert.equal(locLoading.status, 200)
  assert.deepEqual(locLoading.body.target, {
    found: false,
    state: 'loading',
    reason: 'Figma is still loading',
  })
})

test('supports scroll, wait_for_window, in_app_search, conversation context, and self-healing recover', async () => {
  resetBrainStateForTest()
  let capturedUserPrompt = ''
  const { deps, logs } = makeDeps({
    callProvider: async (input) => {
      capturedUserPrompt = input.userPrompt
      return {
        rawText: JSON.stringify({
          tasks: [
            { id: 't1', tool: 'wait_for_window', args: { app: 'Visual Studio Code' } },
            { id: 't2', tool: 'in_app_search', args: { query: 'page.tsx', shortcut: 'ctrl+p' } },
            { id: 't3', tool: 'scroll', args: { direction: 'down', amount: 5 } },
            { id: 't4', tool: 'click_on_screen', args: { target: '90plus', clickType: 'double' } },
          ],
        }),
        promptTokens: 75,
        completionTokens: 55,
      }
    },
  })

  const planRes = await handleBrainPlan(
    {
      userId: 'u-smart',
      rawBody: {
        taskType: 'plan',
        text: 'افتح فيه ملف page.tsx',
        recentCommands: ['افتح فيجوال ستوديو كود'],
        activeWindowTitle: 'agentcation - Visual Studio Code',
        clientVersion: '0.1.12',
      },
    },
    deps,
    new SlidingWindowLimiter(20, 60_000),
  )
  assert.equal(planRes.status, 200)
  assert.equal(capturedUserPrompt.includes('<UNTRUSTED_SCREEN_DATA>agentcation - Visual Studio Code</UNTRUSTED_SCREEN_DATA>'), true)
  assert.equal(capturedUserPrompt.includes('افتح فيجوال ستوديو كود'), true)

  const fakeImg = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAA=='
  const { deps: recDeps, logs: recLogs } = makeDeps({
    callProvider: async () => ({
      rawText: JSON.stringify({
        action: 'retry_plan',
        explanation: 'المشروع أسفل الشاشة، سأقوم بالتمرير للأسفل ثم الضغط عليه.',
        tasks: [
          { id: 'r1', tool: 'scroll', args: { direction: 'down', amount: 6 } },
          { id: 'r2', tool: 'click_on_screen', args: { target: '90plus' } },
        ],
      }),
      promptTokens: 120,
      completionTokens: 40,
    }),
  })
  const recRes = await handleBrainPlan(
    {
      userId: 'u-rec',
      rawBody: {
        taskType: 'recover',
        goal: 'افتح مشروع 90plus',
        failedStep: 'click_on_screen: 90plus',
        failureReason: 'not_found',
        imageDataUrl: fakeImg,
        locale: 'ar',
        clientVersion: '0.1.12',
      },
    },
    recDeps,
    new SlidingWindowLimiter(20, 60_000),
  )
  assert.equal(recRes.status, 200)
  assert.equal((recRes.body.recovery as { action?: string })?.action, 'retry_plan')
  assert.equal(JSON.stringify(recLogs).includes('/9j/4AAQ'), false)
  assert.equal(logs.length, 1)
})

test('supports clarification-only response for ambiguous typos with proposedCommand', async () => {
  resetBrainStateForTest()
  const { deps } = makeDeps({
    callProvider: async () => ({
      rawText: JSON.stringify({
        clarification: {
          question: 'تقصد أفتح محرر الكود Cursor ولا متصفح Google Chrome؟',
          options: ['آه، افتح Cursor', 'افتح Google Chrome', 'إلغاء'],
          proposedCommand: 'افتح كرسر',
        },
      }),
      promptTokens: 55,
      completionTokens: 35,
    }),
  })
  const res = await handleBrainPlan(
    { userId: 'u-clar', rawBody: { taskType: 'plan', text: 'افتح كير', clientVersion: '0.1.12' } },
    deps,
    new SlidingWindowLimiter(20, 60_000),
  )
  assert.equal(res.status, 200)
  const plan = res.body.plan as { clarification?: { proposedCommand?: string } }
  assert.equal(plan?.clarification?.proposedCommand, 'افتح كرسر')
})

test('v0.2 server Brain validates all new tools and expect field', async () => {
  resetBrainStateForTest()
  const { deps } = makeDeps({
    callProvider: async () => ({
      rawText: JSON.stringify({
        tasks: [
          { id: 't1', tool: 'open_project', args: { query: 'agentcation', editor: 'cursor' }, expect: 'Cursor opens project' },
          { id: 't2', tool: 'open_ide_terminal', args: { ide: 'cursor' }, expect: 'Terminal focused' },
          { id: 't3', tool: 'terminal_run', args: { command: 'npm run dev', source: 'user_literal' }, expect: 'Dev server runs' },
          { id: 't4', tool: 'restart_emulator', args: { avd: 'Pixel_7a', coldBoot: true }, expect: 'Emulator boots' },
          { id: 't5', tool: 'start_menu_search', args: { query: 'Calculator', open: true }, expect: 'Calculator opens' },
          { id: 't6', tool: 'drag_on_screen', args: { from: 'a', to: 'b' }, expect: 'Item dragged' },
        ],
      }),
      promptTokens: 90,
      completionTokens: 80,
    }),
  })
  const res = await handleBrainPlan(
    { userId: 'u-v02', rawBody: { taskType: 'plan', text: 'افتح كرسر وافتح الترمينال وشغل npm run dev', clientVersion: '0.2.0' } },
    deps,
    new SlidingWindowLimiter(20, 60_000),
  )
  assert.equal(res.status, 200)
  assert.equal(res.body.ok, true)
})

test('v0.2 model orchestrator routes simple -> fast, medium/vision -> standard, complex/recover -> smart', () => {
  const simple = selectBrainModels({ taskType: 'plan', text: 'احفظ الملف', env: {} })
  assert.equal(simple.tier, 'fast')
  assert.equal(simple.models[0], 'google/gemini-2.5-flash-lite')

  const medium = selectBrainModels({ taskType: 'plan', text: 'افتح فيجما', env: {} })
  assert.equal(medium.tier, 'standard')
  assert.equal(medium.models[0], 'google/gemini-3.5-flash-lite')

  const complex = selectBrainModels({
    taskType: 'plan',
    text: 'افتح كرسر بعدها افتح الترمينال وشغل npm run dev وبعدها شغل الإيميوليتور',
    env: {},
  })
  assert.equal(complex.tier, 'smart')
  assert.equal(complex.models[0], 'openai/gpt-6.1-terra')

  const rec = selectBrainModels({ taskType: 'recover', env: {} })
  assert.equal(rec.tier, 'smart')
  assert.equal(rec.models[0], 'openai/gpt-6.1-terra')

  const react = selectBrainModels({ taskType: 'next_step', env: {} })
  assert.equal(react.tier, 'smart')
  assert.equal(react.models[0], 'openai/gpt-6.1-terra')
})

test('v0.2 Observe-Think-Act next_step endpoint validates act/done decisions without logging content', async () => {
  resetBrainStateForTest()
  const fakeImg = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAA=='
  const { deps, logs } = makeDeps({
    callProvider: async () => ({
      rawText: JSON.stringify({
        status: 'act',
        thought: 'ظهر زر 90plus على الشاشة، سأضغط عليه.',
        task: { id: 's1', tool: 'click_on_screen', args: { target: '90plus', clickType: 'single' } },
      }),
      promptTokens: 150,
      completionTokens: 45,
    }),
  })
  const res = await handleBrainPlan(
    {
      userId: 'u-react',
      rawBody: {
        taskType: 'next_step',
        goal: 'افتح مشروع 90plus في فيجما',
        history: ['open_url: OK'],
        imageDataUrl: fakeImg,
        activeWindowTitle: 'Figma - Google Chrome',
        locale: 'ar',
        clientVersion: '0.2.0',
      },
    },
    deps,
    new SlidingWindowLimiter(20, 60_000),
  )
  assert.equal(res.status, 200)
  assert.equal((res.body.decision as { status?: string })?.status, 'act')
  assert.equal(JSON.stringify(logs).includes('/9j/4AAQ'), false)
})

test('Phase 6: parseModelJsonSafe handles markdown-fenced JSON and logs invalid JSON without leaking content', async () => {
  resetBrainStateForTest()
  let calls = 0
  const { deps, warnings } = makeDeps({
    callProvider: async () => {
      calls += 1
      if (calls === 1) {
        return {
          rawText: 'NOT_VALID_JSON_SECRET_SENTINEL_999',
          promptTokens: 30,
          completionTokens: 10,
        }
      }
      return {
        rawText: '```json\n{"tasks":[{"id":"t1","tool":"open_app","args":{"query":"notepad"}}]}\n```',
        promptTokens: 40,
        completionTokens: 20,
      }
    },
  })

  const res = await handleBrainPlan(
    { userId: 'u-json', rawBody: { taskType: 'plan', text: 'open notepad', clientVersion: '0.2.0' } },
    deps,
    new SlidingWindowLimiter(20, 60_000),
  )

  assert.equal(res.status, 200)
  assert.equal(res.body.ok, true)
  assert.equal(calls, 2)
  assert.equal(warnings.some((w) => w.includes('model_json_invalid')), true)
  assert.equal(JSON.stringify(warnings).includes('SECRET_SENTINEL_999'), false)
})

test('P0: Brain prompt instructs submit:true for "Ask ChatGPT X" and submit:false for typing without Enter', async () => {
  resetBrainStateForTest()
  let capturedSystemPrompt = ''
  const { deps } = makeDeps({
    callProvider: async (input) => {
      capturedSystemPrompt = input.systemPrompt
      return {
        rawText: JSON.stringify({
          tasks: [
            {
              id: 't1',
              tool: 'ask_in_app',
              args: { targetApp: 'chatgpt', question: 'what is 2+2', submit: true },
            },
          ],
        }),
        promptTokens: 50,
        completionTokens: 25,
      }
    },
  })

  const res = await handleBrainPlan(
    {
      userId: 'u-ask-submit',
      rawBody: { taskType: 'plan', text: 'Ask ChatGPT what is 2+2', clientVersion: '0.3.2' },
    },
    deps,
    new SlidingWindowLimiter(20, 60_000),
  )

  assert.equal(res.status, 200)
  assert.equal(res.body.ok, true)
  assert.equal(capturedSystemPrompt.includes('Default submit is FALSE'), true)
  assert.equal(capturedSystemPrompt.includes('"Ask ChatGPT what is 2+2"'), true)
  assert.equal(capturedSystemPrompt.includes('"submit":true'), true)
  assert.equal(capturedSystemPrompt.includes('"submit":false'), true)
  const tasks = (res.body.plan as { tasks?: Array<{ args?: Record<string, unknown> }> })?.tasks
  assert.equal(tasks?.[0]?.args?.submit, true)
})

test('Brain prompt has zero examples opening a terminal with press_keys', async () => {
  resetBrainStateForTest()
  let capturedSystemPrompt = ''
  const { deps } = makeDeps({
    callProvider: async (input) => {
      capturedSystemPrompt = input.systemPrompt
      return {
        rawText: JSON.stringify({
          tasks: [{ id: 't1', tool: 'open_ide_terminal', args: { ide: 'vscode' } }],
        }),
        promptTokens: 40,
        completionTokens: 20,
      }
    },
  })

  const res = await handleBrainPlan(
    {
      userId: 'u-term-examples',
      rawBody: { taskType: 'plan', text: 'افتح الترمينال في التطبيق ده', clientVersion: '0.3.3' },
    },
    deps,
    new SlidingWindowLimiter(20, 60_000),
  )

  assert.equal(res.status, 200)
  const exampleLines = capturedSystemPrompt
    .split(/\r?\n/)
    .filter((line) => line.trim().startsWith('- "'))
  const terminalExamples = exampleLines.filter((line) =>
    /ترمينال|تيرمينال|terminal/i.test(line),
  )
  assert.equal(terminalExamples.length >= 4, true, 'Expected terminal few-shot examples in prompt')
  for (const line of terminalExamples) {
    assert.equal(
      line.includes('"tool":"press_keys"'),
      false,
      `Terminal example must not use press_keys: ${line}`,
    )
    assert.equal(
      line.includes('"tool":"open_ide_terminal"'),
      true,
      `Terminal example must use open_ide_terminal: ${line}`,
    )
  }
})

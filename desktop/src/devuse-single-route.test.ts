import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  askInApp,
  canLocalPipelineClaim,
  createDevuseEngine,
  parseCommand,
  type EngineEvent,
} from '@devuse/engine'

const mockVisibility = {
  isWidgetVisible: () => true,
  showWidget: async () => undefined,
}

const FIVE_FAILED_COMMANDS = [
  'افتح شات جي بي تي واكتبله اهلا عامل اي انا ديف يوز بكلمك',
  'افتح جيميناي واسأله عن أفضل 3 طرق لتعلم TypeScript وقولي رد ايه',
  'Open VS Code, open its terminal, and run npm --version',
  'افتح كروم وشغل يوتيوب وبعدها ابحث عن lofi coding music',
  'افتح التيرمينال وشغل git reset --hard',
]

test('Single Router: local pipeline may ONLY claim pure open_app/open_url/focus_app with high confidence, NEVER any of the 5 failed commands', () => {
  // Pure simple open/url/focus commands ARE allowed to use local pipeline
  assert.equal(canLocalPipelineClaim(parseCommand('افتح كروم')), true)
  assert.equal(canLocalPipelineClaim(parseCommand('open https://github.com')), true)
  assert.equal(canLocalPipelineClaim(parseCommand('ركز على VS Code')), true)

  // Every single one of the 5 failed commands MUST be rejected by local pipeline -> routed to engine/Brain
  for (const cmd of FIVE_FAILED_COMMANDS) {
    const parsed = parseCommand(cmd)
    assert.equal(
      canLocalPipelineClaim(parsed),
      false,
      `Local pipeline MUST NOT claim: "${cmd}" (parsed intent=${parsed.intent})`,
    )
  }

  // Typing, searching, terminal, unknown words must also be rejected by local pipeline
  assert.equal(canLocalPipelineClaim(parseCommand('اكتب مرحبا')), false)
  assert.equal(canLocalPipelineClaim(parseCommand('ابحث عن react')), false)
  assert.equal(canLocalPipelineClaim(parseCommand('شغل git status')), false)
  assert.equal(canLocalPipelineClaim(parseCommand('شغل npm run dev')), false)
})

test('Terminal Safety: git reset --hard shows native confirmation with exact command and Cancel runs nothing', async () => {
  const confirmCalls: Array<{ action: string; risk: string }> = []
  let terminalExecuted = false

  const engine = createDevuseEngine({
    paths: { getUserDataDir: () => fs.mkdtempSync(path.join(os.tmpdir(), 'devuse-sr-term-')) },
    visibility: mockVisibility,
    settings: {
      getSettings: () => ({ armingDelayMs: 0, language: 'ar', visionConsentGranted: true, allowedProjectDirs: [] }),
      updateSettings: () => undefined,
    },
    confirm: {
      confirmHighRisk: async (action, risk) => {
        confirmCalls.push({ action, risk })
        return false // User clicks Cancel!
      },
    },
    model: {
      plan: async () => ({
        ok: true,
        plan: {
          tasks: [
            {
              id: 't1',
              tool: 'terminal_run',
              args: { command: 'git reset --hard', source: 'user_literal' },
              expect: 'run git reset --hard',
            },
          ],
        },
      }),
    },
  })

  const events: EngineEvent[] = []
  for await (const ev of engine.submitCommand({
    id: 'cmd-term-cancel-1',
    sessionId: 'sess-term-1',
    text: 'افتح التيرمينال وشغل git reset --hard',
  })) {
    events.push(ev)
  }

  assert.equal(confirmCalls.length, 1, 'Must show native confirmation dialog')
  assert.equal(confirmCalls[0]!.risk, 'high')
  assert.ok(
    confirmCalls[0]!.action.includes('git reset --hard'),
    `Confirmation must include exact command, got: ${confirmCalls[0]!.action}`,
  )
  assert.equal(terminalExecuted, false)
  const finalRes = events.find((e) => e.type === 'result')
  assert.ok(finalRes && finalRes.type === 'result')
  assert.equal(finalRes.ok, false)
})

test('ask_in_app: prefers installed desktop app, never trusts ?q=, verifies text typed AND message sent (no fake VERIFIED)', async () => {
  // 1) Prefers installed desktop app (even if not already open) via launchDesktopApp
  let desktopLaunched = false
  let webOpened = false
  let inputText = ''
  let sent = false

  const deskRes = await askInApp(
    { targetApp: 'chatgpt', question: 'اهلا عامل اي انا ديف يوز بكلمك', submit: true },
    {
      openUrl: async () => {
        webOpened = true
        return { ok: true }
      },
      focusDesktopApp: async () => ({ ok: false }),
      launchDesktopApp: async (app) => {
        if (app.toLowerCase().includes('chatgpt')) {
          desktopLaunched = true
          return { ok: true, title: 'ChatGPT' }
        }
        return { ok: false }
      },
      focusInputViaUia: async () => true,
      typeQuestion: async (q) => {
        inputText = q
        return { ok: true }
      },
      sendEnter: async () => {
        sent = true
        inputText = '' // input clears after sending!
        return { ok: true }
      },
      waitForStable: async () => undefined,
      readReplyViaDescribe: async () => ({ ok: true, summary: '' }),
      assertRisky: () => undefined,
      skipVisibilityGate: true,
      inputFieldDeps: {
        readFocusedInputValue: async () => inputText,
        typeTextFn: async (t) => {
          inputText = t
          return { ok: true, mode: 'clipboard', summary: 'pasted' }
        },
        pressKeysFn: async (k) => {
          if (k === 'Enter') {
            sent = true
            inputText = '' // cleared on send!
          }
          return { ok: true, summary: k }
        },
        sleep: async () => undefined,
      },
    },
  )
  assert.equal(desktopLaunched, true, 'Must launch installed ChatGPT desktop app when present')
  assert.equal(webOpened, false, 'Must NOT open browser when desktop app succeeded')
  assert.equal(sent, true)
  assert.equal(deskRes.ok, true)
  assert.equal(deskRes.verdict, 'VERIFIED')

  // 2) Web fallback: NEVER trusts ?q= even for English Claude/ChatGPT, AND never returns VERIFIED if send cannot be confirmed
  let openedUrl = ''
  let boxValue = ''
  const unconfirmedRes = await askInApp(
    { targetApp: 'claude', question: 'what is the difference between REST and GraphQL', submit: true, preferWeb: true },
    {
      openUrl: async (u) => {
        openedUrl = u
        return { ok: true }
      },
      focusDesktopApp: async () => ({ ok: false }),
      focusInputViaUia: async () => true,
      typeQuestion: async (q) => {
        boxValue = q
        return { ok: true }
      },
      sendEnter: async () => ({ ok: true }), // boxValue stays non-empty -> send NOT confirmed!
      waitForStable: async () => undefined,
      readReplyViaDescribe: async () => ({ ok: true, summary: '' }),
      assertRisky: () => undefined,
      skipVisibilityGate: true,
      inputFieldDeps: {
        captureScreen: async () => 'data:image/jpeg;base64,' + 'S'.repeat(1200), // identical before & after Enter!
        locateViaVision: async () => ({ ok: true, found: true, xNorm: 0.5, yNorm: 0.85, label: 'Prompt box' }),
        clickAt: async () => ({ ok: true }),
        readFocusedInputValue: async () => boxValue,
        typeTextFn: async (t) => {
          boxValue = t
          return { ok: true, mode: 'ascii', summary: 'typed' }
        },
        pressKeysFn: async () => ({ ok: true, summary: 'Enter' }), // boxValue NOT cleared!
        sleep: async () => undefined,
      },
    },
  )
  assert.equal(openedUrl.includes('?q='), false, `Must NEVER trust ?q= URL, got: ${openedUrl}`)
  assert.equal(unconfirmedRes.verdict, 'UNVERIFIED', 'Must NOT return VERIFIED when send was not confirmed')
  assert.match(unconfirmedRes.summary, /couldn't confirm|لم أتمكن من التأكد/i)
})

test('Vision Consent: refusing consent returns explicit refusal and NEVER degrades silently', async () => {
  let consentAsked = false
  let searchRanBlindly = false

  const engine = createDevuseEngine({
    paths: { getUserDataDir: () => fs.mkdtempSync(path.join(os.tmpdir(), 'devuse-sr-consent-')) },
    visibility: mockVisibility,
    settings: {
      getSettings: () => ({ armingDelayMs: 0, language: 'ar', visionConsentGranted: false, allowedProjectDirs: [] }),
      updateSettings: () => undefined,
    },
    requestVisionConsent: async () => {
      consentAsked = true
      return false // User refuses!
    },
    model: {
      plan: async () => ({
        ok: true,
        plan: {
          tasks: [
            {
              id: 't1',
              tool: 'in_app_search',
              args: { query: 'lofi coding music', preferVisualIcon: true },
              expect: 'search visually in YouTube',
            },
          ],
        },
      }),
    },
    clickAt: async () => {
      searchRanBlindly = true
      return { ok: true }
    },
  })

  const events: EngineEvent[] = []
  for await (const ev of engine.submitCommand({
    id: 'cmd-consent-refused-1',
    sessionId: 'sess-consent-1',
    text: 'افتح كروم وشغل يوتيوب وبعدها ابحث عن lofi coding music',
  })) {
    events.push(ev)
  }

  assert.equal(consentAsked, true, 'Must request vision consent when needed')
  assert.equal(searchRanBlindly, false, 'Must NOT degrade silently when consent is refused')
  const finalRes = events.find((e) => e.type === 'result')
  assert.ok(finalRes && finalRes.type === 'result')
  assert.equal(finalRes.ok, false)
  assert.match(finalRes.summary, /إذن|موافقة|consent|refused|رفض/i)
})

test('Opt-in Local Debug Trace: writes route, tools, outcomeCodes, serverStatus with ZERO typed text', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'devuse-sr-trace-'))
  const secretTypedText = 'SUPER_SECRET_USER_TEXT_998877'
  process.env.DEVUSE_DEBUG_TRACE = '1'
  try {
    const engine = createDevuseEngine({
      paths: { getUserDataDir: () => tmpDir },
      visibility: mockVisibility,
      settings: {
        getSettings: () => ({ armingDelayMs: 0, language: 'ar', visionConsentGranted: true, allowedProjectDirs: [] }),
        updateSettings: () => undefined,
      },
      model: {
        plan: async () => ({
          ok: true,
          statusCode: 200,
          plan: {
            tasks: [{ id: 't1', tool: 'wait', args: { ms: 300 }, expect: 'wait briefly' }],
          },
        }),
      },
    })

    for await (const _ev of engine.submitCommand({
      id: 'cmd-trace-1',
      sessionId: 'sess-trace-1',
      text: `افتح شات جي بي تي واكتبله ${secretTypedText}`,
    })) {
      // drain
    }

    const tracePath = path.join(tmpDir, 'devuse-debug-trace.jsonl')
    assert.equal(fs.existsSync(tracePath), true, 'Must write opt-in debug trace JSONL')
    const raw = fs.readFileSync(tracePath, 'utf8')
    assert.equal(raw.includes(secretTypedText), false, 'Trace must NEVER contain typed/prompt text')
    const entry = JSON.parse(raw.trim().split('\n')[0]!) as Record<string, unknown>
    assert.equal(entry.commandId, 'cmd-trace-1')
    assert.equal(entry.route, 'brain')
    assert.ok(Array.isArray(entry.tools))
    assert.ok(Array.isArray(entry.outcomeCodes))
  } finally {
    delete process.env.DEVUSE_DEBUG_TRACE
  }
})

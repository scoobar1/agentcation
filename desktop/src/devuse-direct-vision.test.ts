import assert from 'node:assert/strict'
import test from 'node:test'
import { classifySensitiveActionConfirmation, isPrivacyDenied } from '@devuse/engine'
import { DirectVisionClient } from './devuse-direct-vision'
import { GatewayBrainAdapter } from './devuse-gateway'

test('Part A: DirectVisionClient sends screenshots ONLY to OpenRouter, never to our server, and falls back Terra -> Gemini', async () => {
  const serverUrls: string[] = []
  const providerModelsTried: string[] = []

  const direct = new DirectVisionClient(
    'https://agintication.com',
    async (url, init) => {
      serverUrls.push(url)
      assert.equal(init.body.includes('data:image/'), false, 'No screenshot may ever touch our server')
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          key: 'sk-or-child-ephemeral-123456',
          keyHash: 'hash_12345678',
          expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
          limitUsd: 0.25,
          primaryModel: 'openai/gpt-6.1-terra',
          fallbackModels: ['google/gemini-2.5-flash', 'openai/gpt-4.1-mini'],
          allowedModels: ['openai/gpt-6.1-terra', 'google/gemini-2.5-flash', 'openai/gpt-4.1-mini'],
        }),
      }
    },
    {
      directFetch: async (url, init) => {
        assert.equal(url, 'https://openrouter.ai/api/v1/chat/completions')
        const body = JSON.parse(init.body) as { model: string; provider?: { data_collection?: string } }
        assert.equal(body.provider?.data_collection, 'deny')
        providerModelsTried.push(body.model)
        if (body.model === 'openai/gpt-6.1-terra') {
          return { ok: false, status: 502, json: async () => ({ error: 'transient' }) }
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            choices: [{ message: { content: JSON.stringify({ found: true, xNorm: 0.5, yNorm: 0.4, label: 'Run' }) } }],
            usage: { prompt_tokens: 1200, completion_tokens: 45 },
          }),
        }
      },
    },
  )

  const gateway = new GatewayBrainAdapter(
    'https://agintication.com',
    async () => {
      throw new Error('Server /api/devuse/brain must NOT be called for locate')
    },
    direct,
  )

  const res = await gateway.locate({
    taskType: 'locate',
    text: 'Run button',
    imageDataUrl: 'data:image/jpeg;base64,' + 'A'.repeat(64),
    clientVersion: '0.3.5',
  })

  assert.equal(res.ok, true)
  if (res.ok && res.target.found) {
    assert.equal(res.target.label, 'Run')
  }
  assert.deepEqual(serverUrls, ['https://agintication.com/api/devuse/vision-token'])
  assert.deepEqual(providerModelsTried, ['openai/gpt-6.1-terra', 'google/gemini-2.5-flash'])
})

test('Part A: privacy denylist blocks password managers, banking, checkout, incognito, and .env windows', () => {
  assert.ok(isPrivacyDenied('1Password - Vault', '1Password'))
  assert.ok(isPrivacyDenied('Stripe Checkout - Pay $20', 'chrome'))
  assert.ok(isPrivacyDenied('.env.local - Visual Studio Code', 'Code'))
  assert.ok(isPrivacyDenied('New Incognito Tab - Google Chrome', 'chrome'))
  assert.equal(isPrivacyDenied('index.ts - Visual Studio Code', 'Code'), null)
})

test('Part A: confirmation policy skips extra confirm on user-dictated send, but confirms model-decided send, delete, publish, payment', () => {
  // User explicitly dictated send -> NO extra confirmation
  assert.equal(
    classifySensitiveActionConfirmation({
      tool: 'ask_in_app',
      userPrompt: 'Ask ChatGPT what is 2+2 and send it',
      submit: true,
    }).requiresConfirmation,
    false,
  )
  assert.equal(
    classifySensitiveActionConfirmation({
      tool: 'ask_in_app',
      userPrompt: 'افتح شات جي بي تي واساله عن سعر الدهب',
      submit: true,
    }).requiresConfirmation,
    false,
  )

  // Model decided to send when user only asked to type -> CONFIRM
  const modelSend = classifySensitiveActionConfirmation({
    tool: 'ask_in_app',
    userPrompt: 'Open ChatGPT and write hello without pressing Enter',
    submit: true,
  })
  assert.equal(modelSend.requiresConfirmation, true)
  assert.equal(modelSend.category, 'model_decided_send')

  // Delete, publish, payment -> ALWAYS CONFIRM
  assert.equal(
    classifySensitiveActionConfirmation({
      tool: 'click_on_screen',
      userPrompt: 'clean up project',
      targetText: 'Delete repository',
    }).category,
    'delete',
  )
  assert.equal(
    classifySensitiveActionConfirmation({
      tool: 'click_on_screen',
      userPrompt: 'ship it',
      targetText: 'Publish release',
    }).category,
    'publish',
  )
  assert.equal(
    classifySensitiveActionConfirmation({
      tool: 'click_on_screen',
      userPrompt: 'finish order',
      targetText: 'Pay now',
    }).category,
    'payment',
  )
})

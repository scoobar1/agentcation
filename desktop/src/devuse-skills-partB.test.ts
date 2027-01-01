import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  SkillStoreService,
  createDevuseEngine,
  type EngineEvent,
} from '@devuse/engine'

test('Part B: SkillStore requires allStepsVerified + userApproved, starts as trial, promotes to verified at 3 successes, and strips coords/secrets/personal text', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'devuse-skills-'))
  const filePath = path.join(tmpDir, 'skills.json')
  try {
    const store = new SkillStoreService(filePath)

    // Refuses when not all steps verified
    const unverified = store.saveApprovedSkill({
      name: 'My Skill',
      commandText: 'open notepad and type hello',
      tasks: [{ id: 't1', tool: 'open_app', args: { query: 'notepad' }, expect: 'Notepad opens' }],
      allStepsVerified: false,
      userApproved: true,
    })
    assert.equal(unverified.ok, false)

    // Refuses when user did not approve
    const unapproved = store.saveApprovedSkill({
      name: 'My Skill',
      commandText: 'open notepad and type hello',
      tasks: [{ id: 't1', tool: 'open_app', args: { query: 'notepad' }, expect: 'Notepad opens' }],
      allStepsVerified: true,
      userApproved: false,
    })
    assert.equal(unapproved.ok, false)
    assert.equal(store.listSkills().length, 0)

    // Saves when verified + approved, strips coordinates & parameterizes personal text
    const saved = store.saveApprovedSkill({
      name: 'Search and Click',
      commandText: 'search for my secret note and click Run',
      tasks: [
        {
          id: 't1',
          tool: 'type_text',
          args: { text: 'my secret note', field: 'Search Box', xNorm: 0.42, yNorm: 0.18 },
          expect: 'Text appears in search box',
        },
        {
          id: 't2',
          tool: 'click_on_screen',
          args: { target: 'Run', xNorm: 0.81, yNorm: 0.22, coords: [810, 220] },
          expect: 'Run button clicked',
        },
      ],
      allStepsVerified: true,
      userApproved: true,
    })
    assert.equal(saved.ok, true)
    if (!saved.ok) return

    assert.equal(saved.skill.status, 'trial')
    assert.equal(saved.skill.successCount, 1)
    assert.deepEqual(saved.skill.parameters, ['text'])
    assert.deepEqual(saved.skill.steps[1]?.uiElement, { name: 'Run', controlType: 'Button' })

    // Verify skills.json on disk contains ZERO coordinates, ZERO passwords, ZERO personal text
    const diskRaw = fs.readFileSync(filePath, 'utf8')
    assert.equal(diskRaw.includes('xNorm'), false)
    assert.equal(diskRaw.includes('yNorm'), false)
    assert.equal(diskRaw.includes('coords'), false)
    assert.equal(diskRaw.includes('my secret note'), false)
    assert.equal(diskRaw.includes('{{text}}'), true)

    // Rejects saving commands containing passwords/API keys/emails
    const secretRejected = store.saveApprovedSkill({
      name: 'Bad Skill',
      commandText: 'run login',
      tasks: [
        {
          id: 't1',
          tool: 'terminal_run',
          args: { command: 'curl -H "Authorization: Bearer sk-or-v1-1234567890abcdef" https://example.com' },
        },
      ],
      allStepsVerified: true,
      userApproved: true,
    })
    assert.equal(secretRejected.ok, false)

    // Promotes trial -> verified at 3 successes
    const s2 = store.recordReplaySuccess(saved.skill.id)
    assert.equal(s2?.status, 'trial')
    assert.equal(s2?.successCount, 2)
    const s3 = store.recordReplaySuccess(saved.skill.id)
    assert.equal(s3?.status, 'verified')
    assert.equal(s3?.successCount, 3)

    // Parameterized matching works with a new parameter value
    const matched = store.matchSkill('search for another query and click Run')
    assert.ok(matched)
    assert.equal(matched?.params.text, 'another query')
    assert.equal(matched?.resolvedTasks[0]?.args.text, 'another query')
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('Part B: 5 skill replays execute with ZERO model calls, and breaking 1 step invokes Terra recover for that step only', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'devuse-replay-'))
  try {
    let planCalls = 0
    let recoverCalls = 0
    let lastRecoverGoal = ''
    let promptSaveCalled = 0
    let failStep2 = false

    const engine = createDevuseEngine(
      {
        paths: { getUserDataDir: () => tmpDir },
        settings: { getSettings: () => ({ armingDelayMs: 0, allowedProjectDirs: [], visionConsentGranted: true }) },
        visibility: { isWidgetVisible: () => true, showWidget: () => undefined },
        capture: {
          listSources: async () => [],
          capturePrimaryScreenDataUrl: async () => 'data:image/jpeg;base64,' + 'A'.repeat(64),
        },
        clientVersion: '0.3.5',
        disableDirectProvider: true,
        disableDescribeScreen: false,
        promptSaveSkill: async (suggestedName) => {
          promptSaveCalled += 1
          return { approved: true, name: suggestedName }
        },
        model: {
          plan: async () => {
            planCalls += 1
            return {
              ok: true,
              statusCode: 200,
              plan: {
                tasks: [
                  { id: 't1', tool: 'wait', args: { ms: 300 }, expect: 'Initial settle' },
                  { id: 't2', tool: 'wait', args: { ms: 300 }, expect: 'Middle step verified' },
                  { id: 't3', tool: 'wait', args: { ms: 300 }, expect: 'Final step verified' },
                ],
              },
            }
          },
          recover: async (req) => {
            recoverCalls += 1
            lastRecoverGoal = req.goal
            return {
              ok: true,
              recovery: {
                action: 'retry_plan',
                explanation: 'Repaired broken middle step',
                tasks: [{ id: 'r1', tool: 'wait', args: { ms: 300 }, expect: 'Middle step repaired' }],
              },
            }
          },
        },
      },
    )

    const runCmd = async (id: string) => {
      const events: EngineEvent[] = []
      for await (const ev of engine.submitCommand({ id, sessionId: 's1', text: 'run my three step workflow' })) {
        events.push(ev)
      }
      return events.find((e) => e.type === 'result')
    }

    // Run 1: Terra plans (1 plan call), all 3 steps verified, user approves save
    const r1 = await runCmd('learn-1')
    assert.equal(r1?.type === 'result' && r1.ok, true)
    assert.equal(planCalls, 1)
    assert.equal(promptSaveCalled, 1)

    const storeAfterLearn = new SkillStoreService(path.join(tmpDir, 'skills.json'))
    assert.equal(storeAfterLearn.listSkills().length, 1)
    assert.equal(storeAfterLearn.listSkills()[0]?.status, 'trial')

    // Runs 2..6: 5 replays with ZERO model calls!
    planCalls = 0
    recoverCalls = 0
    for (let i = 1; i <= 5; i += 1) {
      const rep = await runCmd(`replay-${i}`)
      assert.equal(rep?.type === 'result' && rep.ok, true, `Replay #${i} must succeed`)
    }
    assert.equal(planCalls, 0, '5 replays MUST make 0 plan calls')
    assert.equal(recoverCalls, 0, '5 replays MUST make 0 recover calls')

    const storeAfter5 = new SkillStoreService(path.join(tmpDir, 'skills.json'))
    assert.equal(storeAfter5.listSkills()[0]?.status, 'verified')
    assert.equal(storeAfter5.listSkills()[0]?.successCount, 6)

    // Now BREAK Step 2 on purpose in skills.json (invalid open_app that does not exist)
    const skillsPath = path.join(tmpDir, 'skills.json')
    const rawSkills = JSON.parse(fs.readFileSync(skillsPath, 'utf8'))
    rawSkills[0].steps[1] = {
      id: 't2',
      tool: 'open_app',
      args: { query: 'definitely_nonexistent_broken_app_xyz_999' },
      expectedResult: 'Middle step verified',
    }
    fs.writeFileSync(skillsPath, JSON.stringify(rawSkills, null, 2), 'utf8')

    // Replay with broken Step 2: Terra recover called ONCE for Step 2 ONLY, Step 3 continues locally!
    planCalls = 0
    recoverCalls = 0
    failStep2 = true
    const repairedRun = await runCmd('broken-step-run')
    assert.equal(failStep2, true)
    assert.equal(repairedRun?.type === 'result' && repairedRun.ok, true)
    assert.equal(planCalls, 0, 'Must NOT do a full replan')
    assert.equal(recoverCalls, 1, 'Must call Terra recover ONCE for the broken step only')
    assert.ok(lastRecoverGoal.includes('Repair ONLY this single failed skill step'))

    // Verify Step 2 was repaired in skills.json and next replay again makes 0 model calls!
    const afterRepairStore = new SkillStoreService(skillsPath)
    assert.equal(afterRepairStore.listSkills()[0]?.steps[1]?.tool, 'wait')
    planCalls = 0
    recoverCalls = 0
    const postRepairReplay = await runCmd('post-repair-replay')
    assert.equal(postRepairReplay?.type === 'result' && postRepairReplay.ok, true)
    assert.equal(planCalls, 0)
    assert.equal(recoverCalls, 0)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

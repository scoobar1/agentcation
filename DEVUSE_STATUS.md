# Devuse Full Status Audit (Read-Only)

**Audit date:** 2026-12-30  
**Target:** Devuse inside Agentication Desktop (`v0.3.2`, commit `cff4a1d`) and Next.js Web/API server (`c:\agenticatipon\agentcation`)  
**Mode:** Strictly read-only inspection, unit-test execution, live-harness run, and production log analysis. No code, config, or dependencies were modified.

**Status legend:**
- **WORKS** — Ran and verified end-to-end with runtime evidence.
- **PARTIAL** — Implemented and partially verified, or works only on a subset of paths / has confirmed defects.
- **BROKEN** — Confirmed failing at runtime via live run, logs, or deterministic code defect.
- **MISSING** — Not implemented in the codebase.
- **UNTESTED** — Code exists (and may have mocked unit tests), but was not verified live end-to-end.

---

## 1. Architecture

### 1.1 Command Trace: Chat Input -> Execution

Devuse accepts commands from **three entry points**:

1. **Desktop Main Window Chat** (`components/devuse/devuse-workspace.tsx` inside Electron `BrowserWindow`):
   - User types in `DevuseComposer` (`components/devuse/devuse-composer.tsx`) -> `DevuseWorkspace.submitUserText` (`components/devuse/devuse-workspace.tsx:241-355`) calls `window.desktop.devuse.submit({ id, sessionId, text })` (`lib/desktop-bridge.ts:38-46`).
   - Preload (`desktop/src/preload.ts:14-29`) invokes IPC `devuse:submit` with `apiVersion: 1`.
   - Main process (`desktop/src/devuse-service.ts:535-545`) validates sender (`assertTrustedDevuseSender`, `desktop/src/devuse-security.ts:62-75`), validates Zod schema (`DevuseSubmitSchema`), checks `DevuseRateLimiter` (12 req/60s), minimizes main window (`devuse-service.ts:487-490`), arms adaptive watchdog (`devuse-service.ts:436-470`), and starts `this.engine.submitCommand(...)`.
   - Events stream back via `win.webContents.send('devuse:event', ev)` (`devuse-service.ts:421-423`) and `this.island.handleEngineEvent(ev)` (`devuse-service.ts:417`, `desktop/src/devuse-island.ts:190-285`).

2. **Desktop Floating Quick Chat** (`Ctrl+Shift+U` / `Ctrl+Shift+Space`):
   - `desktop/src/main.ts:95-100` toggles `DevuseQuickChat` (`desktop/src/devuse-quick-chat.ts`, `desktop/renderer/quick-chat.html`, `desktop/src/quick-chat-preload.ts`).
   - Renderer sends `ipcRenderer.send('quick-chat:submit', text)` -> `devuseHost.submitCommandDirect({ id: 'qc-...', sessionId: 'quick-chat', text })` (`desktop/src/main.ts:78-84`).

3. **Mobile / Web Remote Control**:
   - Browser/PWA on `/dashboard/devuse` (`app/dashboard/devuse/page.tsx` -> `components/devuse/devuse-page.tsx` -> `DevuseWorkspace`) detects `window.desktop?.devuse` is absent (`devuse-workspace.tsx:130-177`).
   - Polls `GET /api/devuse/relay/status?since=<seq>` every 2s (`app/api/devuse/relay/status/route.ts` -> `lib/server/devuse-relay.ts:217-237`).
   - On submit, sends `POST /api/devuse/relay/command` (`app/api/devuse/relay/command/route.ts` -> `enqueueMobileCommand` in `lib/server/devuse-relay.ts:165-215`).
   - Desktop's `DevuseRelayClient` (`desktop/src/devuse-relay-client.ts:57-125`) polls `POST /api/devuse/relay/desktop` (`kind: 'poll'`) every 2.5s using `session.defaultSession.fetch` (Clerk cookies), receives queued `RelayAction`s, and calls `devuseHost.submitCommandDirect({ ..., isRemote: true })` (`desktop/src/devuse-service.ts:276-306`).
   - Engine events (except `lifecycle`) are forwarded back via `POST /api/devuse/relay/desktop` (`kind: 'event'`, `devuse-service.ts:424-429`), buffered up to 30 events on disconnect.

4. **Engine Routing & Execution (`packages/devuse-engine/src/engine.ts`)**:
   - Pre-parse via `parseCommand(input.text)` (`commandParser.ts`).
   - Fast-path bypasses BEFORE `beginUserSession` and 3s countdown: `isVisualClickRequest` (`engine.ts:335-483`), `isDescribeRequest` (`engine.ts:485-580`), and `isDirectChromeRequest` (`engine.ts:582-624`).
   - Otherwise: calls `beginUserSession(...)`, runs 3s arming countdown (`engine.ts:656-685`), then evaluates Single Router Rule (`canLocalPipelineClaim`, `engine.ts:116-130`):
     - Pure high-confidence (`>= 0.85`) `open_app` / `open_url` / `focus_app` with no `NON_LOCAL_SIGNAL_RE` match -> local `runCommandPipeline` (`commandPipeline.ts`).
     - Everything else -> checks `ProceduralMemoryService` (`engine.ts:843-854`), else calls `GatewayBrainAdapter.plan()` (`desktop/src/devuse-gateway.ts:144-171`) -> `POST /api/devuse/brain` (`app/api/devuse/brain/route.ts` -> `lib/server/devuse-brain.ts`).
   - Validated tasks (`planValidator.ts`) execute sequentially via `executeTaskPlan` (`taskExecutor.ts`) -> Win32/UIA/PowerShell (`psWorker.ts`, `winInput.ts`, `uiaLocator.ts`, `inputFieldEngine.ts`, `appLauncher.ts`, `ideTerminal.ts`, `emulatorTools.ts`, `startMenuSearch.ts`) and `@computer-use/nut-js` (`typingTools.ts`, `devuse-service.ts:132-186`).
   - On failure: optional 1-pass `recover` (`engine.ts:2235-2346`) -> 4-turn ReAct `next_step` (`engine.ts:2349-2481`) -> user screenshot escalation & `LearnedGuidesService` (`engine.ts:2484-2620`).

### 1.2 Components, Files, IPC Channels, and Server Calls

| Layer | Files | Channels / Endpoints |
|---|---|---|
| **Web / Mobile UI** | `app/dashboard/devuse/page.tsx`, `components/devuse/{devuse-page,devuse-workspace,devuse-composer,devuse-message-list,devuse-sidebar,types}.tsx`, `lib/desktop-bridge.ts` | `GET /api/devuse/relay/status`, `POST /api/devuse/relay/command`, `GET/POST /api/devuse/voice` |
| **Desktop Preload / Renderers** | `desktop/src/{preload,island-preload,quick-chat-preload,modal-preload}.ts`, `desktop/renderer/{island,quick-chat,native-modal,water-flow}.html` | Invoke: `devuse:submit`, `devuse:answer`, `devuse:confirm`, `devuse:stop`, `devuse:open-settings`, `devuse-modal:pick-folder`. Send/On: `devuse:event`, `island:action`, `island:state`, `quick-chat:{submit,close,open-app,open-settings,focus}`, `devuse-modal:{init,resolve}` |
| **Desktop Host Services** | `desktop/src/{main,devuse-service,devuse-gateway,devuse-relay-client,devuse-island,devuse-quick-chat,devuse-modal,devuse-chrome,devuse-settings,devuse-security,config}.ts` | `POST /api/devuse/brain` (`plan`, `describe`, `locate`, `recover`, `next_step`), `POST /api/devuse/relay/desktop` (`poll`, `event`) |
| **Shared Engine (`@devuse/engine`)** | `packages/devuse-engine/src/*` (materialized into `desktop/node_modules/@devuse/engine` by `desktop/scripts/sync-engine.mjs`) | Spawns persistent hidden `powershell.exe` (`psWorker.ts`), `@computer-use/nut-js`, `emulator.exe`/`adb.exe`, `chrome.exe`/`explorer.exe` |
| **Server API Routes** | `app/api/devuse/brain/route.ts`, `app/api/devuse/relay/{command,desktop,status}/route.ts`, `app/api/devuse/voice/route.ts`, `lib/server/{devuse-brain,devuse-relay,devuse-voice,rate-limit}.ts` | Clerk `auth()`, OpenRouter (`https://openrouter.ai/api/v1/chat/completions`) or OpenAI, Gemini Voice (`generativelanguage.googleapis.com`) |

### 1.3 Architecture Diagram

```mermaid
flowchart TD
  subgraph Clients
    DUI["Desktop UI (DevuseWorkspace)"]
    QChat["Floating Quick Chat (Ctrl+Shift+U)"]
    MUI["Mobile / Web Browser"]
  end

  subgraph NextServer["Next.js Server (agintication.com)"]
    RelayCmd["POST /api/devuse/relay/command"]
    RelayDesk["POST /api/devuse/relay/desktop"]
    RelayStat["GET /api/devuse/relay/status"]
    BrainAPI["POST /api/devuse/brain (plan/describe/locate/recover/next_step)"]
    VoiceAPI["POST /api/devuse/voice"]
    RelayRAM[("In-Memory Relay Buckets (per userId)")]
  end

  subgraph ExternalAPIs
    OR["OpenRouter / OpenAI LLM & Vision"]
    Gem["Google Gemini Voice API"]
  end

  subgraph ElectronMain["Agentication Desktop (Electron Main)"]
    Preload["preload.ts (devuse:* IPC)"]
    Host["DevuseHostService"]
    RelayCli["DevuseRelayClient (2.5s poll)"]
    Gateway["GatewayBrainAdapter"]
    Island["DevuseIsland + WaterFlow Overlay"]
    Engine["@devuse/engine (engine.ts)"]
    LocalPipe["commandPipeline.ts (pure open/focus/url)"]
    Tools["TaskExecutor + psWorker + UIA + nut-js"]
    Store[("AppData/Roaming/Agentication/devuse/*.json")]
  end

  DUI -- "IPC devuse:submit" --> Preload --> Host
  QChat -- "IPC quick-chat:submit" --> Host
  MUI -- "HTTP" --> RelayCmd --> RelayRAM
  MUI -- "2s poll" --> RelayStat --> RelayRAM
  RelayCli -- "2.5s poll / event" --> RelayDesk --> RelayRAM
  RelayCli --> Host
  DUI & MUI -- "Audio base64" --> VoiceAPI --> Gem

  Host --> Engine
  Host --> Island
  Engine --> LocalPipe
  Engine --> Gateway -- "HTTPS + Clerk cookie (+ base64 screenshots!)" --> BrainAPI --> OR
  Engine --> Tools
  Engine --> Store
```

### 1.4 Engine Merge Status, Duplicated, Dead, and Leftover UI-TARS Code

**Is the engine fully merged?** **PARTIAL.** Core runtime logic lives in `packages/devuse-engine`, but `desktop/scripts/sync-engine.mjs:15-25` copies the compiled `dist/` into `desktop/node_modules/@devuse/engine` on `build:ts` instead of using a live workspace link, creating drift risk if `sync:engine` is not run.

**Dead, duplicated, and UI-TARS leftover code found:**
1. **`packages/devuse-engine/src/actionMemory.ts` (680 lines) — DEAD / UI-TARS LEFTOVER:** Bears header `Copyright (c) 2025 Bytedance, Inc. and its affiliates.` (`actionMemory.ts:1-4`) and references UI-TARS `start_box` / `start_coords` (`actionMemory.ts:265, 615, 662`). Re-exported in `index.ts:2` but **never imported** by `engine.ts`, `commandPipeline.ts`, or `desktop/src/`.
2. **`packages/devuse-engine/src/brainService.ts` (437 lines) — DEAD / DUPLICATED:** Legacy direct-provider Brain planner (`runDevuseBrain`, `callBrainLlm` with hardcoded `openai/gpt-4o-mini` fallback at `brainService.ts:289`). Re-exported in `index.ts:10` but **never imported** anywhere in runtime.
3. **`packages/devuse-engine/src/shortcutDataset.ts` + `shortcuts.dataset.json` — DEAD IN RUNTIME:** Only exercised in unit tests (`desktop/src/devuse-v03-reliability.test.ts`); never imported by `engine.ts`, `typingTools.ts`, or `commandPipeline.ts`.
4. **`packages/devuse-engine/src/describeScreen.ts:78-83` — LEGACY DIRECT-VLM PATH + UI-TARS COMMENT:** Contains comment `Ensure describe_screen never uses a UI-TARS control model` and regex `/ui-?tars/i`, plus direct `fetch(.../chat/completions)` using `vlmBaseUrl`/`vlmApiKey` which are explicitly disabled in desktop (`disableDirectProvider: true` at `desktop/src/devuse-service.ts:106`).
5. **`desktop/src/devuse-service.ts:66-69` — UI-TARS MIGRATION LEFTOVER:** Copies `app-index.json`, `app-locations.json`, and `action-memory.json` from `%APPDATA%\UI-TARS` and `~/.devuse` on every startup (`devuse-settings.ts:12-35`).
6. **Duplicated arming countdown:** `engine.ts:656-685` AND `visibilityGate.ts:199-231` both implement independent 3-second countdown loops (causing a confirmed 6-second double delay; see Section 5).
7. **Duplicated tool allowlist & schemas:** `DEVUSE_ALLOWED_TOOLS` (`lib/server/devuse-brain.ts:4-29`) and `CLIENT_ALLOWED_TOOLS` (`packages/devuse-engine/src/planValidator.ts:4-29`) are manually mirrored; `taskExecutor` / `commandPipeline` also retain old direct `ask_in_app` / `describe_screen` handlers (`commandPipeline.ts:772-795`) that are largely bypassed by `canLocalPipelineClaim` (`engine.ts:116-130`).

---

## 2. Brain and Data

### 2.1 Models, Call Sites, and Configuration

All Brain/Vision calls originate from the desktop `GatewayBrainAdapter` (`desktop/src/devuse-gateway.ts`) -> `POST /api/devuse/brain` (`app/api/devuse/brain/route.ts`) -> `handleBrainPlan` (`lib/server/devuse-brain.ts`).

- **Provider:** `DEVUSE_BRAIN_PROVIDER` (default `'openrouter'`, calls `https://openrouter.ai/api/v1/chat/completions`; any other value calls `https://api.openai.com/v1/chat/completions`, `devuse-brain.ts:500-504`).
- **API Key:** `DEVUSE_BRAIN_API_KEY || OPENROUTER_API_KEY` (`devuse-brain.ts:848`). On OpenRouter, sends `provider: { data_collection: 'deny' }` (`devuse-brain.ts:523-525`).
- **Tiered model routing (`selectBrainModels`, `devuse-brain.ts:721-769`):**
  - `fast` (short text `plan`, <6 words, no chain/workflow markers): `DEVUSE_BRAIN_FAST_MODEL || DEVUSE_BRAIN_MODEL || 'google/gemini-2.5-flash-lite'`, fallback to `standard` then `smart`.
  - `standard` (medium text `plan` 6–13 words or 1 chain marker): `DEVUSE_BRAIN_MODEL || OPENROUTER_MODEL || 'google/gemini-2.5-flash'`, fallback to `smart`.
  - `vision` (`describe`, `locate`): `DEVUSE_VISION_MODEL || 'google/gemini-2.5-flash'`, fallback to `smart`.
  - `smart` (complex text `plan` >=14 words or >=2 chain markers, plus `recover` and `next_step`): `DEVUSE_BRAIN_SMART_MODEL || DEVUSE_BRAIN_FALLBACK_MODEL || 'openai/gpt-4.1-mini'`, fallback to `standard`/`vision`.
- **Voice transcription (`POST /api/devuse/voice`, `lib/server/devuse-voice.ts:103-141`):** Calls Google Gemini directly (`DEVUSE_VOICE_MODEL || 'gemini-2.5-flash'`) using `GEMINI_API_KEY || GOOGLE_AI_STUDIO_API_KEY`.
- **Local `.env.local` audit:** Contains Clerk, Meta, Railway, GitHub, and Dave keys, but **neither `DEVUSE_BRAIN_API_KEY` nor `OPENROUTER_API_KEY` nor `GEMINI_API_KEY`**. Process env has `OPENROUTER_API_KEY` set, which returned `HTTP 401 {"error":{"message":"User not found.","code":401}}` when probed.

### 2.2 Do Screenshots Pass Through Our Server?

**YES — REQUIREMENT VIOLATED (`BROKEN` against privacy requirement).**

1. **Brain Gateway (`POST /api/devuse/brain`):** `GatewayBrainAdapter` (`desktop/src/devuse-gateway.ts:173-318`) sends full base64 JPEG screenshots (`imageDataUrl`, up to 2,500,000 chars) to our Next.js server for **four** task types:
   - `describe` (`devuse-gateway.ts:176`, `devuse-brain.ts:55-66`)
   - `locate` (`devuse-gateway.ts:207`, `devuse-brain.ts:68-79`)
   - `recover` (`devuse-gateway.ts:238`, `devuse-brain.ts:98-112`)
   - `next_step` (`devuse-gateway.ts:278`, `devuse-brain.ts:114-126`)
   Only `taskType: 'plan'` rejects `data:image/` (`devuse-brain.ts:43-50`).
2. **Mobile Relay (`POST /api/devuse/relay/desktop`):** When `engine.ts` emits `describe_result` (including the automatic post-task screenshot at `engine.ts:2678-2694` and failure diagnosis screenshots at `engine.ts:2335, 2515`), `devuse-service.ts:424-429` forwards the entire event — including `thumbnailDataUrl` (full JPEG screenshot) — through `POST /api/devuse/relay/desktop` into server RAM (`lib/server/devuse-relay.ts:132-163`), where `GET /api/devuse/relay/status` serves it to mobile.

### 2.3 Storage Locations & User Isolation

| Data | Location | Encrypted? | User-Isolated? |
|---|---|---|---|
| Server API keys | Server env (`DEVUSE_BRAIN_API_KEY`, `OPENROUTER_API_KEY`, `GEMINI_API_KEY`) | Host env | Shared across all users |
| Desktop secrets | `%APPDATA%\Agentication\devuse\secrets.json` (`devuse-settings.ts:103-146`) | Yes (Electron `safeStorage` DPAPI) | **NO** — shared per Windows OS user, not Clerk `userId` |
| Desktop settings | `%APPDATA%\Agentication\devuse\settings.json` (`devuse-settings.ts:39-99`) | Plaintext JSON | **NO** — shared per Windows OS user |
| Learned data & indexes | `%APPDATA%\Agentication\devuse\{app-index,app-locations,learned-guides,procedural-recipes}.json` (`engine.ts:696-708`) | Plaintext JSON | **NO** — switching Clerk accounts on the same PC leaks learned guides, recipes, locations, and Chrome profile |
| Mobile relay queue & events | Server process RAM (`buckets = new Map<string, UserRelayBucket>()`, `lib/server/devuse-relay.ts:74`) | In-memory | **YES** (keyed by Clerk `userId`), but lost on restart and broken across multi-replica deployments |
| Auth session | Electron `session.defaultSession` cookies (`%APPDATA%\Agentication\Network\Cookies`) | OS cookie store | Single active Clerk session |

### 2.4 Usage Quota Enforcement

**PARTIAL / WEAK:**
- **Rate limits (per-user, in-memory only):**
  - Brain: `SlidingWindowLimiter(20, 60_000)` keyed by `devuse:${userId}` (`lib/server/devuse-brain.ts:436, 806`).
  - Voice: `SlidingWindowLimiter(20, 60_000)` keyed by `userId` (`lib/server/devuse-voice.ts:18, 72`).
  - Relay mobile commands: `SlidingWindowLimiter(25, 60_000)` keyed by `relay:${userId}` (`lib/server/devuse-relay.ts:75, 171`).
  - Desktop local submit: `DevuseRateLimiter(12, 60_000)` (`desktop/src/devuse-service.ts:55`).
- **Spend cap (global, in-memory only, NOT per-user):**
  - `dailySpendUsd` in `lib/server/devuse-brain.ts:438-448, 825-840` compares against `DEVUSE_DAILY_SPEND_CAP` (default `$5`/UTC day) using hardcoded token estimates (`$1/1M` prompt, `$3/1M` completion).
  - **Gaps:** No database/Redis persistence (resets on server restart/redeploy), no multi-instance synchronization, no per-user quota/tier billing enforcement (one heavy user can exhaust the global `$5` cap and DoS all other users with HTTP 429 `spend_cap_reached`).

---

## 3. Capabilities Audit

| # | Capability | Status | Evidence |
|---|---|---|---|
| 1 | **Open app/site by name** | **PARTIAL** | Local `commandPipeline.ts` + `appLauncher.ts` + `appIndex.ts` (204 entries loaded in `main.log` `2026-12-28 01:38:34`). Unit tests pass (`devuse-single-route.test.js`, `devuse-gateway.test.js`). However, `main.log` shows `psWorker` `$p` type-constraint crashes on UWP/ChatGPT Classic (`2026-12-26 15:30:30`), and Arabic queries with extra phrasing fail index resolution (`2026-12-28 01:42:06`, `01:42:24`). |
| 2 | **Search if not found** | **PARTIAL** | `searchCascade.ts` implements Level 4 PowerShell (`Get-StartApps` + `.lnk`) and Level 5 bounded file search (depth <=3, 4s timeout), plus Level 6 Store offer. However, `queryWindowsAppsPowerShell` (`searchCascade.ts:24`) strips all non-ASCII characters (`replace(/[^a-z0-9\s]/gi, '')`), so Arabic-only queries return `null` immediately. Not verified live. |
| 3 | **Remember locations** | **PARTIAL** | `LocationMemoryService` (`locationMemory.ts`) persists `app-locations.json` (10.4 KB observed on disk at `AppData\Roaming\Agentication\devuse\app-locations.json`), plus `ProceduralMemoryService` (`procedural-recipes.json`, 17.5 KB on disk) and `LearnedGuidesService` (`learned-guides.json`, 1.5 KB). However, `procedural-recipes.json` contains broken/unverified entries from earlier versions (`src=`) and is not user-isolated. |
| 4 | **Split compound commands** | **PARTIAL** | `commandParser.ts:95-96` splits Arabic/English clauses, and `lib/server/devuse-brain.ts` decomposes multi-step plans (up to 8 tasks). `engine.ts:963-978` chains tasks sequentially via `dependsOn`. Unit tests pass (`devuse-gateway.test.js`), and `procedural-recipes.json` shows multi-step recipes, but live compound runs failed locally due to invalid OpenRouter key (`0/5`). |
| 5 | **Retry differently** | **PARTIAL** | `taskExecutor.ts:103-313` passes `excludeStrategies` on retry for idempotent tools (`executionTruth.ts:75-128`) and blocks blind retries for non-idempotent tools. `engine.ts:2235-2481` adds 1-pass Vision `recover` + 4-turn ReAct `next_step` with duplicate-signature guard (`engine.ts:2434-2439`). Verified in mocked unit tests (`devuse-v03-reliability.test.js`), not live. |
| 6 | **Verify each step** | **BROKEN** | `stepVerifier.ts` + `executionTruth.ts` exist, but live production logs (`main.log` `2026-12-28 01:38:47`–`01:39:15`) prove **false-positive `VERIFIED`** on `ask_in_app`: UIA readback crashed on every call (`inputFieldEngine.ts:102, 154`), yet `hasVisualScreenDiff` (`stepVerifier.ts:62-75`) promoted the step to `VERIFIED` based on >1000-byte JPEG size fluctuation. |
| 7 | **Focus a running window** | **PARTIAL** | `winInput.ts:55-97` (`ensureForeground` using `ShowWindow` + `AttachThreadInput` + `SetForegroundWindow` + Alt key + `SwitchToThisWindow`) and `focusWindowByTitleRegex` (`winInput.ts:144-199`). Fails on `ChatGPT Classic` / UWP when `psWorker` `$p` variable collides with `[uint32]` (`main.log` `2026-12-26 15:30:30`). |
| 8 | **Arrange windows** | **UNTESTED** | `winInput.ts:310-416` (`arrangeWindowsSideBySide` supporting 2–4 windows and explicit `left/right/top/bottom` placements) is wired in `engine.ts:1836-1865` and validated by `devuse-brain.test.ts` + `planValidator.ts`. Never verified live in this audit; `learned-guides.json` shows past user failure arranging VS Code + Chrome (`2026-12-21`). |
| 9 | **Type Arabic and English** | **BROKEN** | `typingTools.ts:400-449` uses `nut-js` + `withEnglishKeyboard` for ASCII and clipboard+`Ctrl+V` for Arabic/Unicode. However, `typeIntoFieldVerified` (`inputFieldEngine.ts:102-104, 154-156`) has a syntax error (missing `;` after `Add-Type ... -ErrorAction SilentlyContinue`) that crashes UIA focus inspection and UIA field search on **every** call (confirmed in `main.log` `2026-12-25` through `2026-12-28`). |
| 10 | **Describe screen** | **PARTIAL** | `engine.ts:485-580` captures primary screen JPEG and calls `POST /api/devuse/brain` (`taskType: 'describe'`). Unit tests pass (`devuse-brain.test.ts`), but: (a) violates the "no screenshots through our server" requirement, (b) bypasses `beginUserSession` / 3s countdown / `VisibilityGate` (`engine.ts:485` runs before line `651`), and (c) `isPrivacyDenied` (`describeScreen.ts:86-95`) is NOT called on the Gateway path! |
| 11 | **Follow-up commands** | **PARTIAL** | `engine.ts:224-230` keeps last 4 commands per `sessionId` in RAM and forwards `recentCommands` + `activeWindowTitle` to Brain (`engine.ts:861-870`). `commandPipeline.ts:402-540` handles local follow-ups (`دور عليه`, `جرب تاني`, `الأول`), but `canLocalPipelineClaim` (`engine.ts:116-130`) sends most follow-ups to Brain instead, leaving `conversationContext.ts` largely unused for Brain-routed tasks. |
| 12 | **IDE terminal** | **PARTIAL** | `ideTerminal.ts:285-380` (`openIdeTerminal`) focuses VS Code/Cursor/Antigravity/VS/Android Studio, sends `Ctrl+Shift+\`` (or `Alt+F12`), and verifies `shellsAfter > shellsBefore`. `runInIdeTerminal` (`ideTerminal.ts:624-784`) verifies foreground PID via `getProcessNameByPidDefault` (`ideTerminal.ts:266`), which uses `$p=Get-Process` and **crashes** if `winInput.ts:35` already typed `$p` as `[uint32]` in `psWorker`. Live test blocked by Brain 401 (`0/5`). |
| 13 | **Android emulator start/restart** | **PARTIAL** | `emulatorTools.ts` (`startAndroidEmulatorVerified`, `restartAndroidEmulator`) resolves SDK, fuzzy-matches Arabic/English AVDs, prevents duplicates, and polls `adb` `sys.boot_completed`. `main.log` (`2026-12-28 01:42:24`–`01:43:17`) confirms `launch_emulator` succeeded via cached recipe (`VERIFIED`, 53s), while `restart_emulator` is **UNTESTED** live. |
| 14 | **Start menu search** | **UNTESTED** | `startMenuSearch.ts` implements `Win` key -> verify `SearchHost`/`StartMenuExperienceHost` -> `typeText` -> UIA highlight check -> `Enter` -> foreground diff. Wired in `engine.ts:1750-1768`, never verified live. |
| 15 | **3s countdown** | **BROKEN** | Enforced in `devuse-security.ts:6, 84-87` (`DEVUSE_MIN_ARMING_MS = 3000`), **but fires TWICE (6s total)** on Brain/local commands: once in `engine.ts:656-685` and a second time in `visibilityGate.ts:199-231` when the first tool calls `assertVisibleAndActive()` (proven in `main.log` `2026-12-28 01:38:31` -> `01:38:34` -> `01:38:44` -> `01:38:47`). Meanwhile, direct visual click, `describe_screen`, and direct Chrome open (`engine.ts:335-624`) skip the countdown completely. |
| 16 | **Nothing runs unless widget is visible** | **BROKEN** | `visibilityGate.ts` enforces `assertVisibleAndActive()`, **but is bypassed** in `engine.ts:335-624` (direct visual click via `clickAt`, `describe_screen`, and `openChrome` all execute BEFORE `beginUserSession()` and never call `assertVisibleAndActive()`). Additionally, `maximize_window`, `click_on_screen`, `scroll`, `wait_for_window`, `arrange_windows`, `drag_on_screen`, and `open_project` do not call `assertVisibleAndActive()` themselves (relying only on `executeTaskWithRetry` line `112`). |
| 17 | **Skills** | **MISSING** | Zero skill schema, registry, loader, or UI exists in `packages/devuse-engine`, `desktop/src`, `components/devuse`, or `app/api/devuse`. Only flat `procedural-recipes.json` and `learned-guides.json` exist. |
| 18 | **Workspaces** | **MISSING** | Zero Devuse workspace abstraction (named multi-app/project/layout profiles or per-workspace context/isolation). `DevuseWorkspace` (`components/devuse/devuse-workspace.tsx`) is only the chat React component name; `projectIndex.ts` only fuzzy-opens a single project folder. |

---

## 4. Live Tests (5 Runs Each)

### 4.1 Live Harness Execution Results

Executed a read-only Node.js audit harness (`live-audit.mjs` in scratch) against the compiled production engine (`desktop/node_modules/@devuse/engine/dist/index.js`) and real `handleBrainPlan` (`lib/server/devuse-brain.ts`), with real `@computer-use/nut-js`, real `psWorker`, real `1920x1080` screen capture, and a safety guard preventing any `ask_in_app` / `submit: true` send on tests (a) and (b).

| Scenario | Prompt | Success Rate | Time (min–max / avg) | Model Calls / Run | Tokens / Run | Exact Failing Step |
|---|---|---:|---|---:|---:|---|
| **a)** ChatGPT type (no Enter) | `"Open ChatGPT and type what is 2+2 without pressing Enter"` | **0/5 (0%)** | 4.05s–7.56s (5.75s) | 1 (`plan:openai/gpt-4.1-mini`) | 0 | Brain `plan` -> OpenRouter HTTP `401 User not found` (`provider_error`) |
| **b)** Gemini type (no Enter) | `"Open Gemini and type what is 2+2 without pressing Enter"` | **0/5 (0%)** | 8.55s–11.85s (9.83s) | 1 (`plan:openai/gpt-4.1-mini`) | 0 | Brain `plan` -> OpenRouter HTTP `401 User not found` (`provider_error`) |
| **c)** YouTube search | `"Search YouTube for lofi coding music"` | **0/5 (0%)** | 4.23s–12.47s (7.92s) | 1 (`plan:google/gemini-2.5-flash`) | 0 | Brain `plan` -> OpenRouter HTTP `401 User not found` (`provider_error`) |
| **d)** VS Code + terminal | `"Open VS Code, then open its integrated terminal"` | **0/5 (0%)** | 3.95s–5.63s (4.67s) | 1 (`plan:openai/gpt-4.1-mini`) | 0 | Brain `plan` -> OpenRouter HTTP `401 User not found` (`provider_error`) |
| **e)** 3-step compound | `"Open Notepad, wait 2 seconds, and type hello from devuse"` | **0/5 (0%)** | 4.03s–4.87s (4.30s) | 1 (`plan:openai/gpt-4.1-mini`) | 0 | Brain `plan` -> OpenRouter HTTP `401 User not found` (`provider_error`) |

**Why live end-to-end Brain execution could not pass locally:**
1. All 5 scenarios are routed to Brain by `canLocalPipelineClaim` (`engine.ts:116-130`) because they contain non-local signals (`type`, `search`, `terminal`, compound steps).
2. Local `.env.local` does not define `DEVUSE_BRAIN_API_KEY` or `OPENROUTER_API_KEY`, and the host environment's `OPENROUTER_API_KEY` is invalid/revoked (`OR_STATUS: 401 {"error":{"message":"User not found.","code":401}}`).
3. Production `https://agintication.com/api/devuse/brain` requires a live Clerk session cookie, which cannot be accessed from a headless audit script.

### 4.2 Automated Unit Tests & Production Log Evidence

- **Root Next.js unit tests (`npm test`):** **37/37 PASS** (917ms) — covers `devuse-brain.test.ts` (15), `devuse-relay.test.ts` (3), `devuse-voice.test.ts` (5), plus other server tests. All provider calls are mocked.
- **Desktop compiled tests (`node --test desktop/dist/*.test.js`):** **67/67 PASS** (16.8s) — **note:** even during passing unit tests, `psWorker` emitted real runtime errors: `[psWorker] stderr (job #6/#7/#8): Exception calling "FromHandle" with "1" argument(s): "Unrecognized error."`.
- **Production desktop logs (`%APPDATA%\Agentication\logs\main.log`, 1477 lines, v0.3.2 against `https://agintication.com`):** Provided direct runtime proof of the `ask_in_app` / `type_text` / `psWorker` / double-countdown failures detailed in Section 5.

---

## 5. Root Causes

### 5.1 Confirmed Causes (Backed by Code + Runtime Logs)

#### Why text is NOT typed in ChatGPT / Gemini:

1. **Syntax error breaks ALL UIA input detection & readback (`inputFieldEngine.ts:102-104, 154-156`) — CONFIRMED:**
   - Both `inspectFocusedInputViaUia()` (`inputFieldEngine.ts:102-104`) and `findInputFieldViaUia()` (`inputFieldEngine.ts:154-156`) join PowerShell lines with `.join(' ')` **without a semicolon** after `Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes,System.Windows.Forms -ErrorAction SilentlyContinue`.
   - PowerShell parses `$el=[System.Windows.Automation.AutomationElement]::FocusedElement` and `$fg=[DevuseWin.Native]::GetForegroundWindow()` as positional arguments to `Add-Type` and throws on every single invocation.
   - **Log proof (`main.log`):**
     - `2026-12-28 01:38:49.448 [psWorker] stderr (job #50): At line:1 char:162`
     - `2026-12-28 01:38:57.363 [psWorker] stderr (job #51): A positional parameter cannot be found that accepts argument '=[System.Windows.Automation.AutomationElement]::FocusedElement'.`
     - Repeated on `job #56`, `job #81`, and earlier on `2026-12-25` and `2026-12-26`.
   - **Impact:** Devuse can never detect whether an input box is focused, can never find an input field via UIA, and can never verify typed text via UIA readback.

2. **Persistent `psWorker` variable type collision (`[uint32]$p`) crashes ChatGPT Classic & IDE terminal checks — CONFIRMED:**
   - `winInput.ts:35` (`getForegroundWindowInfo`), `winInput.ts:287`, and `startMenuSearch.ts:32` declare `[uint32]$p=0` in the **global scope** of the persistent `powershell.exe` worker (`psWorker.ts`). In PowerShell, `[uint32]$p` permanently constrains `$p` to `System.UInt32` for the worker's lifetime.
   - Later scripts in the same worker (`appLauncher.ts:382`, `ideTerminal.ts:266`) assign `$p = Get-Process ...` (a `System.Diagnostics.Process` object).
   - **Log proof (`main.log` `2026-12-26 15:30:30.924`–`15:30:32.099`, repeated 15+ times):**
     `[psWorker] stderr (job #7): Cannot convert the "System.Diagnostics.Process (ChatGPT Classic)" value of type "System.Diagnostics.Process" to type "System.UInt32".`
   - **Impact:** Breaks window/process matching for ChatGPT desktop app and breaks `runInIdeTerminal` foreground process verification (`ideTerminal.ts:266`).

3. **False-positive `VERIFIED` masks failed typing (`inputFieldEngine.ts:387-397`, `stepVerifier.ts:62-75`) — CONFIRMED:**
   - Because UIA crashes (Cause #1), `afterVal` is `null`. `readFocusedInputViaSelectCopy()` (`inputFieldEngine.ts:206-247`) runs `Ctrl+A` -> `Ctrl+C`; if focus isn't in an input box, clipboard still equals the sentinel -> returns `null` (`clipboardMismatch = false`).
   - Execution falls back to `hasVisualScreenDiff(beforeImg, afterImg)` (`inputFieldEngine.ts:391`), which returns `true` whenever two 1600×900 JPEG base64 strings differ by >1000 bytes (`stepVerifier.ts:65`) — triggered by any animation, cursor blink, or page render.
   - **Log proof (`main.log` `2026-12-28 01:38:47`–`01:39:15`):** All 4 UIA jobs crashed, yet `ask_in_app` logged `TOOL_COMPLETED status="VERIFIED" duration=27935`.

4. **`ask_in_app` cannot type without pressing Enter (`askInApp.ts:284-286`, `devuse-brain.ts:365`) — CONFIRMED:**
   - `ask_in_app` has no `submit?: boolean` argument and unconditionally calls `pressKeys('Enter')` (`askInApp.ts:284-286`). Any prompt routed to `ask_in_app` will send the message even if the user requested not to press Enter.

5. **`type_text` silently disables Vision if consent is unset, and `open_url` wait is too short (`engine.ts:1882, 1901`) — CONFIRMED:**
   - Unlike `ask_in_app` (`engine.ts:1570`), `type_text` (`engine.ts:1901`) never calls `requestVisionConsent()`. If `visionConsentGranted` is `false`, Vision locate is silently stripped (`model: undefined, capture: undefined`), leaving only broken UIA (Cause #1) and blind typing.
   - When `open_url` precedes `type_text`, `engine.ts:1882` only waits 3200ms — often insufficient for ChatGPT/Gemini SPA hydration.

6. **Other confirmed non-typing bugs:**
   - **Double 3s arming countdown (`engine.ts:656-685` + `visibilityGate.ts:199-231`):** Proven in `main.log` (`01:38:31.124` -> `01:38:34.183` = 3.06s, then `01:38:44.621` -> `01:38:47.643` = 3.02s).
   - **Visibility gate bypass (`engine.ts:335-624`):** Direct visual click, `describe_screen`, and direct Chrome open execute before `beginUserSession()` and never call `assertVisibleAndActive()`.
   - **Revoked local OpenRouter key:** Local environment `OPENROUTER_API_KEY` returns HTTP 401 (`User not found`), blocking all 25 local live runs.

### 5.2 Hypotheses (Plausible, Not Yet Runtime-Confirmed)

1. **High-DPI coordinate double-scaling in `clickAt` (`desktop/src/devuse-service.ts:134-138`):** `clickAt` multiplies normalized coordinates by `display.bounds.width * display.scaleFactor`. On displays with `scaleFactor > 1` (e.g., 125% or 150% Windows scaling), if `@computer-use/nut-js` uses logical coordinates or if `System.Windows.Forms.Screen.PrimaryScreen.Bounds` vs `AutomationElement.BoundingRectangle` disagree on DPI awareness, clicks can miss the ChatGPT/Gemini prompt box. (Current audit machine is `1920x1080`, so high-DPI mismatch was not directly observed here.)
2. **`readFocusedInputViaSelectCopy` (`Ctrl+A` / `Ctrl+C` / `Right`) side effects on web `contenteditable` editors (`inputFieldEngine.ts:226-231`):** In Chrome's ChatGPT/Gemini rich-text boxes, sending `Ctrl+A` + `Ctrl+C` immediately after typing when focus was lost selects the entire webpage DOM, potentially causing clipboard readback noise or accidental `Ctrl+A` + `Backspace` erasure (`inputFieldEngine.ts:404`).

---

## 6. Verdict

### 6.1 Capability Summary Table

| Capability | Status | Evidence |
|---|---|---|
| Open app/site by name | **PARTIAL** | `appLauncher.ts`, `commandPipeline.ts`; `main.log` shows 204 indexed apps, but `psWorker` `$p` crash on ChatGPT Classic (`2026-12-26 15:30:30`). |
| Search if not found | **PARTIAL** | `searchCascade.ts:24` strips Arabic chars; Level 4/5 unverified live. |
| Remember locations | **PARTIAL** | `locationMemory.ts`, `proceduralMemory.ts`, `learnedGuides.json` populated on disk, but not user-isolated. |
| Split compound commands | **PARTIAL** | `commandParser.ts:95`, `engine.ts:963`; unit tests pass, live runs blocked by 401 key. |
| Retry differently | **PARTIAL** | `taskExecutor.ts:103-313`, `engine.ts:2235-2481`; mocked tests pass (`devuse-v03-reliability.test.js`), unverified live. |
| Verify each step | **BROKEN** | `inputFieldEngine.ts:391` + `stepVerifier.ts:65` promote failed typing to `VERIFIED` (`main.log` `2026-12-28 01:39:15`). |
| Focus a running window | **PARTIAL** | `winInput.ts:55-97`; impacted by `psWorker` `$p` collision on UWP/ChatGPT Classic. |
| Arrange windows | **UNTESTED** | `winInput.ts:310-416`, `engine.ts:1836-1865`; not run live. |
| Type Arabic and English | **BROKEN** | Missing `;` in `inputFieldEngine.ts:102, 154` crashes UIA on every call (`main.log` `2026-12-25`–`12-28`). |
| Describe screen | **PARTIAL** | `engine.ts:485-580`; sends screenshots through server, skips `VisibilityGate` & `isPrivacyDenied`. |
| Follow-up commands | **PARTIAL** | `engine.ts:224-230` sends 4 recent commands to Brain; `conversationContext.ts` bypassed on Brain path. |
| IDE terminal | **PARTIAL** | `ideTerminal.ts:285-380`; `getProcessNameByPidDefault` (`ideTerminal.ts:266`) vulnerable to `psWorker` `$p` crash; live blocked by 401. |
| Android emulator start/restart | **PARTIAL** | `emulatorTools.ts`; `launch_emulator` verified in `main.log` (`2026-12-28 01:43:17`, 53s), `restart_emulator` UNTESTED. |
| Start menu search | **UNTESTED** | `startMenuSearch.ts`, `engine.ts:1750`; not run live. |
| 3s countdown | **BROKEN** | Runs twice (6s total) on normal tasks (`main.log` `01:38:31` & `01:38:44`); skipped on direct click/describe/chrome (`engine.ts:335-624`). |
| Nothing runs unless widget visible | **BROKEN** | `engine.ts:335-624` executes `clickAt`, `describe`, and `openChrome` before `beginUserSession()` / `VisibilityGate`. |
| Skills | **MISSING** | No skill format, registry, runner, or UI exists. |
| Workspaces | **MISSING** | No workspace profile/layout/isolation system exists. |

### 6.2 Top 5 Blockers (Ordered by Impact)

1. **Screenshots pass through our server (Privacy/Requirement Violation):** `GatewayBrainAdapter` (`devuse-gateway.ts:173-318`) sends base64 screenshots to `/api/devuse/brain`, and `DevuseRelayClient` (`devuse-service.ts:424-429`) sends `describe_result` screenshots through `/api/devuse/relay/desktop`.
2. **Broken UIA PowerShell scripts + false-positive `VERIFIED` typing (`inputFieldEngine.ts:102, 154, 391`):** Missing semicolons crash UIA input detection/readback on every single call, while `hasVisualScreenDiff` falsely reports `VERIFIED` when nothing was typed.
3. **Persistent `psWorker` global variable `[uint32]$p` collision (`winInput.ts:35` vs `appLauncher.ts:382`, `ideTerminal.ts:266`):** Causes cascading PowerShell type-conversion crashes across app launching, window focusing (ChatGPT Classic), and IDE terminal verification.
4. **In-memory-only global quota & relay state (`devuse-brain.ts:438`, `devuse-relay.ts:74`):** No per-user spend cap (single user can exhaust global `$5`/day cap), resets on server restart, and breaks under horizontal scaling.
5. **VisibilityGate bypass & double 3s countdown (`engine.ts:335-624, 656-685` + `visibilityGate.ts:199-231`):** Visual clicks, screen capture, and Chrome launches execute without `VisibilityGate`, while normal commands suffer a 6-second double countdown.

### 6.3 Security Risks

1. **Server-side screenshot transit & relay buffering:** Full desktop screenshots (potentially containing passwords, tokens, banking, or private chats) transit `/api/devuse/brain` and `/api/devuse/relay/desktop`, and the Gateway `describe` path skips `isPrivacyDenied` (`describeScreen.ts:86-95`).
2. **No per-user desktop data isolation:** `%APPDATA%\Agentication\devuse\*` (learned guides, recipes, locations, settings, Chrome profile, secrets) is shared across all Clerk accounts used on the same Windows account.
3. **Global `$5` spend cap DoS:** One authenticated user can hit the shared `dailySpendUsd` limit (`devuse-brain.ts:830`), returning 429 `spend_cap_reached` to all other users.
4. **Unchecked IPC sender on `devuse-modal:pick-folder`:** `desktop/src/devuse-modal.ts:8-14` registers `ipcMain.handle('devuse-modal:pick-folder', ...)` without verifying `event.sender.id`.
5. **Prompt-to-action safety gaps:** `ask_in_app` unconditionally presses Enter (`askInApp.ts:284-286`), risking unintended message sends when the user asks only to draft/type.

### 6.4 Readiness for Skills & Workspaces

**Ready to build on:**
- **IPC & security boundary:** `preload.ts`, `devuse-security.ts` (Zod schemas, sender/origin checks, `apiVersion`), `DevuseIsland` overlay, and `DevuseQuickChat`.
- **Tool catalog & validation:** `planValidator.ts`, `executionTruth.ts` retry/idempotency policies, `projectIndex.ts` multi-ecosystem scanner, `emulatorTools.ts`, and `ideTerminal.ts` safety classifier (`classifyTerminalCommandSafety`).
- **Structured event stream:** `EngineEvent` union (`engine.ts:62-84`) and `structuredLogger.ts` with correlation IDs and secret redaction.

**Must be fixed or rebuilt before building Skills/Workspaces:**
- **Rebuild vision/screenshot architecture:** Stop routing screenshots through our server (or use client-direct zero-server-transit architecture if required) and enforce `isPrivacyDenied` before every capture.
- **Fix `psWorker` isolation & `inputFieldEngine` UIA scripts:** Scope PowerShell variables per job (`& { ... }` scriptblock), fix missing semicolons, and remove false-positive `hasVisualScreenDiff` verification for typing.
- **Scope local storage per Clerk `userId`:** Namespace `userData/devuse/<userId>/` for settings, learned guides, recipes, and future skills/workspaces.
- **Move quota & relay state out of process RAM:** Persist per-user quotas/rate limits and relay queues in Postgres/Redis.
- **Unify `VisibilityGate` + single 3s countdown:** Remove duplicate countdown in `engine.ts` and ensure zero actions bypass `VisibilityGate`.
- **Delete dead code:** Remove `actionMemory.ts`, `brainService.ts`, and unused `shortcutDataset.ts` / legacy `UI-TARS` migration.

### 6.5 Proposed Next Step (Not Started)

Run a focused **P0 Reliability & Privacy Fix Pass** before any new features:
1. Fix the two PowerShell root causes (`inputFieldEngine.ts` missing semicolons + `psWorker.ts` per-job `& { ... }` variable scoping) and tighten typing verification so `visual_screen_diff` can never mark failed typing `VERIFIED`.
2. Decide and implement the screenshot-privacy architecture (eliminate screenshot transit through `/api/devuse/brain` and `/api/devuse/relay/desktop`, and enforce `isPrivacyDenied`).
3. Fix the double 3s countdown and `VisibilityGate` bypasses in `engine.ts`, add `submit?: boolean` to `ask_in_app`, and re-run the 5×5 live test suite with a valid OpenRouter key to establish a real baseline.

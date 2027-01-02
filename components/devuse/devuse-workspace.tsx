'use client'

import { useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { ChevronDown, Menu, Monitor, RotateCcw, Settings, Sparkles, SquarePen } from 'lucide-react'
import type { Lang } from '@/lib/copy'
import {
  DEVUSE_SUPPORTED_API_VERSION,
  getDesktop,
  type DevuseDesktopBridge,
  type DevuseEngineEvent,
} from '@/lib/desktop-bridge'
import { cn } from '@/lib/utils'
import {
  DevuseLiveVoiceController,
  type LiveVoiceState,
} from '@/lib/devuse-live-voice'
import { DevuseComposer } from './devuse-composer'
import { DevuseLiveVoiceOverlay } from './devuse-live-voice-overlay'
import { DevuseMessageList } from './devuse-message-list'
import { DevuseSidebar } from './devuse-sidebar'
import {
  DEVUSE_MODES,
  devuseCopy,
  type DevuseModeId,
  type DevuseRunState,
  type DevuseThread,
  type DevuseVariant,
} from './types'

function formatTimeNow(): string {
  const now = new Date()
  return now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
}

function createThread(lang: Lang, index: number, mode: DevuseModeId = 'computer'): DevuseThread {
  const copy = devuseCopy(lang)
  return {
    id: `thread-${Date.now()}-${index}`,
    title: index === 1 ? copy.sampleThreadTitle : `${copy.newChat} ${index}`,
    mode,
    updatedAt: formatTimeNow(),
    messages: [],
  }
}

function applyEngineEvent(rs: DevuseRunState, ev: DevuseEngineEvent): DevuseRunState {
  switch (ev.type) {
    case 'arming':
      return { ...rs, armingRemainingMs: ev.remainingMs }
    case 'plan':
      return { ...rs, armingRemainingMs: 0, plan: ev.tasks }
    case 'step_started':
    case 'step_progress':
    case 'step_done':
    case 'step_failed': {
      const nextStatus =
        ev.type === 'step_done' ? 'done' : ev.type === 'step_failed' ? 'failed' : 'running'
      const existingIdx = rs.steps.findIndex(
        (s) => s.taskId === ev.taskId && s.stepIndex === ev.stepIndex,
      )
      const nextStep = {
        taskId: ev.taskId,
        label: ev.label,
        stepIndex: ev.stepIndex,
        totalSteps: ev.totalSteps,
        status: nextStatus as 'running' | 'done' | 'failed',
        elapsedMs: ev.elapsedMs,
        strategy: ev.strategy,
        outcome: ev.outcome,
      }
      const nextSteps = [...rs.steps]
      if (existingIdx >= 0) nextSteps[existingIdx] = nextStep
      else nextSteps.push(nextStep)
      return { ...rs, armingRemainingMs: 0, steps: nextSteps }
    }
    case 'question':
      return { ...rs, question: { text: ev.text, options: ev.options } }
    case 'needs_confirmation':
      return { ...rs, confirmation: { action: ev.action, risk: ev.risk } }
    case 'describe_result':
      return {
        ...rs,
        describeResult: { text: ev.text, thumbnailDataUrl: ev.thumbnailDataUrl },
      }
    case 'lifecycle':
      return rs
    case 'result':
      return {
        ...rs,
        armingRemainingMs: 0,
        result: { ok: ev.ok, summary: ev.summary },
      }
    default:
      return rs
  }
}

export function DevuseWorkspace({
  lang,
  variant,
}: {
  lang: Lang
  variant: DevuseVariant
}) {
  const copy = devuseCopy(lang)
  const isDave = variant === 'dave'

  const [threads, setThreads] = useState<DevuseThread[]>(() => [createThread(lang, 1)])
  const [activeThreadId, setActiveThreadId] = useState<string>(() => threads[0].id)
  const [draft, setDraft] = useState('')
  const [mobileThreadsOpen, setMobileThreadsOpen] = useState(false)
  const [modeMenuOpen, setModeMenuOpen] = useState(false)
  const [runningCommandId, setRunningCommandId] = useState<string | null>(null)
  const [desktopDevuse, setDesktopDevuse] = useState<DevuseDesktopBridge | undefined>(undefined)
  const [remoteDesktop, setRemoteDesktop] = useState<{ online: boolean; deviceName: string | null }>({
    online: false,
    deviceName: null,
  })
  const relaySeqRef = useRef<number>(0)
  const liveVoiceRef = useRef<DevuseLiveVoiceController | null>(null)
  const pendingVoiceCallRef = useRef<{ commandId: string; callId: string } | null>(null)
  const [liveVoiceState, setLiveVoiceState] = useState<LiveVoiceState>({
    phase: 'idle',
    muted: false,
    inputTranscript: '',
    outputTranscript: '',
    inputLevel: 0,
    outputLevel: 0,
    remainingSec: 900,
    silenceDurationMs: 1000,
    error: null,
    sessionId: null,
  })
  const [activeVoiceStepLabel, setActiveVoiceStepLabel] = useState<string | null>(null)

  function handleIncomingEvent(ev: DevuseEngineEvent) {
    setThreads((prev) =>
      prev.map((thread) => ({
        ...thread,
        messages: thread.messages.map((m) =>
          m.runState?.commandId === ev.id
            ? { ...m, runState: applyEngineEvent(m.runState, ev) }
            : m,
        ),
      })),
    )
    if (ev.type === 'step_started' || ev.type === 'step_progress') {
      setActiveVoiceStepLabel(ev.label)
    }
    if (ev.type === 'result') {
      setRunningCommandId((curr) => (curr === ev.id ? null : curr))
      setActiveVoiceStepLabel(null)
      if (pendingVoiceCallRef.current?.commandId === ev.id) {
        const callId = pendingVoiceCallRef.current.callId
        pendingVoiceCallRef.current = null
        liveVoiceRef.current?.sendTaskResult(callId, {
          ok: ev.ok,
          verdict: ev.ok ? 'VERIFIED' : 'FAILED',
          summary: ev.summary,
        })
      }
    }
  }

  useEffect(() => {
    return () => {
      void liveVoiceRef.current?.stop()
    }
  }, [])

  useEffect(() => {
    const devuse = getDesktop()?.devuse
    setDesktopDevuse(devuse)
    if (devuse?.isAvailable && devuse.apiVersion === DEVUSE_SUPPORTED_API_VERSION) {
      setThreads((prev) =>
        prev.length === 1 && prev[0]!.messages.length === 0 && prev[0]!.mode === 'assistant'
          ? [{ ...prev[0]!, mode: 'computer' }]
          : prev,
      )
      return devuse.onEvent(handleIncomingEvent)
    }

    // Mobile / Web browser: connect to the user's online Agentication Desktop via Relay
    let cancelled = false
    const poll = async () => {
      try {
        const res = await fetch(`/api/devuse/relay/status?since=${relaySeqRef.current}`, {
          cache: 'no-store',
        })
        if (!res.ok || cancelled) return
        const data = (await res.json()) as {
          ok?: boolean
          desktopOnline?: boolean
          deviceName?: string | null
          events?: Array<{ seq: number; event: DevuseEngineEvent }>
          nextSeq?: number
        }
        if (!data.ok || cancelled) return
        const online = Boolean(data.desktopOnline)
        setRemoteDesktop({ online, deviceName: data.deviceName ?? null })
        if (online) {
          setThreads((prev) =>
            prev.length === 1 && prev[0]!.messages.length === 0 && prev[0]!.mode === 'assistant'
              ? [{ ...prev[0]!, mode: 'computer' }]
              : prev,
          )
        }
        if (typeof data.nextSeq === 'number' && data.nextSeq > relaySeqRef.current) {
          relaySeqRef.current = data.nextSeq
        }
        if (Array.isArray(data.events)) {
          for (const item of data.events) {
            handleIncomingEvent(item.event)
          }
        }
      } catch {
        /* ignore transient poll error */
      }
    }

    void poll()
    const timer = window.setInterval(() => void poll(), 2000)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [])

  const isLocalDesktop = Boolean(
    desktopDevuse?.isAvailable && desktopDevuse.apiVersion === DEVUSE_SUPPORTED_API_VERSION,
  )
  const isRemoteOnline = !isLocalDesktop && remoteDesktop.online
  const isComputerAvailable = isLocalDesktop || isRemoteOnline
  const computerUnavailableReason = desktopDevuse?.isAvailable
    ? copy.unsupportedApiError
    : copy.desktopOnlyError

  async function sendRemoteAction(body: Record<string, unknown>) {
    const res = await fetch('/api/devuse/relay/command', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as { error?: string }
      throw new Error(data.error || `HTTP ${res.status}`)
    }
  }

  const activeThread = threads.find((t) => t.id === activeThreadId) ?? threads[0]
  const pendingQuestionMsg = [...activeThread.messages]
    .reverse()
    .find((m) => m.runState?.question && !m.runState.question.answered && !m.runState.result)
  const pendingQuestionCommandId = pendingQuestionMsg?.runState?.commandId ?? null

  function handleNewThread() {
    const next = createThread(lang, threads.length + 1, activeThread.mode)
    setThreads((prev) => [next, ...prev])
    setActiveThreadId(next.id)
    setMobileThreadsOpen(false)
  }

  function handleDeleteThread(id: string) {
    setThreads((prev) => {
      const remaining = prev.filter((t) => t.id !== id)
      if (remaining.length === 0) {
        const fresh = createThread(lang, 1)
        setActiveThreadId(fresh.id)
        return [fresh]
      }
      if (id === activeThreadId) {
        setActiveThreadId(remaining[0].id)
      }
      return remaining
    })
  }

  function handleClearActive() {
    setThreads((prev) =>
      prev.map((t) =>
        t.id === activeThread.id ? { ...t, messages: [], updatedAt: formatTimeNow() } : t,
      ),
    )
  }

  function handleModeChange(mode: DevuseModeId) {
    setThreads((prev) =>
      prev.map((t) => (t.id === activeThread.id ? { ...t, mode } : t)),
    )
    setModeMenuOpen(false)
  }

  function stopActiveCommand() {
    const id = runningCommandId ?? undefined
    if (isLocalDesktop && desktopDevuse) void desktopDevuse.stop(id)
    else void sendRemoteAction({ action: 'stop', id }).catch(() => undefined)
  }

  async function dispatchPcTask(
    instruction: string,
    opts: { voiceCallId?: string; alreadyAppendedUser?: boolean; displayText?: string } = {},
  ) {
    const trimmed = instruction.trim()
    if (!trimmed || !isComputerAvailable || runningCommandId) return
    const stamp = formatTimeNow()
    const commandId = `cmd-${Date.now()}`
    if (opts.voiceCallId) {
      pendingVoiceCallRef.current = { commandId, callId: opts.voiceCallId }
    }
    const userMsg = {
      id: `u-${Date.now()}`,
      role: 'user' as const,
      content: opts.displayText ?? trimmed,
      createdAt: stamp,
    }
    const assistantMsg = {
      id: `a-${Date.now() + 1}`,
      role: 'assistant' as const,
      content: '',
      createdAt: stamp,
      runState: {
        commandId,
        steps: [],
      },
    }
    setThreads((prev) =>
      prev.map((t) => {
        if (t.id !== activeThread.id) return t
        const nextTitle =
          t.messages.length === 0
            ? (opts.displayText ?? trimmed).length > 32
              ? `${(opts.displayText ?? trimmed).slice(0, 32)}…`
              : (opts.displayText ?? trimmed)
            : t.title
        return {
          ...t,
          title: nextTitle,
          updatedAt: stamp,
          messages: opts.alreadyAppendedUser
            ? [...t.messages, assistantMsg]
            : [...t.messages, userMsg, assistantMsg],
        }
      }),
    )
    setDraft('')
    setRunningCommandId(commandId)
    try {
      if (isLocalDesktop && desktopDevuse) {
        await desktopDevuse.submit({
          id: commandId,
          sessionId: activeThread.id,
          text: trimmed,
        })
      } else {
        await sendRemoteAction({
          action: 'submit',
          id: commandId,
          sessionId: activeThread.id,
          text: trimmed,
        })
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      setRunningCommandId(null)
      if (pendingVoiceCallRef.current?.commandId === commandId) {
        const callId = pendingVoiceCallRef.current.callId
        pendingVoiceCallRef.current = null
        liveVoiceRef.current?.sendTaskResult(callId, { ok: false, verdict: 'FAILED', summary: msg })
      }
      setThreads((prev) =>
        prev.map((t) => ({
          ...t,
          messages: t.messages.map((m) =>
            m.runState?.commandId === commandId
              ? {
                  ...m,
                  runState: {
                    ...m.runState,
                    result: { ok: false, summary: msg },
                  },
                }
              : m,
          ),
        })),
      )
    }
  }

  function startLiveVoice() {
    if (!liveVoiceRef.current) {
      liveVoiceRef.current = new DevuseLiveVoiceController({
        onStateChange: (next) => setLiveVoiceState(next),
        onSendTask: (instruction, callId) => {
          void dispatchPcTask(instruction, { voiceCallId: callId })
        },
        onStopTask: () => {
          stopActiveCommand()
        },
        onTranscriptFinal: (role, text) => {
          if (!text.trim()) return
          const stamp = formatTimeNow()
          setThreads((prev) =>
            prev.map((t) =>
              t.id === activeThread.id
                ? {
                    ...t,
                    updatedAt: stamp,
                    messages: [
                      ...t.messages,
                      {
                        id: `${role === 'user' ? 'vu' : 'va'}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                        role,
                        content: text,
                        createdAt: stamp,
                      },
                    ],
                  }
                : t,
            ),
          )
        },
      })
    }
    const savedSilence =
      typeof window !== 'undefined'
        ? Number(window.localStorage.getItem('devuse_voice_silence_ms') || '1000') || 1000
        : 1000
    void liveVoiceRef.current.start({ silenceDurationMs: savedSilence })
  }

  async function submitUserText(text: string) {
    const trimmed = text.trim()
    if (!trimmed) return

    const stamp = formatTimeNow()
    const userMsg = {
      id: `u-${Date.now()}`,
      role: 'user' as const,
      content: trimmed,
      createdAt: stamp,
    }

    if (activeThread.mode === 'computer') {
      if (pendingQuestionCommandId) {
        setThreads((prev) =>
          prev.map((t) =>
            t.id === activeThread.id
              ? {
                  ...t,
                  updatedAt: stamp,
                  messages: [
                    ...t.messages.map((m) =>
                      m.runState?.commandId === pendingQuestionCommandId && m.runState.question
                        ? {
                            ...m,
                            runState: {
                              ...m.runState,
                              question: { ...m.runState.question, answered: trimmed },
                            },
                          }
                        : m,
                    ),
                    userMsg,
                  ],
                }
              : t,
          ),
        )
        setDraft('')
        if (isLocalDesktop && desktopDevuse) void desktopDevuse.answer(pendingQuestionCommandId, trimmed)
        else void sendRemoteAction({ action: 'answer', id: pendingQuestionCommandId, value: trimmed }).catch(() => undefined)
        return
      }

      // Route through Text Chat front-end (`gemini-3.5-flash-lite`) first:
      // - Small talk / greetings -> friendly reply, 0 PC tasks
      // - Stop / cancel -> stop_task immediately
      // - Actionable PC task -> send_task -> Devuse engine (saved skills / Terra)
      setDraft('')
      try {
        const recentHistory = activeThread.messages
          .slice(-6)
          .filter((m) => m.content.trim().length > 0)
          .map((m) => ({ role: m.role, content: m.content.slice(0, 600) }))
        const chatRes = await fetch('/api/devuse/chat', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            message: trimmed,
            history: recentHistory,
            isRunningTask: runningCommandId !== null,
          }),
        })
        if (chatRes.ok) {
          const data = (await chatRes.json()) as {
            ok?: boolean
            action?:
              | { type: 'reply'; text: string }
              | { type: 'stop_task'; reason?: string; replyText?: string }
              | { type: 'send_task'; instruction: string; replyText?: string }
          }
          if (data.ok && data.action?.type === 'reply') {
            const replyMsg = {
              id: `a-${Date.now() + 1}`,
              role: 'assistant' as const,
              content: data.action.text,
              createdAt: stamp,
            }
            setThreads((prev) =>
              prev.map((t) =>
                t.id === activeThread.id
                  ? { ...t, updatedAt: stamp, messages: [...t.messages, userMsg, replyMsg] }
                  : t,
              ),
            )
            return
          }
          if (data.ok && data.action?.type === 'stop_task') {
            stopActiveCommand()
            const stopMsg = {
              id: `a-${Date.now() + 1}`,
              role: 'assistant' as const,
              content: data.action.replyText || 'تم إيقاف المهمة.',
              createdAt: stamp,
            }
            setThreads((prev) =>
              prev.map((t) =>
                t.id === activeThread.id
                  ? { ...t, updatedAt: stamp, messages: [...t.messages, userMsg, stopMsg] }
                  : t,
              ),
            )
            return
          }
          if (data.ok && data.action?.type === 'send_task') {
            await dispatchPcTask(data.action.instruction || trimmed, { displayText: trimmed })
            return
          }
        }
      } catch {
        // Fallback cleanly to direct PC dispatch if front-end chat route is temporarily unreachable
      }

      await dispatchPcTask(trimmed)
      return
    }

    const placeholderMsg = {
      id: `a-${Date.now() + 1}`,
      role: 'assistant' as const,
      content: `${copy.pendingReplyTitle} — ${copy.pendingReplyBody}`,
      createdAt: stamp,
      isPlaceholder: true,
    }

    setThreads((prev) =>
      prev.map((t) => {
        if (t.id !== activeThread.id) return t
        const nextTitle =
          t.messages.length === 0
            ? trimmed.length > 32
              ? `${trimmed.slice(0, 32)}…`
              : trimmed
            : t.title
        return {
          ...t,
          title: nextTitle,
          updatedAt: stamp,
          messages: [...t.messages, userMsg, placeholderMsg],
        }
      }),
    )
    setDraft('')
  }

  return (
    <section
      className={cn(
        'fixed inset-0 z-[60] flex h-[100dvh] w-full flex-col overflow-hidden bg-[#050811] lg:static lg:z-auto lg:h-[calc(100dvh-11.5rem)] lg:min-h-[560px] lg:flex-row lg:rounded-3xl lg:border lg:border-white/[0.08] lg:shadow-[0_24px_80px_rgba(0,0,0,0.55),inset_0_1px_0_rgba(255,255,255,0.08)]',
        !isDave && 'lg:bg-[#050a14]/95',
      )}
    >
      {/* Subtle deep obsidian + iridescent cyan/violet ambiance */}
      <div
        aria-hidden
        className="pointer-events-none absolute inset-0 bg-[radial-gradient(ellipse_at_top,rgba(34,211,238,0.06),transparent_48%),radial-gradient(ellipse_at_bottom,rgba(56,189,248,0.12),rgba(139,92,246,0.09)_38%,transparent_72%)]"
      />

      <DevuseSidebar
        lang={lang}
        variant={variant}
        threads={threads}
        activeThreadId={activeThread.id}
        onSelectThread={(id) => {
          setActiveThreadId(id)
          setMobileThreadsOpen(false)
        }}
        onNewThread={handleNewThread}
        onDeleteThread={handleDeleteThread}
        openMobile={mobileThreadsOpen}
        onCloseMobile={() => setMobileThreadsOpen(false)}
      />

      <div className="relative z-10 flex min-h-0 min-w-0 flex-1 flex-col">
        {/* Reference-matched sleek solid mobile top bar (replaces overlapping transparent shell bar) */}
        <div className="relative z-30 flex items-center justify-between border-b border-white/[0.07] bg-[#060913]/95 px-3.5 py-2.5 pt-[max(0.65rem,env(safe-area-inset-top))] backdrop-blur-xl lg:hidden">
          <div className="flex items-center gap-2.5">
            <button
              type="button"
              onClick={() => setMobileThreadsOpen((v) => !v)}
              aria-label={copy.toggleThreads}
              className="inline-flex h-9 w-9 items-center justify-center rounded-full text-slate-200 transition hover:bg-white/[0.08]"
            >
              <Menu size={20} />
            </button>
            <Link href="/dashboard" className="flex flex-col leading-tight">
              <img
                src="/logo-mark.svg"
                alt="Devuse"
                width={18}
                height={18}
                className="mb-0.5 drop-shadow-[0_0_10px_rgba(56,189,248,0.5)]"
              />
              <span className="text-[14px] font-medium tracking-tight text-white">
                {isDave ? 'Dev Doctor' : 'Devuse'}
              </span>
            </Link>
          </div>

          <div className="flex items-center gap-2">
            {isRemoteOnline ? (
              <span className="inline-flex items-center gap-1.5 rounded-full border border-white/15 bg-white/[0.06] px-3 py-1 text-[12px] font-medium text-slate-200 shadow-[inset_0_1px_0_rgba(255,255,255,0.12)] backdrop-blur-md">
                <span className="h-2 w-2 rounded-full bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.9)]" />
                <span className="max-w-[88px] truncate">{remoteDesktop.deviceName || 'PC'}</span>
              </span>
            ) : null}
            <button
              type="button"
              onClick={handleNewThread}
              title={copy.newChat}
              aria-label={copy.newChat}
              className="inline-flex h-9 w-9 items-center justify-center rounded-full text-slate-200 transition hover:bg-white/[0.08]"
            >
              <SquarePen size={18} />
            </button>
          </div>
        </div>

        {/* Desktop-only top bar */}
        <header className="relative z-20 hidden items-center justify-between gap-2 border-b border-white/[0.06] px-5 py-3 lg:flex">
          <div className="flex min-w-0 items-center gap-2">
            <div className="relative">
              <button
                type="button"
                onClick={() => setModeMenuOpen((v) => !v)}
                className="inline-flex items-center gap-1.5 rounded-full px-2 py-1 text-left transition hover:bg-white/[0.06]"
              >
                <span className="text-[15px] font-semibold tracking-tight text-white">Devuse</span>
                <span className="text-[13px] font-normal text-cyan-300/90">
                  {DEVUSE_MODES[activeThread.mode][lang].label}
                </span>
                <ChevronDown
                  size={14}
                  className={cn('text-slate-400 transition-transform', modeMenuOpen && 'rotate-180')}
                />
              </button>

              {modeMenuOpen ? (
                <>
                  <div className="fixed inset-0 z-30" onClick={() => setModeMenuOpen(false)} />
                  <div className="absolute start-0 top-full z-40 mt-1.5 w-60 rounded-2xl border border-white/12 bg-[#0b1220]/98 p-1.5 shadow-[0_16px_48px_rgba(0,0,0,0.75)] backdrop-blur-2xl">
                    {(Object.keys(DEVUSE_MODES) as DevuseModeId[]).map((modeKey) => {
                      const active = activeThread.mode === modeKey
                      const meta = DEVUSE_MODES[modeKey][lang]
                      const Icon = modeKey === 'computer' ? Monitor : Sparkles
                      return (
                        <button
                          key={modeKey}
                          type="button"
                          onClick={() => handleModeChange(modeKey)}
                          className={cn(
                            'flex w-full items-start gap-2.5 rounded-xl px-3 py-2 text-start transition',
                            active
                              ? 'bg-cyan-500/15 text-cyan-100'
                              : 'text-slate-300 hover:bg-white/[0.06] hover:text-white',
                          )}
                        >
                          <Icon
                            size={14}
                            className={cn(
                              'mt-0.5 shrink-0',
                              active ? 'text-cyan-300' : 'text-slate-400',
                            )}
                          />
                          <div className="min-w-0">
                            <div className="text-xs font-medium">{meta.label}</div>
                            <div className="text-[10px] leading-snug text-slate-400">{meta.hint}</div>
                          </div>
                        </button>
                      )
                    })}
                  </div>
                </>
              ) : null}
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {isLocalDesktop ? (
              <>
                <span
                  className="inline-flex items-center gap-1.5 rounded-full border border-white/10 bg-white/[0.04] px-2.5 py-1 font-mono text-[10px] text-slate-300"
                  title="Open floating Devuse Quick Chat anywhere"
                >
                  <span>{lang === 'ar' ? 'شات سريع' : 'Quick Chat'}</span>
                  <kbd className="rounded bg-black/50 px-1.5 py-0.5 text-cyan-300">Ctrl+Shift+U</kbd>
                </span>
                {desktopDevuse?.openSettings ? (
                  <button
                    type="button"
                    onClick={() => void desktopDevuse.openSettings?.()}
                    className="inline-flex h-8 items-center justify-center gap-1.5 rounded-full border border-cyan-400/25 bg-cyan-500/10 px-3 text-[11px] font-medium text-cyan-200 transition hover:bg-cyan-500/20"
                  >
                    <Settings size={13} />
                    <span>{lang === 'ar' ? 'إعدادات Devuse' : 'Devuse Settings'}</span>
                  </button>
                ) : null}
              </>
            ) : isRemoteOnline ? (
              <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-400/30 bg-emerald-500/12 px-2.5 py-1 text-[11px] font-medium text-emerald-200">
                <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-400" />
                <span>{remoteDesktop.deviceName || 'PC'}</span>
              </span>
            ) : null}

            <button
              type="button"
              onClick={handleNewThread}
              title={copy.newChat}
              aria-label={copy.newChat}
              className="inline-flex h-8 w-8 items-center justify-center rounded-full text-slate-300 transition hover:bg-white/[0.08] hover:text-white"
            >
              <SquarePen size={16} />
            </button>

            {activeThread.messages.length > 0 ? (
              <button
                type="button"
                onClick={handleClearActive}
                title={copy.clearChat}
                aria-label={copy.clearChat}
                className="inline-flex h-8 items-center justify-center gap-1.5 rounded-full border border-white/10 bg-white/[0.04] px-3 text-[11px] font-medium text-slate-300 transition hover:bg-white/[0.08] hover:text-white"
              >
                <RotateCcw size={12} />
                <span>{copy.clearChat}</span>
              </button>
            ) : null}
          </div>
        </header>

        <DevuseMessageList
          lang={lang}
          variant={variant}
          mode={activeThread.mode}
          messages={activeThread.messages}
          onPickPrompt={(prompt) => void submitUserText(prompt)}
          onCancelCommand={(id) => {
            if (isLocalDesktop && desktopDevuse) void desktopDevuse.stop(id)
            else void sendRemoteAction({ action: 'stop', id }).catch(() => undefined)
          }}
          onAnswerQuestion={(id, value) => {
            setThreads((prev) =>
              prev.map((t) => ({
                ...t,
                messages: t.messages.map((m) =>
                  m.runState?.commandId === id && m.runState.question
                    ? {
                        ...m,
                        runState: {
                          ...m.runState,
                          question: { ...m.runState.question, answered: value },
                        },
                      }
                    : m,
                ),
              })),
            )
            if (isLocalDesktop && desktopDevuse) void desktopDevuse.answer(id, value)
            else void sendRemoteAction({ action: 'answer', id, value }).catch(() => undefined)
          }}
          onConfirmAction={(id, approved) => {
            setThreads((prev) =>
              prev.map((t) => ({
                ...t,
                messages: t.messages.map((m) =>
                  m.runState?.commandId === id && m.runState.confirmation
                    ? {
                        ...m,
                        runState: {
                          ...m.runState,
                          confirmation: { ...m.runState.confirmation, decision: approved },
                        },
                      }
                    : m,
                ),
              })),
            )
            if (isLocalDesktop && desktopDevuse) void desktopDevuse.confirm(id, approved)
            else void sendRemoteAction({ action: 'confirm', id, approved }).catch(() => undefined)
          }}
        />

        <DevuseComposer
          lang={lang}
          variant={variant}
          draft={draft}
          mode={activeThread.mode}
          isComputerAvailable={isComputerAvailable}
          computerUnavailableReason={computerUnavailableReason}
          isRunningCommand={runningCommandId !== null}
          isWaitingForAnswer={pendingQuestionCommandId !== null}
          onDraftChange={setDraft}
          onModeChange={handleModeChange}
          onSend={() => void submitUserText(draft)}
          onStop={() => {
            stopActiveCommand()
          }}
          onDescribeScreen={() => void submitUserText(copy.describeScreenPrompt)}
          onStartLiveVoice={startLiveVoice}
        />
      </div>

      <DevuseLiveVoiceOverlay
        lang={lang}
        state={liveVoiceState}
        isRunningTask={runningCommandId !== null}
        activeStepLabel={activeVoiceStepLabel}
        onToggleMute={() => liveVoiceRef.current?.setMuted(!liveVoiceState.muted)}
        onStopTask={stopActiveCommand}
        onEnd={() => void liveVoiceRef.current?.stop()}
        onInterrupt={() => liveVoiceRef.current?.interruptPlayback()}
        onSilenceChange={(ms) => {
          liveVoiceRef.current?.setSilenceDurationMs(ms)
          if (typeof window !== 'undefined') {
            window.localStorage.setItem('devuse_voice_silence_ms', String(ms))
          }
        }}
      />
    </section>
  )
}

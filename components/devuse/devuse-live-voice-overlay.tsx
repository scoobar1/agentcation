'use client'

import { Mic, MicOff, Square, X } from 'lucide-react'
import type { Lang } from '@/lib/copy'
import type { LiveVoiceState } from '@/lib/devuse-live-voice'
import { cn } from '@/lib/utils'

interface DevuseLiveVoiceOverlayProps {
  lang: Lang
  state: LiveVoiceState
  isRunningTask: boolean
  activeStepLabel?: string | null
  onToggleMute: () => void
  onStopTask: () => void
  onEnd: () => void
  onSilenceChange: (ms: number) => void
  onInterrupt: () => void
}

function formatTimer(sec: number): string {
  const s = Math.max(0, Math.floor(sec))
  const m = Math.floor(s / 60)
  const rem = s % 60
  return `${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`
}

const SILENCE_PRESETS = [
  { ms: 700, label: '0.7s' },
  { ms: 1000, label: '1.0s' },
  { ms: 1500, label: '1.5s' },
] as const

export function DevuseLiveVoiceOverlay({
  lang,
  state,
  isRunningTask,
  activeStepLabel,
  onToggleMute,
  onStopTask,
  onEnd,
  onSilenceChange,
  onInterrupt,
}: DevuseLiveVoiceOverlayProps) {
  if (state.phase === 'idle') return null

  const isAr = lang === 'ar'
  const energy = state.muted
    ? 0
    : state.phase === 'speaking'
      ? Math.max(0.25, state.outputLevel)
      : state.phase === 'listening'
        ? Math.max(0.12, state.inputLevel)
        : 0.18

  const statusText = (() => {
    switch (state.phase) {
      case 'connecting':
        return isAr ? 'جاري فتح المحادثة الصوتية...' : 'Connecting live voice...'
      case 'reconnecting':
        return isAr ? 'جاري استئناف الجلسة...' : 'Resuming voice session...'
      case 'muted':
        return isAr ? 'الميكروفون مكتوم' : 'Microphone muted'
      case 'speaking':
        return isAr ? 'Devuse بيتكلم · اتكلم للمقاطعة' : 'Devuse is speaking · speak to interrupt'
      case 'executing':
        return activeStepLabel || (isAr ? 'جاري التنفيذ على الكمبيوتر...' : 'Running on your PC...')
      case 'error':
        return state.error || (isAr ? 'حدث خطأ في الصوت' : 'Voice connection error')
      default:
        return isAr ? 'سامعك... اتكلم براحتك' : 'Listening... speak naturally'
    }
  })()

  const orbScale = 1 + energy * 0.24
  const haloScale = 1.15 + energy * 0.55

  return (
    <div
      dir={isAr ? 'rtl' : 'ltr'}
      className="fixed inset-0 z-50 flex flex-col justify-between overflow-hidden bg-[#060913]/95 backdrop-blur-2xl"
    >
      {/* Ambient Aurora Backdrop matching Devuse Obsidian aesthetic */}
      <div className="pointer-events-none absolute inset-0 overflow-hidden">
        <div
          className={cn(
            'absolute left-1/2 top-1/2 h-[420px] w-[420px] -translate-x-1/2 -translate-y-1/2 rounded-full blur-[110px] transition-all duration-300',
            state.muted
              ? 'bg-slate-600/20'
              : state.phase === 'speaking'
                ? 'bg-cyan-400/25'
                : state.phase === 'executing'
                  ? 'bg-violet-500/30'
                  : state.phase === 'error'
                    ? 'bg-rose-500/25'
                    : 'bg-sky-500/22',
          )}
          style={{ transform: `translate(-50%, -50%) scale(${haloScale})` }}
        />
        <div className="absolute -left-24 top-1/4 h-72 w-72 rounded-full bg-indigo-500/15 blur-[90px]" />
        <div className="absolute -right-24 bottom-1/4 h-72 w-72 rounded-full bg-cyan-400/15 blur-[90px]" />
      </div>

      {/* Top Bar: Live Status + Session Timer + Adjustable End-of-Speech */}
      <div className="relative z-10 flex items-center justify-between px-5 pt-5 sm:px-8 sm:pt-6">
        <div className="flex items-center gap-2.5 rounded-full border border-white/10 bg-white/[0.05] px-3.5 py-1.5 backdrop-blur-md">
          <span
            className={cn(
              'h-2 w-2 rounded-full',
              state.phase === 'error'
                ? 'bg-rose-400'
                : state.muted
                  ? 'bg-amber-400'
                  : 'animate-pulse bg-cyan-400 shadow-[0_0_10px_#22d3ee]',
            )}
          />
          <span className="text-xs font-medium tracking-wide text-white/90">
            Devuse Live
          </span>
          <span className="text-[11px] font-mono text-white/50">
            {formatTimer(state.remainingSec)}
          </span>
        </div>

        {/* Adjustable end-of-speech silence selector */}
        <div className="flex items-center gap-1 rounded-full border border-white/10 bg-white/[0.04] p-1 backdrop-blur-md">
          <span className="hidden px-2 text-[11px] text-white/45 sm:inline">
            {isAr ? 'التوقف:' : 'Pause:'}
          </span>
          {SILENCE_PRESETS.map((preset) => (
            <button
              key={preset.ms}
              type="button"
              onClick={() => onSilenceChange(preset.ms)}
              className={cn(
                'rounded-full px-2.5 py-0.5 text-[11px] font-medium transition-colors',
                state.silenceDurationMs === preset.ms
                  ? 'bg-cyan-400/20 text-cyan-200 ring-1 ring-cyan-400/40'
                  : 'text-white/55 hover:text-white/85',
              )}
            >
              {preset.label}
            </button>
          ))}
        </div>
      </div>

      {/* Center Stage: Reactive Voice Orb + Aurora Bars + Live Transcript */}
      <div className="relative z-10 flex flex-1 flex-col items-center justify-center px-6 text-center">
        <button
          type="button"
          onClick={state.phase === 'speaking' ? onInterrupt : onToggleMute}
          aria-label={state.phase === 'speaking' ? 'Interrupt' : 'Toggle mute'}
          className="group relative flex h-44 w-44 items-center justify-center focus:outline-none sm:h-52 sm:w-52"
        >
          {/* Outer reactive ring */}
          <div
            className={cn(
              'absolute inset-0 rounded-full border transition-all duration-150',
              state.muted
                ? 'border-white/10 bg-white/[0.02]'
                : state.phase === 'executing'
                  ? 'border-violet-400/45 bg-violet-500/10'
                  : state.phase === 'speaking'
                    ? 'border-cyan-300/50 bg-cyan-400/10'
                    : 'border-sky-300/35 bg-sky-400/8',
            )}
            style={{ transform: `scale(${orbScale})` }}
          />

          {/* Inner obsidian glass orb */}
          <div
            className={cn(
              'relative flex h-32 w-32 flex-col items-center justify-center rounded-full border shadow-2xl transition-all duration-200 sm:h-36 sm:w-36',
              state.muted
                ? 'border-white/15 bg-[#0c1020]/90'
                : state.phase === 'executing'
                  ? 'border-violet-400/50 bg-gradient-to-br from-[#171230] via-[#0d1226] to-[#13203b] shadow-violet-500/30'
                  : 'border-cyan-300/40 bg-gradient-to-br from-[#0e1b33] via-[#0b1024] to-[#1b1336] shadow-cyan-500/25',
            )}
          >
            {/* 7-bar reactive equalizer inside orb */}
            <div className="flex h-12 items-center justify-center gap-1.5">
              {[0.45, 0.75, 1, 0.85, 1, 0.7, 0.45].map((weight, i) => {
                const h = state.muted
                  ? 6
                  : Math.max(8, Math.min(44, Math.round(10 + energy * 34 * weight)))
                return (
                  <span
                    key={i}
                    className={cn(
                      'w-1.5 rounded-full transition-all duration-75',
                      state.muted
                        ? 'bg-slate-500/60'
                        : state.phase === 'executing'
                          ? 'bg-gradient-to-t from-violet-400 to-fuchsia-300'
                          : 'bg-gradient-to-t from-cyan-400 via-sky-300 to-violet-400',
                    )}
                    style={{ height: `${h}px` }}
                  />
                )
              })}
            </div>
          </div>
        </button>

        {/* Clear Status Label */}
        <p className="mt-7 text-base font-medium text-white/95 sm:text-lg">
          {statusText}
        </p>

        {/* Live Transcript Card ("اللي سمعته" + AI reply) */}
        <div className="mt-5 w-full max-w-lg space-y-2.5">
          {state.inputTranscript ? (
            <div className="rounded-2xl border border-cyan-400/20 bg-white/[0.05] px-4 py-3 text-sm text-cyan-50 backdrop-blur-md">
              <span className="mb-1 block text-[11px] font-medium text-cyan-300/80">
                {isAr ? 'اللي سمعته:' : 'Heard:'}
              </span>
              <p className="leading-relaxed">{state.inputTranscript}</p>
            </div>
          ) : null}

          {state.outputTranscript ? (
            <div className="rounded-2xl border border-violet-400/20 bg-violet-500/[0.08] px-4 py-3 text-sm text-white/90 backdrop-blur-md">
              <p className="leading-relaxed">{state.outputTranscript}</p>
            </div>
          ) : null}

          {!state.inputTranscript && !state.outputTranscript && state.phase === 'listening' ? (
            <p className="text-xs text-white/45">
              {isAr
                ? 'قول "وقف" أو "استنى" في أي لحظة لإلغاء أي أمر شغال'
                : 'Say "stop" anytime to cancel an active task immediately'}
            </p>
          ) : null}
        </div>
      </div>

      {/* Bottom Control Dock: Mute | Stop Task (when running) | Cancel/End */}
      <div className="relative z-10 flex items-center justify-center gap-5 pb-9 pt-4 sm:pb-12">
        {/* Mute / Unmute */}
        <button
          type="button"
          onClick={onToggleMute}
          className={cn(
            'flex flex-col items-center gap-2 focus:outline-none',
          )}
        >
          <span
            className={cn(
              'flex h-14 w-14 items-center justify-center rounded-full border backdrop-blur-xl transition-all active:scale-95',
              state.muted
                ? 'border-amber-400/50 bg-amber-500/20 text-amber-200 shadow-lg shadow-amber-500/20'
                : 'border-white/15 bg-white/[0.08] text-white hover:bg-white/[0.14]',
            )}
          >
            {state.muted ? <MicOff className="h-6 w-6" /> : <Mic className="h-6 w-6" />}
          </span>
          <span className="text-xs font-medium text-white/75">
            {state.muted
              ? isAr
                ? 'فتح الصوت'
                : 'Unmute'
              : isAr
                ? 'كتم الصوت'
                : 'Mute'}
          </span>
        </button>

        {/* Stop Active PC Task (appears whenever Devuse is running a task) */}
        {isRunningTask ? (
          <button
            type="button"
            onClick={onStopTask}
            className="flex flex-col items-center gap-2 focus:outline-none"
          >
            <span className="flex h-14 w-14 items-center justify-center rounded-full border border-orange-400/50 bg-orange-500/20 text-orange-200 shadow-lg shadow-orange-500/25 backdrop-blur-xl transition-all hover:bg-orange-500/30 active:scale-95">
              <Square className="h-5 w-5 fill-current" />
            </span>
            <span className="text-xs font-medium text-orange-200">
              {isAr ? 'إيقاف الأمر' : 'Stop task'}
            </span>
          </button>
        ) : null}

        {/* Cancel / End Live Voice */}
        <button
          type="button"
          onClick={onEnd}
          className="flex flex-col items-center gap-2 focus:outline-none"
        >
          <span className="flex h-14 w-14 items-center justify-center rounded-full border border-rose-400/50 bg-rose-500/85 text-white shadow-lg shadow-rose-500/35 transition-all hover:bg-rose-500 active:scale-95">
            <X className="h-6 w-6" />
          </span>
          <span className="text-xs font-medium text-rose-200">
            {isAr ? 'إلغاء' : 'End'}
          </span>
        </button>
      </div>
    </div>
  )
}

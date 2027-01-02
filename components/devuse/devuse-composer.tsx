'use client'

import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react'
import { Loader2, Mic, Send, X } from 'lucide-react'
import type { Lang } from '@/lib/copy'
import { cn } from '@/lib/utils'
import { devuseCopy, type DevuseModeId, type DevuseVariant } from './types'

interface DevuseComposerProps {
  lang: Lang
  variant: DevuseVariant
  draft: string
  mode: DevuseModeId
  isComputerAvailable: boolean
  computerUnavailableReason?: string
  isRunningCommand: boolean
  isWaitingForAnswer?: boolean
  onDraftChange: (value: string) => void
  onModeChange: (mode: DevuseModeId) => void
  onSend: () => void
  onStop: () => void
  onDescribeScreen: () => void
  onStartLiveVoice?: () => void
}

const WAVE_BAR_COUNT = 28

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(new Error('Failed to read audio'))
    reader.onloadend = () => {
      const result = typeof reader.result === 'string' ? reader.result : ''
      const comma = result.indexOf(',')
      resolve(comma >= 0 ? result.slice(comma + 1) : result)
    }
    reader.readAsDataURL(blob)
  })
}

export function DevuseComposer({
  lang,
  draft,
  mode,
  isComputerAvailable,
  computerUnavailableReason,
  isRunningCommand,
  isWaitingForAnswer = false,
  onDraftChange,
  onSend,
  onStop,
  onStartLiveVoice,
}: DevuseComposerProps) {
  const copy = devuseCopy(lang)
  const isAr = lang === 'ar'
  const isComputer = mode === 'computer'
  const blocked = isComputer && !isComputerAvailable
  const hasDraft = draft.trim().length > 0
  const canSend = !blocked && (!isRunningCommand || isWaitingForAnswer) && hasDraft

  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const recorderRef = useRef<MediaRecorder | null>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const chunksRef = useRef<Blob[]>([])
  const audioCtxRef = useRef<AudioContext | null>(null)
  const rafRef = useRef<number | null>(null)

  const [voiceState, setVoiceState] = useState<'idle' | 'recording' | 'transcribing'>('idle')
  const [waveBars, setWaveBars] = useState<number[]>(() => Array(WAVE_BAR_COUNT).fill(0.14))
  const [voiceError, setVoiceError] = useState<string | null>(null)

  useEffect(() => {
    const el = textareaRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, 120)}px`
  }, [draft])

  function stopAudioAnalysis() {
    if (rafRef.current !== null) {
      window.cancelAnimationFrame(rafRef.current)
      rafRef.current = null
    }
    if (audioCtxRef.current) {
      void audioCtxRef.current.close().catch(() => undefined)
      audioCtxRef.current = null
    }
    setWaveBars(Array(WAVE_BAR_COUNT).fill(0.14))
  }

  function stopMediaTracks() {
    stopAudioAnalysis()
    streamRef.current?.getTracks().forEach((t) => t.stop())
    streamRef.current = null
    recorderRef.current = null
  }

  useEffect(() => {
    return () => {
      try {
        recorderRef.current?.stop()
        stopMediaTracks()
      } catch {
        /* ignore cleanup */
      }
    }
  }, [])

  function startAudioAnalysis(stream: MediaStream) {
    try {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
      if (!AudioCtx) return
      const ctx = new AudioCtx()
      audioCtxRef.current = ctx
      const source = ctx.createMediaStreamSource(stream)
      const analyser = ctx.createAnalyser()
      analyser.fftSize = 128
      analyser.smoothingTimeConstant = 0.72
      source.connect(analyser)

      const data = new Uint8Array(analyser.frequencyBinCount)
      const tick = () => {
        analyser.getByteFrequencyData(data)
        const next: number[] = []
        const step = Math.max(1, Math.floor(data.length / WAVE_BAR_COUNT))
        for (let i = 0; i < WAVE_BAR_COUNT; i++) {
          const val = data[Math.min(data.length - 1, i * step)] ?? 0
          // Center-weighted organic voice envelope
          const centerWeight = 1 - Math.abs(i - (WAVE_BAR_COUNT - 1) / 2) / (WAVE_BAR_COUNT * 0.75)
          const normalized = Math.max(0.14, Math.min(1, (val / 210) * (0.6 + centerWeight * 0.6)))
          next.push(normalized)
        }
        setWaveBars(next)
        rafRef.current = window.requestAnimationFrame(tick)
      }
      rafRef.current = window.requestAnimationFrame(tick)
    } catch {
      /* fallback static gentle wave */
    }
  }

  async function startVoiceRecording() {
    setVoiceError(null)
    if (typeof window === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
      setVoiceError(
        isAr
          ? 'التسجيل الصوتي غير مدعوم في هذا المتصفح.'
          : 'Voice recording is not supported in this browser.',
      )
      return
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      streamRef.current = stream
      startAudioAnalysis(stream)

      const preferredMime = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
        ? 'audio/webm;codecs=opus'
        : MediaRecorder.isTypeSupported('audio/mp4')
          ? 'audio/mp4'
          : ''
      const recorder = preferredMime
        ? new MediaRecorder(stream, { mimeType: preferredMime })
        : new MediaRecorder(stream)

      chunksRef.current = []
      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) chunksRef.current.push(ev.data)
      }
      recorder.onstop = async () => {
        const mimeType = recorder.mimeType || preferredMime || 'audio/webm'
        const chunks = chunksRef.current
        chunksRef.current = []
        stopMediaTracks()

        if (chunks.length === 0) {
          setVoiceState('idle')
          return
        }

        setVoiceState('transcribing')
        try {
          const blob = new Blob(chunks, { type: mimeType })
          const audioBase64 = await blobToBase64(blob)
          const res = await fetch('/api/devuse/voice', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              audioBase64,
              mimeType,
              locale: isAr ? 'ar-EG' : 'en-US',
            }),
          })
          const data = (await res.json().catch(() => ({}))) as {
            ok?: boolean
            text?: string
            error?: string
          }
          if (!res.ok || !data.ok) {
            if (data.error === 'voice_unconfigured') {
              setVoiceError(
                isAr
                  ? 'أضف مفتاح الصوت على السيرفر لتفعيل الميكروفون.'
                  : 'Voice key is not configured on the server.',
              )
            } else if (data.error === 'rate_limited') {
              setVoiceError(isAr ? 'تم تجاوز الحد المؤقت، جرّب بعد لحظة.' : 'Rate limit reached, try again shortly.')
            } else {
              setVoiceError(isAr ? 'تعذر تحويل الصوت، جرّب تاني.' : 'Could not transcribe audio, please retry.')
            }
            setVoiceState('idle')
            return
          }

          const transcript = (data.text ?? '').trim()
          if (transcript) {
            onDraftChange(draft.trim() ? `${draft.trim()} ${transcript}` : transcript)
            window.setTimeout(() => textareaRef.current?.focus(), 40)
          }
        } catch {
          setVoiceError(isAr ? 'فشل الاتصال بخدمة الصوت.' : 'Failed to reach voice service.')
        } finally {
          setVoiceState('idle')
        }
      }

      recorderRef.current = recorder
      recorder.start()
      setVoiceState('recording')
    } catch (err) {
      stopMediaTracks()
      setVoiceState('idle')
      const errName = err instanceof Error ? err.name : ''
      if (errName === 'NotFoundError' || errName === 'DevicesNotFoundError') {
        setVoiceError(isAr ? 'لا يوجد ميكروفون متصل بهذا الجهاز.' : 'No microphone found on this device.')
      } else if (errName === 'NotAllowedError' || errName === 'PermissionDeniedError') {
        setVoiceError(
          isAr
            ? 'المتصفح منع الميكروفون — اضغط على أيقونة القفل فوق واسمح بالميكروفون.'
            : 'Microphone blocked — tap the lock icon in the address bar and allow Microphone.',
        )
      } else {
        setVoiceError(
          isAr
            ? `تعذر تشغيل الميكروفون${errName ? ` (${errName})` : ''}.`
            : `Could not start microphone${errName ? ` (${errName})` : ''}.`,
        )
      }
    }
  }

  function finishVoiceRecording() {
    if (recorderRef.current && recorderRef.current.state === 'recording') {
      recorderRef.current.stop()
    }
  }

  function cancelVoiceRecording() {
    chunksRef.current = []
    if (recorderRef.current && recorderRef.current.state === 'recording') {
      recorderRef.current.onstop = () => {
        stopMediaTracks()
        setVoiceState('idle')
      }
      recorderRef.current.stop()
    } else {
      stopMediaTracks()
      setVoiceState('idle')
    }
  }

  function handleSubmit(e: FormEvent) {
    e.preventDefault()
    if (voiceState === 'recording') {
      finishVoiceRecording()
      return
    }
    if (!canSend) return
    onSend()
  }

  function handleKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      if (canSend) onSend()
    }
  }

  // Separated right liquid-glass orb action:
  // - Running command -> Red Stop square
  // - Recording -> Send icon (stops recording & puts transcript into input)
  // - Transcribing -> Sleek spinner
  // - User typed text -> Send icon (sends message)
  // - Idle & empty -> Mic icon (starts voice recording)
  function handleOrbClick() {
    if (isRunningCommand && !isWaitingForAnswer) {
      onStop()
      return
    }
    if (voiceState === 'recording') {
      finishVoiceRecording()
      return
    }
    if (voiceState === 'transcribing') {
      return
    }
    if (hasDraft) {
      if (canSend) onSend()
      return
    }
    if (onStartLiveVoice) {
      onStartLiveVoice()
      return
    }
    void startVoiceRecording()
  }

  return (
    <form
      onSubmit={handleSubmit}
      className="relative z-20 px-4 pt-2 pb-[max(1.1rem,env(safe-area-inset-bottom))] sm:px-6 sm:pb-5"
    >
      <div className="mx-auto w-full max-w-2xl">
        {voiceError ? (
          <div className="mb-2.5 flex items-center justify-between gap-2 rounded-2xl border border-rose-400/30 bg-rose-500/12 px-3.5 py-2 text-xs text-rose-200 backdrop-blur-xl">
            <span>{voiceError}</span>
            <button
              type="button"
              onClick={() => setVoiceError(null)}
              className="rounded-full p-1 text-rose-300 hover:bg-rose-500/20"
            >
              <X size={13} />
            </button>
          </div>
        ) : null}

        {blocked ? (
          <div className="rounded-[28px] border border-amber-400/25 bg-amber-500/10 px-4 py-3 text-center text-xs leading-relaxed text-amber-200 backdrop-blur-xl">
            {computerUnavailableReason || copy.desktopOnlyError}
          </div>
        ) : (
          <div className="flex items-end gap-3">
            {/* iOS Liquid-Glass Floating Input Pill */}
            <div className="relative flex min-h-[54px] flex-1 items-center rounded-[28px] border border-white/[0.22] bg-white/[0.07] px-4 py-2 shadow-[inset_0_1px_1px_rgba(255,255,255,0.28),inset_0_-1px_2px_rgba(0,0,0,0.4),0_14px_40px_rgba(0,0,0,0.55)] backdrop-blur-2xl transition focus-within:border-cyan-300/45 focus-within:bg-white/[0.09]">
              {voiceState === 'recording' ? (
                <div className="flex flex-1 items-center gap-2.5 py-1">
                  <button
                    type="button"
                    onClick={cancelVoiceRecording}
                    aria-label={copy.cancelBtn}
                    className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-white/[0.08] text-slate-300 transition hover:bg-white/[0.16] hover:text-white"
                  >
                    <X size={14} />
                  </button>

                  {/* Live reactive voice waveform bars */}
                  <div className="flex h-7 flex-1 items-center justify-center gap-[3px] overflow-hidden px-1">
                    {waveBars.map((level, idx) => (
                      <span
                        key={idx}
                        style={{ height: `${Math.round(level * 26)}px` }}
                        className="w-[3px] rounded-full bg-gradient-to-t from-violet-400 via-cyan-300 to-white transition-[height] duration-75"
                      />
                    ))}
                  </div>
                </div>
              ) : (
                <textarea
                  ref={textareaRef}
                  rows={1}
                  value={draft}
                  disabled={voiceState === 'transcribing'}
                  onChange={(e) => onDraftChange(e.target.value)}
                  onKeyDown={handleKeyDown}
                  placeholder={
                    isWaitingForAnswer
                      ? isAr
                        ? 'اكتب ردك هنا…'
                        : 'Type your reply…'
                      : isAr
                        ? 'اطلب من Devuse…'
                        : 'Ask Devuse...'
                  }
                  className={cn(
                    'max-h-28 flex-1 resize-none bg-transparent py-1 text-[15px] leading-6 text-white placeholder:text-slate-400/90 focus:outline-none',
                    voiceState === 'transcribing' && 'animate-pulse opacity-60',
                  )}
                />
              )}
            </div>

            {/* Separated Liquid-Glass Circular Orb Button (Mic ↔ Send ↔ Stop) */}
            <button
              type="button"
              onClick={handleOrbClick}
              disabled={voiceState === 'transcribing'}
              aria-label={
                isRunningCommand && !isWaitingForAnswer
                  ? copy.stopBtn
                  : voiceState === 'recording' || hasDraft
                    ? copy.send
                    : isAr
                      ? 'تسجيل صوتي'
                      : 'Voice input'
              }
              className={cn(
                'inline-flex h-[54px] w-[54px] shrink-0 items-center justify-center rounded-full border transition-all duration-200 active:scale-95 disabled:opacity-75',
                isRunningCommand && !isWaitingForAnswer
                  ? 'border-rose-300/50 bg-gradient-to-br from-rose-500/85 to-red-600/90 text-white shadow-[0_0_28px_rgba(244,63,94,0.5),inset_0_2px_4px_rgba(255,255,255,0.4)]'
                  : 'border-white/35 bg-gradient-to-br from-cyan-400/90 via-sky-500/85 to-violet-500/90 text-white shadow-[0_0_28px_rgba(56,189,248,0.45),0_0_46px_rgba(139,92,246,0.3),inset_0_2px_5px_rgba(255,255,255,0.55)] hover:brightness-110',
              )}
            >
              {isRunningCommand && !isWaitingForAnswer ? (
                <span className="block h-4 w-4 rounded-[4px] bg-white shadow-[0_0_8px_rgba(255,255,255,0.8)]" />
              ) : voiceState === 'transcribing' ? (
                <Loader2 size={21} className="animate-spin text-white" />
              ) : voiceState === 'recording' || hasDraft ? (
                <Send size={20} strokeWidth={2.2} className="translate-x-[1px] rtl:-translate-x-[1px] rtl:rotate-180" />
              ) : (
                <Mic size={22} strokeWidth={2.1} />
              )}
            </button>
          </div>
        )}
      </div>
    </form>
  )
}

'use client'

/**
 * Direct-to-Google Gemini Live Voice Controller (`gemini-live-1`).
 *
 * - Fetches a short-lived ephemeral token from `POST /api/devuse/voice-token`
 *   (GEMINI_API_KEY never touches the client; audio streams straight to Google).
 * - Streams 16kHz mono PCM mic input and plays 24kHz PCM audio output with
 *   instant barge-in interruption, mute toggle, live input/output transcripts,
 *   adjustable silence detection, instant cancel on "استنى" / "وقف", and
 *   automatic `sessionResumption` reconnects within the 15-minute session cap.
 */

export type LiveVoicePhase =
  | 'idle'
  | 'connecting'
  | 'listening'
  | 'speaking'
  | 'executing'
  | 'muted'
  | 'reconnecting'
  | 'error'

export interface LiveVoiceState {
  phase: LiveVoicePhase
  muted: boolean
  inputTranscript: string
  outputTranscript: string
  inputLevel: number // 0..1
  outputLevel: number // 0..1
  remainingSec: number
  silenceDurationMs: number
  error: string | null
  sessionId: string | null
}

export interface LiveVoiceCallbacks {
  onStateChange: (state: LiveVoiceState) => void
  onSendTask: (instruction: string, callId: string, verbatimText?: string) => void
  onStopTask: (reason?: string, callId?: string) => void
  onTranscriptFinal?: (role: 'user' | 'assistant', text: string) => void
}

const INSTANT_CANCEL_VOICE_RE = /(?:^|\s)(?:وقف|استنى|استني|كفاية|الغاء|إلغاء|stop|cancel)(?:\s|$|[.!؟?])/i

function float32ToInt16Base64(float32: Float32Array, inputSampleRate: number): string {
  const targetRate = 16000
  const ratio = inputSampleRate / targetRate
  const outLen = Math.max(1, Math.floor(float32.length / ratio))
  const pcm16 = new Int16Array(outLen)
  for (let i = 0; i < outLen; i += 1) {
    const idx = Math.min(float32.length - 1, Math.floor(i * ratio))
    const s = Math.max(-1, Math.min(1, float32[idx] ?? 0))
    pcm16[i] = s < 0 ? s * 0x8000 : s * 0x7fff
  }
  const bytes = new Uint8Array(pcm16.buffer)
  let bin = ''
  for (let i = 0; i < bytes.length; i += 1) {
    bin += String.fromCharCode(bytes[i]!)
  }
  return btoa(bin)
}

function base64Pcm24kToFloat32(b64: string): Float32Array {
  const bin = atob(b64)
  const len = bin.length
  const bytes = new Uint8Array(len)
  for (let i = 0; i < len; i += 1) {
    bytes[i] = bin.charCodeAt(i)
  }
  const view = new DataView(bytes.buffer)
  const samples = Math.floor(len / 2)
  const out = new Float32Array(samples)
  for (let i = 0; i < samples; i += 1) {
    out[i] = view.getInt16(i * 2, true) / 32768
  }
  return out
}

export class DevuseLiveVoiceController {
  private ws: WebSocket | null = null
  private stream: MediaStream | null = null
  private captureCtx: AudioContext | null = null
  private playbackCtx: AudioContext | null = null
  private processor: ScriptProcessorNode | null = null
  private activeSources = new Set<AudioBufferSourceNode>()
  private nextPlayTime = 0
  private countdownTimer: ReturnType<typeof setInterval> | null = null
  private resumptionHandle: string | null = null
  private pendingToolCallIds = new Map<string, string>()
  private closedByUser = false
  private lastCancelAt = 0
  private isExecutingTask = false

  private state: LiveVoiceState = {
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
  }

  constructor(private readonly callbacks: LiveVoiceCallbacks) {}

  private emit(patch: Partial<LiveVoiceState>): void {
    this.state = { ...this.state, ...patch }
    this.callbacks.onStateChange(this.state)
  }

  getState(): LiveVoiceState {
    return this.state
  }

  setExecutingTask(executing: boolean): void {
    this.isExecutingTask = executing
    if (this.state.phase !== 'idle' && this.state.phase !== 'error' && this.state.phase !== 'connecting') {
      this.emit({
        phase: this.state.muted ? 'muted' : executing ? 'executing' : 'listening',
      })
    }
  }

  setMuted(muted: boolean): void {
    if (this.stream) {
      for (const track of this.stream.getAudioTracks()) {
        track.enabled = !muted
      }
    }
    this.emit({
      muted,
      inputLevel: muted ? 0 : this.state.inputLevel,
      phase: muted
        ? 'muted'
        : this.isExecutingTask
          ? 'executing'
          : this.activeSources.size > 0
            ? 'speaking'
            : 'listening',
    })
  }

  setSilenceDurationMs(ms: number): void {
    const clamped = Math.max(500, Math.min(2500, Math.round(ms)))
    this.emit({ silenceDurationMs: clamped })
  }

  interruptPlayback(): void {
    for (const src of this.activeSources) {
      try {
        src.stop()
      } catch {
        /* ignore */
      }
    }
    this.activeSources.clear()
    this.nextPlayTime = this.playbackCtx ? this.playbackCtx.currentTime : 0
    this.emit({
      outputLevel: 0,
      phase: this.state.muted ? 'muted' : this.isExecutingTask ? 'executing' : 'listening',
    })
  }

  async start(opts: { silenceDurationMs?: number; resume?: boolean } = {}): Promise<void> {
    this.closedByUser = false
    const silenceMs = opts.silenceDurationMs ?? this.state.silenceDurationMs
    this.emit({
      phase: opts.resume ? 'reconnecting' : 'connecting',
      error: null,
      silenceDurationMs: silenceMs,
      ...(opts.resume ? {} : { inputTranscript: '', outputTranscript: '', muted: false }),
    })

    // 1. Request microphone access before minting token
    if (!this.stream) {
      if (!navigator.mediaDevices?.getUserMedia) {
        this.emit({ phase: 'error', error: 'المتصفح لا يدعم الميكروفون.' })
        return
      }
      try {
        this.stream = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
            channelCount: 1,
          },
        })
      } catch {
        this.emit({ phase: 'error', error: 'تم رفض إذن الميكروفون — فعّل الميكروفون وحاول تاني.' })
        return
      }
    }

    // 2. Mint ephemeral token from our server (GEMINI_API_KEY never leaves server)
    let tokenData: {
      ok?: boolean
      wsUrl?: string
      model?: string
      sessionId?: string
      maxSessionSec?: number
      error?: string
      message?: string
    }
    try {
      const res = await fetch('/api/devuse/voice-token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          silenceDurationMs: silenceMs,
          ...(opts.resume && this.state.sessionId ? { resumeSessionId: this.state.sessionId } : {}),
        }),
      })
      tokenData = (await res.json().catch(() => ({}))) as typeof tokenData
      if (!res.ok || !tokenData.ok || !tokenData.wsUrl) {
        const msg =
          tokenData.message ||
          (tokenData.error === 'daily_voice_sessions_limit'
            ? 'وصلت للحد اليومي لجلسات الصوت.'
            : tokenData.error === 'spend_cap_reached'
              ? 'تم الوصول للحد اليومي للإنفاق.'
              : 'تعذر بدء جلسة الصوت المباشر.')
        this.emit({ phase: 'error', error: msg })
        this.cleanupAudioOnly()
        return
      }
    } catch {
      this.emit({ phase: 'error', error: 'تعذر الاتصال بالسيرفر لبدء جلسة الصوت.' })
      this.cleanupAudioOnly()
      return
    }

    const sessionId = tokenData.sessionId ?? this.state.sessionId
    const remainingSec = tokenData.maxSessionSec ?? 900
    this.emit({ sessionId, remainingSec })

    // 3. Connect directly to Google Gemini Live WebSocket
    const ws = new WebSocket(tokenData.wsUrl)
    this.ws = ws

    ws.onopen = () => {
      // Send setup (with sessionResumption handle if reconnecting)
      const setupPayload: Record<string, unknown> = {
        model: tokenData.model || 'models/gemini-live-1',
        generationConfig: { responseModalities: ['AUDIO'] },
        ...(this.resumptionHandle
          ? { sessionResumption: { handle: this.resumptionHandle } }
          : { sessionResumption: {} }),
      }
      ws.send(JSON.stringify({ setup: setupPayload }))
    }

    ws.onmessage = async (event) => {
      const raw = typeof event.data === 'string' ? event.data : await (event.data as Blob).text()
      let msg: Record<string, unknown>
      try {
        msg = JSON.parse(raw) as Record<string, unknown>
      } catch {
        return
      }

      if (msg.setupComplete) {
        this.startMicStreaming()
        this.startCountdownTimer()
        this.emit({
          phase: this.state.muted ? 'muted' : this.isExecutingTask ? 'executing' : 'listening',
          error: null,
        })
        return
      }

      // Session resumption handle update for seamless 15-min reconnects
      const resumption = msg.sessionResumptionUpdate as { newHandle?: string; resumable?: boolean } | undefined
      if (resumption?.newHandle) {
        this.resumptionHandle = resumption.newHandle
      }

      // GoAway -> proactively reconnect with saved handle before socket drops
      if (msg.goAway && !this.closedByUser && this.state.remainingSec > 20) {
        this.reconnectWithResume()
        return
      }

      // Tool calls (`send_task` / `stop_task`)
      const toolCall = msg.toolCall as {
        functionCalls?: Array<{ id?: string; name?: string; args?: Record<string, unknown> }>
      } | undefined
      if (Array.isArray(toolCall?.functionCalls)) {
        for (const fc of toolCall.functionCalls) {
          const callId = fc.id || `call_${Date.now()}`
          if (fc.name === 'stop_task') {
            const reason = typeof fc.args?.reason === 'string' ? fc.args.reason : 'user_voice_stop'
            this.interruptPlayback()
            this.callbacks.onStopTask(reason, callId)
            this.sendToolResponse(callId, 'stop_task', { ok: true, stopped: true })
          } else if (fc.name === 'send_task') {
            const instruction = typeof fc.args?.instruction === 'string' ? fc.args.instruction.trim() : ''
            const verbatimText =
              typeof fc.args?.verbatimText === 'string' ? fc.args.verbatimText : undefined
            if (instruction) {
              this.pendingToolCallIds.set(callId, 'send_task')
              this.setExecutingTask(true)
              this.callbacks.onSendTask(instruction, callId, verbatimText)
            } else {
              this.sendToolResponse(callId, 'send_task', { ok: false, error: 'empty_instruction' })
            }
          }
        }
      }

      const serverContent = msg.serverContent as {
        interrupted?: boolean
        turnComplete?: boolean
        inputTranscription?: { text?: string }
        outputTranscription?: { text?: string }
        modelTurn?: {
          parts?: Array<{
            text?: string
            inlineData?: { mimeType?: string; data?: string }
          }>
        }
      } | undefined

      if (!serverContent) return

      if (serverContent.interrupted) {
        this.interruptPlayback()
      }

      // Live "what was heard" transcript + instant cancel intercept ("استنى" / "وقف")
      if (serverContent.inputTranscription?.text) {
        const chunk = serverContent.inputTranscription.text
        const nextInput = `${this.state.inputTranscript}${chunk}`.trim()
        this.emit({ inputTranscript: nextInput })
        if (
          this.isExecutingTask &&
          INSTANT_CANCEL_VOICE_RE.test(chunk) &&
          Date.now() - this.lastCancelAt > 1200
        ) {
          this.lastCancelAt = Date.now()
          this.interruptPlayback()
          this.callbacks.onStopTask('instant_voice_cancel')
        }
      }

      if (serverContent.outputTranscription?.text) {
        const nextOut = `${this.state.outputTranscript}${serverContent.outputTranscription.text}`.trim()
        this.emit({ outputTranscript: nextOut })
      }

      if (Array.isArray(serverContent.modelTurn?.parts)) {
        for (const part of serverContent.modelTurn.parts) {
          if (part.inlineData?.data && /audio\/pcm/i.test(part.inlineData.mimeType || 'audio/pcm')) {
            this.playPcmChunk(part.inlineData.data)
          }
        }
      }

      if (serverContent.turnComplete) {
        if (this.state.inputTranscript.trim()) {
          this.callbacks.onTranscriptFinal?.('user', this.state.inputTranscript.trim())
        }
        if (this.state.outputTranscript.trim()) {
          this.callbacks.onTranscriptFinal?.('assistant', this.state.outputTranscript.trim())
        }
        this.emit({ inputTranscript: '', outputTranscript: '' })
      }
    }

    ws.onerror = () => {
      if (!this.closedByUser) {
        this.emit({ phase: 'error', error: 'انقطع اتصال الصوت المباشر.' })
      }
    }

    ws.onclose = () => {
      this.ws = null
      if (!this.closedByUser && this.resumptionHandle && this.state.remainingSec > 25) {
        this.reconnectWithResume()
      } else if (!this.closedByUser && this.state.phase !== 'error') {
        void this.stop()
      }
    }
  }

  private reconnectWithResume(): void {
    try {
      this.ws?.close()
    } catch {
      /* ignore */
    }
    this.ws = null
    void this.start({ resume: true })
  }

  sendToolResponse(
    callId: string,
    name: string,
    response: Record<string, unknown>,
  ): void {
    this.pendingToolCallIds.delete(callId)
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return
    this.ws.send(
      JSON.stringify({
        toolResponse: {
          functionResponses: [{ id: callId, name, response }],
        },
      }),
    )
  }

  sendTaskResult(
    callId: string,
    result: { ok: boolean; verdict?: string; summary: string },
  ): void {
    this.setExecutingTask(false)
    this.sendToolResponse(callId, 'send_task', {
      ok: result.ok,
      verdict: result.verdict ?? (result.ok ? 'VERIFIED' : 'FAILED'),
      verifiedResult: result.summary,
    })
  }

  private startMicStreaming(): void {
    if (!this.stream || this.captureCtx) return
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    if (!AudioCtx) return
    const ctx = new AudioCtx()
    this.captureCtx = ctx
    const source = ctx.createMediaStreamSource(this.stream)
    const processor = ctx.createScriptProcessor(4096, 1, 1)
    this.processor = processor

    processor.onaudioprocess = (ev) => {
      if (this.state.muted || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
        if (this.state.inputLevel !== 0) this.emit({ inputLevel: 0 })
        return
      }
      const data = ev.inputBuffer.getChannelData(0)
      let sumSq = 0
      for (let i = 0; i < data.length; i += 1) {
        const v = data[i] ?? 0
        sumSq += v * v
      }
      const rms = Math.min(1, Math.sqrt(sumSq / data.length) * 4.5)
      if (Math.abs(rms - this.state.inputLevel) > 0.04) {
        this.emit({ inputLevel: rms })
      }
      const b64 = float32ToInt16Base64(data, ctx.sampleRate)
      this.ws.send(
        JSON.stringify({
          realtimeInput: {
            audio: {
              mimeType: 'audio/pcm;rate=16000',
              data: b64,
            },
          },
        }),
      )
    }

    source.connect(processor)
    processor.connect(ctx.destination)
  }

  private playPcmChunk(b64: string): void {
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    if (!AudioCtx) return
    if (!this.playbackCtx) {
      this.playbackCtx = new AudioCtx({ sampleRate: 24000 })
      this.nextPlayTime = this.playbackCtx.currentTime
    }
    const ctx = this.playbackCtx
    const samples = base64Pcm24kToFloat32(b64)
    if (samples.length === 0) return

    let sumSq = 0
    for (let i = 0; i < samples.length; i += 1) {
      sumSq += samples[i]! * samples[i]!
    }
    const rms = Math.min(1, Math.sqrt(sumSq / samples.length) * 3.8)

    const buf = ctx.createBuffer(1, samples.length, 24000)
    buf.getChannelData(0).set(samples)
    const src = ctx.createBufferSource()
    src.buffer = buf
    src.connect(ctx.destination)

    const startAt = Math.max(ctx.currentTime + 0.01, this.nextPlayTime)
    this.nextPlayTime = startAt + buf.duration
    this.activeSources.add(src)
    this.emit({
      outputLevel: rms,
      phase: this.state.muted ? 'muted' : 'speaking',
    })

    src.onended = () => {
      this.activeSources.delete(src)
      if (this.activeSources.size === 0 && this.state.phase === 'speaking') {
        this.emit({
          outputLevel: 0,
          phase: this.state.muted ? 'muted' : this.isExecutingTask ? 'executing' : 'listening',
        })
      }
    }
    src.start(startAt)
  }

  private startCountdownTimer(): void {
    if (this.countdownTimer) return
    this.countdownTimer = setInterval(() => {
      const next = Math.max(0, this.state.remainingSec - 1)
      this.emit({ remainingSec: next })
      if (next <= 0) {
        void this.stop()
      }
    }, 1000)
  }

  private cleanupAudioOnly(): void {
    if (this.countdownTimer) {
      clearInterval(this.countdownTimer)
      this.countdownTimer = null
    }
    this.interruptPlayback()
    try {
      this.processor?.disconnect()
    } catch {
      /* ignore */
    }
    this.processor = null
    if (this.captureCtx) {
      void this.captureCtx.close().catch(() => undefined)
      this.captureCtx = null
    }
    if (this.playbackCtx) {
      void this.playbackCtx.close().catch(() => undefined)
      this.playbackCtx = null
    }
    if (this.stream) {
      for (const track of this.stream.getTracks()) {
        track.stop()
      }
      this.stream = null
    }
  }

  async stop(): Promise<void> {
    this.closedByUser = true
    const endedSessionId = this.state.sessionId
    try {
      this.ws?.close(1000, 'user_ended')
    } catch {
      /* ignore */
    }
    this.ws = null
    this.resumptionHandle = null
    this.cleanupAudioOnly()
    this.emit({
      phase: 'idle',
      muted: false,
      inputLevel: 0,
      outputLevel: 0,
      inputTranscript: '',
      outputTranscript: '',
      sessionId: null,
      error: null,
    })

    if (endedSessionId) {
      await fetch(`/api/devuse/voice-token?sessionId=${encodeURIComponent(endedSessionId)}`, {
        method: 'DELETE',
      }).catch(() => undefined)
    }
  }
}

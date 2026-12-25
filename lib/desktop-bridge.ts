export const DEVUSE_SUPPORTED_API_VERSION = 1

export interface DevuseTaskView {
  id: string
  label: string
  tool: string
}

export interface DevuseStepOutcomeView {
  launched: boolean
  foreground: boolean
  ready: boolean
  fallback?: string
  reason?: string
}

export type DevuseEngineEvent =
  | { type: 'arming'; id: string; remainingMs: number }
  | { type: 'plan'; id: string; tasks: DevuseTaskView[] }
  | {
      type: 'step_started' | 'step_progress' | 'step_done' | 'step_failed'
      id: string
      taskId: string
      label: string
      stepIndex: number
      totalSteps: number
      elapsedMs: number
      strategy?: string
      outcome?: DevuseStepOutcomeView
    }
  | { type: 'question'; id: string; text: string; options: string[] }
  | { type: 'needs_confirmation'; id: string; action: string; risk: 'low' | 'high' }
  | { type: 'describe_result'; id: string; text: string; thumbnailDataUrl?: string }
  | { type: 'lifecycle'; id: string; state: string; detail?: string }
  | { type: 'result'; id: string; ok: boolean; summary: string }

export interface DevuseDesktopBridge {
  apiVersion: number
  isAvailable: boolean
  submit(payload: { id: string; sessionId: string; text: string }): Promise<{ accepted: boolean }>
  onEvent(cb: (event: DevuseEngineEvent) => void): () => void
  answer(id: string, value: string): Promise<{ ok: boolean }>
  confirm(id: string, approved: boolean): Promise<{ ok: boolean }>
  stop(id?: string): Promise<{ ok: boolean }>
  openSettings?(): Promise<{ ok: boolean }>
}

/** Typed access to the Electron preload bridge. Safe to import on the web (everything no-ops). */
export interface DesktopBridge {
  isDesktop: true
  getInfo(): Promise<{ isDesktop: true; version: string; platform: string; serverUrl: string }>
  startBrowserSignIn(next?: string): Promise<void>
  openExternal(url: string): Promise<void>
  notify(payload: { title: string; body: string; route?: string }): Promise<void>
  getAutoLaunch(): Promise<boolean>
  setAutoLaunch(enabled: boolean): Promise<void>
  checkForUpdates(): Promise<void>
  devuse?: DevuseDesktopBridge
}

declare global {
  interface Window {
    desktop?: DesktopBridge
  }
}

export function getDesktop(): DesktopBridge | undefined {
  return typeof window === 'undefined' ? undefined : window.desktop
}

export function isDesktopApp(): boolean {
  return Boolean(getDesktop())
}

export async function openInDefaultBrowser(url: string): Promise<boolean> {
  const d = getDesktop()
  if (!d) return false
  await d.openExternal(url)
  return true
}

export async function sendDesktopNotification(title: string, body: string, route?: string) {
  await getDesktop()?.notify({ title, body, route })
}

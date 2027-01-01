import { contextBridge, ipcRenderer } from 'electron'
import type { CursorOverlayPayload } from './devuse-cursor-model'

export type { CursorOverlayPayload, CursorVisualState } from './devuse-cursor-model'

contextBridge.exposeInMainWorld('devuseCursor', {
  onUpdate: (listener: (payload: CursorOverlayPayload) => void) => {
    const wrapped = (_event: Electron.IpcRendererEvent, payload: CursorOverlayPayload) => {
      listener(payload)
    }
    ipcRenderer.on('cursor:update', wrapped)
    return () => ipcRenderer.removeListener('cursor:update', wrapped)
  },
})

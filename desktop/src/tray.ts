import { app, Menu, nativeImage, Tray } from 'electron'
import path from 'node:path'

export interface TrayActions {
  show(): void
  openQuickChat(): void
  openDevuseSettings(): void
  runCursorDemo(): void
  restoreMouseCursor(): void
  navigate(path: string): void
  checkForUpdates(): void
  quit(): void
}

export function createTray(actions: TrayActions): Tray {
  const icon = nativeImage.createFromPath(path.join(__dirname, '..', 'build', 'tray.png'))
  const tray = new Tray(icon.isEmpty() ? nativeImage.createEmpty() : icon.resize({ width: 16, height: 16 }))
  tray.setToolTip('Agentication')

  const build = () =>
    Menu.buildFromTemplate([
      { label: 'Devuse Quick Chat (Ctrl+Shift+U)', click: () => actions.openQuickChat() },
      { label: 'Cursor demo', click: () => actions.runCursorDemo() },
      { label: 'Restore my mouse cursor', click: () => actions.restoreMouseCursor() },
      { label: 'Devuse Settings (Chrome & Projects)', click: () => actions.openDevuseSettings() },
      { label: 'Open Agentication', click: () => actions.show() },
      { type: 'separator' },
      { label: 'Dashboard', click: () => actions.navigate('/dashboard') },
      { label: 'Messages', click: () => actions.navigate('/dashboard/messages') },
      { label: 'Integrations', click: () => actions.navigate('/dashboard/integrations') },
      { type: 'separator' },
      { label: 'Check for Updates', click: () => actions.checkForUpdates() },
      {
        label: 'Launch at Startup',
        type: 'checkbox',
        checked: app.getLoginItemSettings().openAtLogin,
        click: (item) => {
          app.setLoginItemSettings({ openAtLogin: item.checked })
          tray.setContextMenu(build())
        },
      },
      { type: 'separator' },
      { label: 'Quit Agentication', click: () => actions.quit() },
    ])

  tray.setContextMenu(build())
  tray.on('click', () => actions.show())
  tray.on('double-click', () => actions.show())
  return tray
}

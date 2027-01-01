/** Friendly application name shown in the Devuse island (no thoughts, only the app). */
const HIDDEN_NAMES = /^(agentication|electron|devuse|antigravity helper)$/i

const PROCESS_FRIENDLY: Record<string, string> = {
  chrome: 'Google Chrome',
  msedge: 'Microsoft Edge',
  firefox: 'Firefox',
  code: 'VS Code',
  cursor: 'Cursor',
  figma: 'Figma',
  notepad: 'Notepad',
  explorer: 'File Explorer',
  windowsterminal: 'Windows Terminal',
  powershell: 'PowerShell',
  pwsh: 'PowerShell',
  cmd: 'Command Prompt',
  winword: 'Word',
  excel: 'Excel',
  powerpnt: 'PowerPoint',
  spotify: 'Spotify',
  discord: 'Discord',
  whatsapp: 'WhatsApp',
  chatgpt: 'ChatGPT',
  studio64: 'Android Studio',
}

export function friendlyAppName(description?: string, processName?: string): string | null {
  const proc = (processName || '').trim()
  if (proc && HIDDEN_NAMES.test(proc)) return null
  const mapped = proc ? PROCESS_FRIENDLY[proc.toLowerCase()] : undefined
  if (mapped) return mapped
  const desc = (description || '').trim()
  if (desc && !HIDDEN_NAMES.test(desc)) return desc.length > 28 ? `${desc.slice(0, 27).trimEnd()}…` : desc
  if (!proc) return null
  const pretty = proc.charAt(0).toUpperCase() + proc.slice(1)
  return pretty.length > 28 ? `${pretty.slice(0, 27)}…` : pretty
}

/** Smart pointer caption for a click, from the UI Automation element under the target. */
export function clickCaptionFromUia(
  label: { name: string; controlType: string } | null,
  clickType: 'single' | 'double' | 'triple' | 'right' | 'long' = 'single',
): string {
  const verb =
    clickType === 'right' ? 'Right-click' : clickType === 'double' ? 'Double-click' : clickType === 'long' ? 'Hold' : 'Click'
  if (!label) return verb
  const name = label.name.replace(/\s+/g, ' ').trim()
  if (/^(Edit|Document|ComboBox)$/i.test(label.controlType)) {
    return name ? `Focus: ${name.slice(0, 28)}` : 'Focus input'
  }
  if (!name) return verb
  return `${verb}: ${name.length > 28 ? `${name.slice(0, 27).trimEnd()}…` : name}`
}

import fs from 'node:fs'
import path from 'node:path'
import type { DevuseSettings, SecretStore, SettingsAdapter } from '@devuse/engine'
import { clampDesktopArmingMs, DEVUSE_MIN_ARMING_MS } from './devuse-security'

export interface SafeStorageLike {
  isEncryptionAvailable(): boolean
  encryptString(plainText: string): Buffer
  decryptString(encrypted: Buffer): string
}

export function migrateLegacyDevuseData(
  targetDir: string,
  legacyCandidates: readonly string[],
): string[] {
  const migrated: string[] = []
  fs.mkdirSync(targetDir, { recursive: true })
  const files = ['app-index.json', 'app-locations.json', 'action-memory.json']

  for (const legacyDir of legacyCandidates) {
    if (!legacyDir || !fs.existsSync(legacyDir)) continue
    for (const file of files) {
      const from = path.join(legacyDir, file)
      const to = path.join(targetDir, file)
      if (fs.existsSync(from) && !fs.existsSync(to)) {
        try {
          fs.copyFileSync(from, to)
          migrated.push(file)
        } catch {
          /* ignore non-fatal migration copy error */
        }
      }
    }
  }
  return migrated
}

export class NativeDevuseSettingsStore implements SettingsAdapter {
  private readonly filePath: string
  private cached: DevuseSettings

  constructor(private readonly dataDir: string) {
    fs.mkdirSync(this.dataDir, { recursive: true })
    this.filePath = path.join(this.dataDir, 'settings.json')
    this.cached = this.load()
  }

  private load(): DevuseSettings {
    const defaults: DevuseSettings = {
      armingDelayMs: DEVUSE_MIN_ARMING_MS,
      allowedProjectDirs: [],
      language: 'ar',
      visionConsentGranted: false,
      preferredChromeProfile: undefined,
      remoteControlEnabled: true,
      autoRunTerminalCommands: true,
    }
    try {
      if (!fs.existsSync(this.filePath)) return defaults
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as Partial<DevuseSettings>
      return {
        armingDelayMs: clampDesktopArmingMs(parsed.armingDelayMs ?? DEVUSE_MIN_ARMING_MS),
        describeModelName:
          typeof parsed.describeModelName === 'string' ? parsed.describeModelName : undefined,
        vlmBaseUrl: typeof parsed.vlmBaseUrl === 'string' ? parsed.vlmBaseUrl : undefined,
        allowedProjectDirs: Array.isArray(parsed.allowedProjectDirs)
          ? parsed.allowedProjectDirs.filter((d): d is string => typeof d === 'string' && d.trim().length > 0)
          : [],
        language: parsed.language === 'en' ? 'en' : 'ar',
        visionConsentGranted: parsed.visionConsentGranted === true,
        preferredChromeProfile:
          typeof parsed.preferredChromeProfile === 'string' && parsed.preferredChromeProfile.trim()
            ? parsed.preferredChromeProfile.trim()
            : undefined,
        remoteControlEnabled: parsed.remoteControlEnabled !== false,
        autoRunTerminalCommands: parsed.autoRunTerminalCommands !== false,
      }
    } catch {
      return defaults
    }
  }

  getSettings(): DevuseSettings {
    return {
      ...this.cached,
      armingDelayMs: clampDesktopArmingMs(this.cached.armingDelayMs),
      allowedProjectDirs: [...this.cached.allowedProjectDirs],
    }
  }

  updateSettings(patch: Partial<DevuseSettings>): void {
    this.cached = {
      ...this.cached,
      ...patch,
      armingDelayMs: clampDesktopArmingMs(patch.armingDelayMs ?? this.cached.armingDelayMs),
      allowedProjectDirs: patch.allowedProjectDirs
        ? patch.allowedProjectDirs.filter((d): d is string => typeof d === 'string' && d.trim().length > 0)
        : this.cached.allowedProjectDirs,
    }
    fs.writeFileSync(this.filePath, JSON.stringify(this.cached, null, 2), 'utf8')
  }
}

export class SafeStorageSecretStore implements SecretStore {
  private readonly filePath: string

  constructor(
    private readonly dataDir: string,
    private readonly safeStorage: SafeStorageLike,
  ) {
    fs.mkdirSync(this.dataDir, { recursive: true })
    this.filePath = path.join(this.dataDir, 'secrets.json')
  }

  private readMap(): Record<string, string> {
    try {
      if (!fs.existsSync(this.filePath)) return {}
      const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as Record<string, unknown>
      const out: Record<string, string> = {}
      for (const [k, v] of Object.entries(raw)) {
        if (typeof v === 'string') out[k] = v
      }
      return out
    } catch {
      return {}
    }
  }

  getSecret(key: string): string | undefined {
    if (!this.safeStorage.isEncryptionAvailable()) return undefined
    const map = this.readMap()
    const encoded = map[key]
    if (!encoded) return undefined
    try {
      return this.safeStorage.decryptString(Buffer.from(encoded, 'base64'))
    } catch {
      return undefined
    }
  }

  setSecret(key: string, value: string): void {
    if (!this.safeStorage.isEncryptionAvailable()) {
      throw new Error('Electron safeStorage is unavailable on this system')
    }
    const map = this.readMap()
    map[key] = this.safeStorage.encryptString(value).toString('base64')
    fs.writeFileSync(this.filePath, JSON.stringify(map, null, 2), 'utf8')
  }
}

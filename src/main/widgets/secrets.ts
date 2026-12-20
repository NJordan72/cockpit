// cockpit.secrets: values encrypted with Electron's safeStorage (the key lives
// in the macOS Keychain), one file per widget and name under
// ~/.cockpit/secrets/<widget id>/<name>.bin. Widgets only ever see secrets
// they declare, and each widget has its own namespace.
import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { safeStorage } from 'electron'
import { WidgetCallError } from './errors'

export const MAX_SECRET_LENGTH = 64 * 1024

export interface SecretCrypto {
  isAsyncEncryptionAvailable(): Promise<boolean>
  encryptStringAsync(plainText: string): Promise<Buffer>
  decryptStringAsync(encrypted: Buffer): Promise<{ result: string; shouldReEncrypt: boolean }>
}

export class SecretStore {
  constructor(
    readonly dir: string,
    private readonly crypto: SecretCrypto = safeStorage
  ) {}

  async get(widgetId: string, name: string): Promise<string | null> {
    let blob: Buffer
    try {
      blob = await fs.readFile(this.file(widgetId, name))
    } catch {
      return null
    }
    await this.ensureAvailable()
    let decrypted: { result: string; shouldReEncrypt: boolean }
    try {
      decrypted = await this.crypto.decryptStringAsync(blob)
    } catch (err) {
      // Encrypted with a key we no longer have (the Keychain item was reset).
      // Treat it as missing so the user is asked again.
      console.warn(`secret ${widgetId}/${name} could not be decrypted:`, err)
      return null
    }
    if (decrypted.shouldReEncrypt) {
      try {
        await this.set(widgetId, name, decrypted.result)
      } catch (err) {
        console.warn(`secret ${widgetId}/${name} could not be re-encrypted:`, err)
      }
    }
    return decrypted.result
  }

  async set(widgetId: string, name: string, value: string): Promise<void> {
    await this.ensureAvailable()
    const blob = await this.crypto.encryptStringAsync(value)
    const dir = path.join(this.dir, widgetId)
    await fs.mkdir(dir, { recursive: true, mode: 0o700 })
    const file = this.file(widgetId, name)
    // Unique, so two writes of the same secret can't rename each other's file away.
    const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`
    try {
      await fs.writeFile(tmp, blob, { mode: 0o600 })
      await fs.rename(tmp, file)
    } catch (err) {
      await fs.rm(tmp, { force: true }).catch(() => undefined)
      throw err
    }
  }

  async delete(widgetId: string, name: string): Promise<void> {
    await fs.rm(this.file(widgetId, name), { force: true })
  }

  private file(widgetId: string, name: string): string {
    // Both are validated against strict patterns before they get here.
    return path.join(this.dir, widgetId, `${name}.bin`)
  }

  private async ensureAvailable(): Promise<void> {
    if (!(await this.crypto.isAsyncEncryptionAvailable())) {
      throw new WidgetCallError(
        'unavailable',
        'secret storage is unavailable (safeStorage could not reach the Keychain)'
      )
    }
  }
}

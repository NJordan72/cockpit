import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { SecretStore, type SecretCrypto } from './secrets'

interface FakeCryptoState {
  available: boolean
  shouldReEncrypt: boolean
  failDecrypt: boolean
  availabilityChecks: number
  encryptCalls: string[]
  keyVersion: number
}

function makeCrypto(): { crypto: SecretCrypto; state: FakeCryptoState } {
  const state: FakeCryptoState = {
    available: true,
    shouldReEncrypt: false,
    failDecrypt: false,
    availabilityChecks: 0,
    encryptCalls: [],
    keyVersion: 1
  }
  const crypto: SecretCrypto = {
    isAsyncEncryptionAvailable: () => {
      state.availabilityChecks++
      return Promise.resolve(state.available)
    },
    encryptStringAsync: (plainText) => {
      state.encryptCalls.push(plainText)
      return Promise.resolve(Buffer.from(`v${state.keyVersion}:${plainText}`, 'utf8'))
    },
    decryptStringAsync: (blob) => {
      if (state.failDecrypt) return Promise.reject(new Error('keychain item missing'))
      const text = blob.toString('utf8')
      const idx = text.indexOf(':')
      if (idx < 0) return Promise.reject(new Error('corrupt ciphertext'))
      return Promise.resolve({
        result: text.slice(idx + 1),
        shouldReEncrypt: state.shouldReEncrypt
      })
    }
  }
  return { crypto, state }
}

let dir: string

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-secrets-'))
})

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('SecretStore', () => {
  it('returns null for a missing secret without checking encryption availability', async () => {
    const { crypto, state } = makeCrypto()
    state.available = false
    const store = new SecretStore(dir, crypto)
    expect(await store.get('hello', 'token')).toBeNull()
    expect(state.availabilityChecks).toBe(0)
  })

  it('encrypts and writes secrets atomically with strict permissions', async () => {
    const { crypto } = makeCrypto()
    const store = new SecretStore(dir, crypto)
    await store.set('hello', 'token', 's3cr3t')

    const widgetDir = path.join(dir, 'hello')
    const secretFile = path.join(widgetDir, 'token.bin')
    expect(fs.statSync(widgetDir).mode & 0o777).toBe(0o700)
    expect(fs.statSync(secretFile).mode & 0o777).toBe(0o600)
    expect(fs.readdirSync(widgetDir)).toEqual(['token.bin'])
    expect(fs.readFileSync(secretFile, 'utf8')).toBe('v1:s3cr3t')
    expect(await store.get('hello', 'token')).toBe('s3cr3t')
  })

  it('re-encrypts on disk when decryptStringAsync sets shouldReEncrypt', async () => {
    const { crypto, state } = makeCrypto()
    const store = new SecretStore(dir, crypto)
    await store.set('hello', 'token', 'rotate-me')

    state.keyVersion = 2
    state.shouldReEncrypt = true
    expect(await store.get('hello', 'token')).toBe('rotate-me')
    expect(state.encryptCalls).toEqual(['rotate-me', 'rotate-me'])
    expect(fs.readFileSync(path.join(dir, 'hello', 'token.bin'), 'utf8')).toBe('v2:rotate-me')
  })

  it('still returns the decrypted value if re-encryption write fails', async () => {
    const { crypto, state } = makeCrypto()
    const store = new SecretStore(dir, crypto)
    await store.set('hello', 'token', 'keep-me')

    state.shouldReEncrypt = true
    const renameSpy = spyOn(fsp, 'rename').mockImplementation(() =>
      Promise.reject(new Error('EROFS'))
    )
    const warnSpy = spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      expect(await store.get('hello', 'token')).toBe('keep-me')
      expect(warnSpy).toHaveBeenCalledTimes(1)
    } finally {
      renameSpy.mockRestore()
      warnSpy.mockRestore()
    }
    expect(fs.readdirSync(path.join(dir, 'hello')).filter((f) => f.endsWith('.tmp'))).toEqual([])
  })

  it('treats undecryptable secrets as missing (Keychain reset fallback)', async () => {
    const { crypto, state } = makeCrypto()
    const store = new SecretStore(dir, crypto)
    await store.set('hello', 'token', 'old-secret')

    state.failDecrypt = true
    const warnSpy = spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      expect(await store.get('hello', 'token')).toBeNull()
      expect(warnSpy).toHaveBeenCalledTimes(1)
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('throws unavailable when safeStorage cannot reach the Keychain', async () => {
    const { crypto, state } = makeCrypto()
    const store = new SecretStore(dir, crypto)
    await store.set('hello', 'token', 'saved')

    state.available = false
    await expect(store.set('hello', 'token', 'next')).rejects.toMatchObject({
      code: 'unavailable'
    })
    await expect(store.get('hello', 'token')).rejects.toMatchObject({ code: 'unavailable' })
  })

  it('deletes existing secrets and ignores missing ones', async () => {
    const { crypto } = makeCrypto()
    const store = new SecretStore(dir, crypto)
    await store.set('hello', 'token', 'bye')
    await store.delete('hello', 'token')
    expect(await store.get('hello', 'token')).toBeNull()
    await store.delete('hello', 'never-existed')
  })

  it('supports concurrent writes without temp-file collisions and cleans up on failure', async () => {
    const { crypto } = makeCrypto()
    const store = new SecretStore(dir, crypto)
    await Promise.all([
      store.set('hello', 'token', 'first'),
      store.set('hello', 'token', 'second'),
      store.set('hello', 'token', 'third')
    ])
    const value = await store.get('hello', 'token')
    expect(['first', 'second', 'third']).toContain(value ?? '')
    expect(fs.readdirSync(path.join(dir, 'hello'))).toEqual(['token.bin'])

    const renameSpy = spyOn(fsp, 'rename').mockImplementation(() =>
      Promise.reject(new Error('EXDEV'))
    )
    let failed: unknown
    try {
      await store.set('hello', 'token', 'fourth')
    } catch (err) {
      failed = err
    } finally {
      renameSpy.mockRestore()
    }
    expect(failed).toBeInstanceOf(Error)
    expect((failed as Error).message).toBe('EXDEV')
    expect(fs.readdirSync(path.join(dir, 'hello')).filter((f) => f.endsWith('.tmp'))).toEqual([])
  })
})

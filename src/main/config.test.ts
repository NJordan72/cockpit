import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, spyOn, vi } from 'bun:test'
import { ConfigStore } from './config'

let tmp: string
let prevHome: string | undefined

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ck-config-')))
  prevHome = process.env.COCKPIT_HOME
  process.env.COCKPIT_HOME = tmp
})

afterEach(() => {
  if (prevHome === undefined) delete process.env.COCKPIT_HOME
  else process.env.COCKPIT_HOME = prevHome
  fs.rmSync(tmp, { recursive: true, force: true })
})

describe('ConfigStore.saveSettings', () => {
  it('validates and writes settings patches atomically to config.json', () => {
    const store = new ConfigStore(() => undefined)
    const saved = store.saveSettings({
      editor: 'cursor',
      projectsDir: '~/src',
      terminal: { fontSize: 16 },
      tasks: { '~/src/app': { setup: 'pnpm install', copy: ['.env'] } },
      keybindings: { openSettings: 'Cmd+Shift+,' }
    })
    expect(saved.editor).toBe('cursor')
    expect(saved.projectsDir).toBe('~/src')
    expect(saved.terminal.fontSize).toBe(16)
    expect(saved.tasks).toEqual({ '~/src/app': { setup: 'pnpm install', copy: ['.env'] } })
    expect(saved.keybindings.openSettings).toBe('Cmd+Shift+,')

    const onDisk = JSON.parse(fs.readFileSync(path.join(tmp, 'config.json'), 'utf8')) as {
      editor: string | null
      projectsDir: string
      tasks: Record<string, { setup?: string; copy: string[] }>
    }
    expect(onDisk.editor).toBe('cursor')
    expect(onDisk.projectsDir).toBe('~/src')
    expect(onDisk.tasks).toEqual({ '~/src/app': { setup: 'pnpm install', copy: ['.env'] } })
  })

  it('writes via unique 0o600 temp files and cleans up temp file on rename failure', () => {
    const store = new ConfigStore(() => undefined)
    const writtenPaths: string[] = []
    const realWrite = fs.writeFileSync.bind(fs)
    const writeSpy = spyOn(fs, 'writeFileSync').mockImplementation(
      (
        p: fs.PathOrFileDescriptor,
        data: string | NodeJS.ArrayBufferView,
        opts?: fs.WriteFileOptions
      ) => {
        writtenPaths.push(String(p))
        realWrite(p, data, opts)
      }
    )

    try {
      store.saveSettings({ editor: 'cursor' })
      store.saveSettings({ editor: 'code' })
    } finally {
      writeSpy.mockRestore()
    }

    expect(writtenPaths).toHaveLength(2)
    expect(writtenPaths[0]).not.toBe(writtenPaths[1])
    for (const p of writtenPaths) {
      expect(p).not.toBe(path.join(tmp, 'config.json.tmp'))
      expect(p).toContain(`config.json.${process.pid}.`)
      expect(p.endsWith('.tmp')).toBe(true)
    }
    const mode = fs.statSync(path.join(tmp, 'config.json')).mode & 0o777
    expect(mode).toBe(0o600)
    expect(fs.readdirSync(tmp).filter((f) => f.endsWith('.tmp'))).toEqual([])

    const renameSpy = spyOn(fs, 'renameSync').mockImplementation(() => {
      throw new Error('EACCES')
    })
    try {
      expect(() => store.saveSettings({ editor: 'zed' })).toThrow('EACCES')
    } finally {
      renameSpy.mockRestore()
    }
    expect(fs.readdirSync(tmp).filter((f) => f.endsWith('.tmp'))).toEqual([])
    const persisted = JSON.parse(fs.readFileSync(path.join(tmp, 'config.json'), 'utf8')) as {
      editor: string | null
    }
    expect(persisted.editor).toBe('code')
  })

  it('handles fs.watch error events safely and recovers on next write', () => {
    const store = new ConfigStore(() => undefined)
    const watchers: (EventEmitter & { close: ReturnType<typeof vi.fn> })[] = []
    const watchSpy = spyOn(fs, 'watch').mockImplementation(() => {
      const w = Object.assign(new EventEmitter(), { close: vi.fn() })
      watchers.push(w)
      return w as unknown as fs.FSWatcher
    })
    const warnSpy = spyOn(console, 'warn').mockImplementation(() => undefined)

    try {
      store.watch()
      expect(watchers).toHaveLength(1)
      expect(() => watchers[0]?.emit('error', new Error('EIO'))).not.toThrow()
      expect(watchers[0]?.close).toHaveBeenCalledTimes(1)
      store.saveSettings({ editor: 'zed' })
      expect(watchers).toHaveLength(2)
      store.close()
      expect(watchers[1]?.close).toHaveBeenCalledTimes(1)
    } finally {
      watchSpy.mockRestore()
      warnSpy.mockRestore()
    }
  })
})

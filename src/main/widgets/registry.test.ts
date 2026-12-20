import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, spyOn, vi } from 'bun:test'
import type { WidgetInfo } from '@shared/widgets'
import { WidgetRegistry } from './registry'

let tmp: string
let widgetsDir: string
let changes: WidgetInfo[][]
let registry: WidgetRegistry

function makeWidget(dir: string, id: string, extra: Record<string, unknown> = {}): void {
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'widget.json'), JSON.stringify({ id, name: id, ...extra }))
  fs.writeFileSync(path.join(dir, 'index.html'), '<p>hi</p>')
}

// FSEvents can drop changes made in the first moments after a watch starts.
const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 300))

const waitFor = async (cond: () => boolean): Promise<void> => {
  for (let i = 0; i < 100 && !cond(); i++) await new Promise((r) => setTimeout(r, 20))
}

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-registry-')))
  widgetsDir = path.join(tmp, 'widgets')
  fs.mkdirSync(widgetsDir)
  changes = []
  registry = new WidgetRegistry(widgetsDir, (list) => changes.push(list))
})

afterEach(() => {
  registry.close()
  fs.rmSync(tmp, { recursive: true, force: true })
})

describe('WidgetRegistry', () => {
  it('loads folders and follows symlinks to them', () => {
    makeWidget(path.join(widgetsDir, 'plain'), 'plain')
    makeWidget(path.join(tmp, 'repo', 'linked'), 'linked')
    fs.symlinkSync(path.join(tmp, 'repo', 'linked'), path.join(widgetsDir, 'linked'))
    fs.writeFileSync(path.join(widgetsDir, 'README.md'), 'not a widget')
    registry.start()
    const list = registry.list()
    expect(list.map((w) => [w.id, w.error])).toEqual([
      ['linked', null],
      ['plain', null]
    ])
    expect(registry.get('linked')?.root).toBe(path.join(tmp, 'repo', 'linked'))
  })

  it('explains why a widget could not load', () => {
    makeWidget(path.join(widgetsDir, 'wrong-id'), 'other-id')
    makeWidget(path.join(widgetsDir, 'no-entry'), 'no-entry', { entry: 'app.html' })
    fs.mkdirSync(path.join(widgetsDir, 'empty'), { recursive: true })
    fs.mkdirSync(path.join(widgetsDir, 'bad-json'), { recursive: true })
    fs.writeFileSync(path.join(widgetsDir, 'bad-json', 'widget.json'), '{')
    fs.symlinkSync(path.join(tmp, 'gone'), path.join(widgetsDir, 'dangling'))
    registry.start()
    const errors = Object.fromEntries(registry.list().map((w) => [w.id, w.error]))
    expect(errors['wrong-id']).toMatch(/folder is named "wrong-id"/)
    expect(errors['no-entry']).toMatch(/"app.html" not found/)
    expect(errors.empty).toMatch(/no widget.json/)
    expect(errors['bad-json']).toMatch(/not valid JSON/)
    expect(errors.dangling).toMatch(/broken symlink/)
    expect(registry.get('wrong-id')?.parsed).toBeNull()
  })

  it('bumps the revision when a file in a linked widget changes', async () => {
    const repo = path.join(tmp, 'repo', 'live')
    makeWidget(repo, 'live')
    fs.symlinkSync(repo, path.join(widgetsDir, 'live'))
    registry.start()
    expect(registry.get('live')?.info.revision).toBe(1)
    await settle()
    fs.writeFileSync(path.join(repo, 'index.html'), '<p>changed</p>')
    await waitFor(() => changes.length > 0)
    expect(registry.get('live')?.info.revision).toBe(2)
  })

  it('notices widgets being added and removed', async () => {
    registry.start()
    await settle()
    makeWidget(path.join(widgetsDir, 'late'), 'late')
    await waitFor(() => registry.list().length === 1)
    expect(registry.list()[0]?.id).toBe('late')
    // Finding "late" starts a watch on its folder, which restarts the FSEvents
    // stream that every watch shares, so a removal right away can be missed.
    await settle()
    fs.rmSync(path.join(widgetsDir, 'late'), { recursive: true })
    await waitFor(() => registry.list().length === 0)
    expect(registry.list()).toEqual([])
  })

  it('handles fs.watch error events on root and widget folder watchers without crashing', () => {
    makeWidget(path.join(widgetsDir, 'demo'), 'demo')
    const watchers: (EventEmitter & { close: ReturnType<typeof vi.fn> })[] = []
    const watchSpy = spyOn(fs, 'watch').mockImplementation(() => {
      const w = Object.assign(new EventEmitter(), { close: vi.fn() })
      watchers.push(w)
      return w as unknown as fs.FSWatcher
    })
    const warnSpy = spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      registry.start()
      // One watcher for the widget folder and one for the widgets root dir.
      expect(watchers).toHaveLength(2)
      for (const w of watchers) {
        expect(() => w.emit('error', new Error('ENOENT: watched dir removed'))).not.toThrow()
        expect(w.close).toHaveBeenCalledTimes(1)
      }
      expect(warnSpy).toHaveBeenCalledTimes(2)
    } finally {
      watchSpy.mockRestore()
      warnSpy.mockRestore()
    }
  })

  it('survives fs.watch throwing synchronously on start', () => {
    makeWidget(path.join(widgetsDir, 'demo'), 'demo')
    const watchSpy = spyOn(fs, 'watch').mockImplementation(() => {
      throw new Error('EMFILE')
    })
    const warnSpy = spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      expect(() => registry.start()).not.toThrow()
      expect(registry.list().map((w) => w.id)).toEqual(['demo'])
    } finally {
      watchSpy.mockRestore()
      warnSpy.mockRestore()
    }
  })

  it('handles realpathSync TOCTOU races when a widget folder vanishes during scan', () => {
    makeWidget(path.join(widgetsDir, 'vanished'), 'vanished')
    const repo = path.join(tmp, 'repo', 'linked')
    makeWidget(repo, 'linked')
    fs.symlinkSync(repo, path.join(widgetsDir, 'linked'))

    const real = fs.realpathSync.bind(fs)
    const realpathSpy = spyOn(fs, 'realpathSync').mockImplementation(((
      p: fs.PathLike,
      opts?: fs.EncodingOption
    ) => {
      const target = String(p)
      if (target.endsWith(`${path.sep}vanished`) || target.endsWith(`${path.sep}linked`)) {
        const err = new Error('ENOENT') as NodeJS.ErrnoException
        err.code = 'ENOENT'
        throw err
      }
      return real(p, opts)
    }) as typeof fs.realpathSync)

    try {
      expect(() => registry.start()).not.toThrow()
      expect(registry.get('vanished')).toBeUndefined()
      expect(registry.get('linked')?.info.error).toMatch(/broken symlink/)
    } finally {
      realpathSpy.mockRestore()
    }
  })

  it('supports explicit rescan() to pick up added, fixed, updated, and removed widgets', () => {
    fs.mkdirSync(path.join(widgetsDir, 'broken'), { recursive: true })
    fs.writeFileSync(path.join(widgetsDir, 'broken', 'widget.json'), '{bad json')
    registry.start()
    expect(registry.list()).toHaveLength(1)
    expect(registry.list()[0]?.error).toMatch(/not valid JSON/)
    expect(changes).toHaveLength(0)

    // No changes on disk -> returns false and does not notify.
    expect(registry.rescan(true)).toBe(false)
    expect(changes).toHaveLength(0)

    // Fix broken widget and add a second widget.
    makeWidget(path.join(widgetsDir, 'broken'), 'broken')
    makeWidget(path.join(widgetsDir, 'added'), 'added')
    expect(registry.rescan(true)).toBe(true)
    expect(changes).toHaveLength(1)
    expect(registry.loaded().map((w) => [w.info.id, w.info.error])).toEqual([
      ['added', null],
      ['broken', null]
    ])

    // Editing a valid widget's manifest bumps its revision.
    const revBefore = registry.get('added')?.info.revision ?? 0
    makeWidget(path.join(widgetsDir, 'added'), 'added', { name: 'Added Renamed' })
    expect(registry.rescan(true)).toBe(true)
    expect(registry.get('added')?.info.revision).toBe(revBefore + 1)

    // Removing a widget drops it cleanly.
    fs.rmSync(path.join(widgetsDir, 'broken'), { recursive: true })
    expect(registry.rescan(false)).toBe(true)
    expect(registry.list().map((w) => w.id)).toEqual(['added'])
    expect(changes).toHaveLength(2)
  })
})

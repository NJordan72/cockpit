import { describe, expect, it } from 'bun:test'
import { moveSelection } from '@shared/config'
import type { DirEntry } from '@shared/ipc'
import { buildLauncherItems } from './Launcher'

const dirs: DirEntry[] = [
  { path: '~/dev/cockpit', name: 'cockpit', mtimeMs: 100, usedMs: 200, usedPresetId: 'claude' },
  { path: '~/dev/api', name: 'api', mtimeMs: 50, usedMs: 0, usedPresetId: null }
]

describe('buildLauncherItems', () => {
  it('preserves local directory items so remote presets keep #74 local-dir rsync behavior', () => {
    expect(buildLauncherItems('', dirs)).toEqual([
      { path: '~/dev/cockpit', label: 'cockpit' },
      { path: '~/dev/api', label: 'api' }
    ])
    expect(buildLauncherItems('~/dev/new-proj', dirs)[0]).toEqual({
      path: '~/dev/new-proj',
      label: 'new-proj',
      tag: 'path'
    })
  })

  it('offers direct remote host:dir targets when typed in Launcher', () => {
    expect(buildLauncherItems('devbox:~/dev/repo', dirs)[0]).toEqual({
      path: 'devbox:~/dev/repo',
      label: '~/dev/repo',
      tag: 'remote'
    })
    expect(buildLauncherItems('ubuntu@10.0.0.5:/srv/app', dirs)[0]).toEqual({
      path: 'ubuntu@10.0.0.5:/srv/app',
      label: '/srv/app',
      tag: 'remote'
    })
    // URLs are not treated as SSH remote targets.
    expect(buildLauncherItems('https://example.com', dirs)).toEqual([])
  })

  it('never clamps empty-list keyboard navigation to -1', () => {
    const empty = buildLauncherItems('no-match-anywhere', dirs)
    expect(empty).toEqual([])
    expect(moveSelection(0, 1, empty.length)).toBe(0)
    expect(moveSelection(0, -1, empty.length)).toBe(0)
  })
})

import { describe, expect, it } from 'bun:test'
import { moveSelection, rankSshHosts, resolveRemoteHost, type SshHostEntry } from '@shared/config'
import type { DirEntry } from '@shared/ipc'
import { buildPickerDirItems } from './Picker'

const dirs: DirEntry[] = [
  { path: '~/dev/cockpit', name: 'cockpit', mtimeMs: 100, usedMs: 200, usedPresetId: 'claude' },
  { path: '~/dev/api', name: 'api', mtimeMs: 50, usedMs: 0, usedPresetId: null }
]

describe('buildPickerDirItems', () => {
  it('keeps current and local directories for #74 local-dir rsync copy', () => {
    expect(buildPickerDirItems('', '~/dev/current', dirs)).toEqual([
      { key: '~/dev/current', label: 'current', detail: '~/dev/current', tag: 'current' },
      { key: '~/dev/cockpit', label: 'cockpit', detail: '~/dev/cockpit' },
      { key: '~/dev/api', label: 'api', detail: '~/dev/api' }
    ])
  })

  it('offers direct remote host:dir targets when typed in Picker', () => {
    expect(buildPickerDirItems('devbox:/srv/app', '~/dev/current', dirs)[0]).toEqual({
      key: 'devbox:/srv/app',
      label: '/srv/app',
      detail: 'devbox:/srv/app',
      tag: 'remote'
    })
    expect(buildPickerDirItems('https://github.com', '~/dev/current', dirs)).toEqual([])
  })

  it('keeps empty-list selection clamped at 0 and never -1', () => {
    const empty = buildPickerDirItems('zzzz-nothing', '~/dev/current', dirs)
    expect(empty).toEqual([])
    expect(moveSelection(0, 1, empty.length)).toBe(0)
    expect(moveSelection(0, -1, empty.length)).toBe(0)
  })

  it('prefers the highlighted SSH host option over raw filter text when navigating with arrows', () => {
    const hosts: SshHostEntry[] = [
      { alias: 'devbox', hostName: '10.0.0.10', user: 'nick' },
      { alias: 'dev-staging', hostName: '10.0.0.12', user: 'nick' }
    ]
    const options = rankSshHosts('dev', hosts)
    expect(options.map((o) => o.host)).toEqual(['devbox', 'dev-staging', 'dev'])
    expect(resolveRemoteHost('dev', options, 0)).toBe('devbox')
    expect(resolveRemoteHost('dev', options, moveSelection(0, 1, options.length))).toBe(
      'dev-staging'
    )
  })
})

import { describe, expect, it } from 'bun:test'
import { shell } from 'electron'
import { editorCommand, editorShell, openInEditor } from './editor'

describe('editor', () => {
  it('shell-quotes target paths safely in editorCommand', () => {
    expect(editorCommand('zed', '/tmp/My Project')).toBe("zed '/tmp/My Project'")
    expect(editorCommand('code -g', "/tmp/it's $(evil).ts")).toBe(
      "code -g '/tmp/it'\\''s $(evil).ts'"
    )
  })

  it('falls back to /bin/zsh when SHELL is missing or empty', () => {
    expect(editorShell({})).toBe('/bin/zsh')
    expect(editorShell({ SHELL: '' })).toBe('/bin/zsh')
    expect(editorShell({ SHELL: '   ' })).toBe('/bin/zsh')
    expect(editorShell({ SHELL: '/bin/bash' })).toBe('/bin/bash')
  })

  it('uses shell.openPath when no custom editor is configured', async () => {
    const mockShell = shell as { openPath?: (p: string) => Promise<string> }
    const prev = mockShell.openPath
    try {
      mockShell.openPath = () => Promise.resolve('')
      expect(await openInEditor(null, '/tmp/file.ts')).toBeNull()

      mockShell.openPath = () => Promise.resolve('No application found')
      expect(await openInEditor(null, '/tmp/file.ts')).toBe('No application found')
    } finally {
      if (prev === undefined) delete mockShell.openPath
      else mockShell.openPath = prev
    }
  })
})

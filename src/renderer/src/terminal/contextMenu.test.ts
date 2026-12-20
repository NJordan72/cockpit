import { describe, expect, it } from 'bun:test'
import type { MenuItem } from '@shared/ipc'
import { buildTerminalContextMenu } from './contextMenu'

const ids = (items: readonly MenuItem[]): string[] =>
  items.flatMap((i) => ('id' in i ? [i.id] : 'submenu' in i ? ['submenu:' + i.label] : []))

describe('buildTerminalContextMenu', () => {
  it('shows Paste, Find, Clear, Split, and Open in Editor even with no selection', () => {
    const items = buildTerminalContextMenu({
      selection: '',
      handoff: null,
      exited: false,
      canSplit: true,
      canOpenEditor: true
    })
    expect(ids(items)).toEqual(['paste', 'find', 'clear', 'splitRight', 'splitDown', 'openEditor'])
    const paste = items.find((i) => 'id' in i && i.id === 'paste')
    expect(paste).toEqual({ id: 'paste', label: 'Paste', enabled: true })
  })

  it('includes Copy and Send selection to agent when text is selected and targets exist', () => {
    const items = buildTerminalContextMenu({
      selection: 'TypeError: boom',
      handoff: {
        items: [{ id: 't0', label: 'Codex' }],
        targets: new Map([['t0', { kind: 'pane', paneId: 'p2' }]])
      },
      exited: false,
      canSplit: true,
      canOpenEditor: true
    })
    expect(ids(items)).toEqual([
      'copy',
      'paste',
      'submenu:Send selection to agent…',
      'find',
      'clear',
      'splitRight',
      'splitDown',
      'openEditor'
    ])
  })

  it('includes Copy but omits Send selection to agent for whitespace-only selection', () => {
    const items = buildTerminalContextMenu({
      selection: '   \n  ',
      handoff: {
        items: [{ id: 't0', label: 'Codex' }],
        targets: new Map([['t0', { kind: 'pane', paneId: 'p2' }]])
      },
      exited: false,
      canSplit: true,
      canOpenEditor: true
    })
    expect(ids(items)).toEqual([
      'copy',
      'paste',
      'find',
      'clear',
      'splitRight',
      'splitDown',
      'openEditor'
    ])
  })

  it('disables Paste when exited and disables Open in Editor for remote panes', () => {
    const items = buildTerminalContextMenu({
      selection: '',
      handoff: null,
      exited: true,
      canSplit: false,
      canOpenEditor: false
    })
    expect(ids(items)).toEqual(['paste', 'find', 'clear', 'openEditor'])
    expect(items.find((i) => 'id' in i && i.id === 'paste')).toEqual({
      id: 'paste',
      label: 'Paste',
      enabled: false
    })
    expect(items.find((i) => 'id' in i && i.id === 'openEditor')).toEqual({
      id: 'openEditor',
      label: 'Open folder in editor',
      enabled: false
    })
  })
})

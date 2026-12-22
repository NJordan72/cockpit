import { describe, expect, it } from 'bun:test'
import { compareBranches, compareGroup, compareName, discardLine, rivals } from './compare'
import { validBranch, type TaskInfo } from './tasks'

const task = (branch: string | null, extra: Partial<TaskInfo> = {}): TaskInfo => ({
  path: `~/.cockpit/worktrees/app/${branch ?? 'detached'}`,
  repo: '~/dev/app',
  branch,
  head: 'abc',
  changed: 0,
  unpushed: 0,
  pr: null,
  prError: null,
  inPr: false,
  createdAt: 0,
  ...extra
})

describe('compareName', () => {
  it('makes a branch-safe name from the first line of a prompt', () => {
    expect(compareName('Fix the login page!')).toBe('fix-the-login-page')
    expect(compareName("\n  Don't cache Émile's data\nmore")).toBe('dont-cache-emiles-data')
    expect(compareName('???')).toBe('')
    const long = compareName(
      'Refactor the terminal registry so that every pane shares one resize observer'
    )
    expect(long.length).toBeLessThanOrEqual(40)
    expect(long).toBe('refactor-the-terminal-registry-so-that')
    expect(compareName('x'.repeat(90)).length).toBeLessThanOrEqual(41)
  })
})

describe('compareBranches', () => {
  it('gives each agent a branch git accepts, and numbers a repeat', () => {
    const branches = compareBranches('fix-it', ['claude', 'codex', 'claude', 'My Preset!'])
    expect(branches).toEqual([
      'compare/fix-it/claude',
      'compare/fix-it/codex',
      'compare/fix-it/claude-2',
      'compare/fix-it/my-preset'
    ])
    expect(branches.every(validBranch)).toBe(true)
  })

  it("never gives two agents the same one, whatever they're called", () => {
    const names = (...ids: string[]): string[] =>
      compareBranches('x', ids).map((b) => b.replace('compare/x/', ''))
    expect(names('claude', 'claude', 'claude-2')).toEqual(['claude', 'claude-3', 'claude-2'])
    expect(names('claude-2', 'claude', 'claude')).toEqual(['claude-2', 'claude', 'claude-3'])
    expect(names('Claude!', 'claude', '???', '!!!')).toEqual([
      'claude',
      'claude-2',
      'agent',
      'agent-2'
    ])
  })
})

describe('rivals', () => {
  it('finds the same comparison in the same repository, and nothing else', () => {
    const mine = task('compare/fix-it/claude')
    const other = task('compare/fix-it/codex')
    const all = [
      mine,
      other,
      task('compare/fix-it-2/codex'),
      task('compare/fix-it/agy', { repo: '~/dev/other' }),
      task('nick/fix-it'),
      task(null)
    ]
    expect(rivals(mine, all)).toEqual([other])
    expect(rivals(task('nick/fix-it'), all)).toEqual([])
    expect(compareGroup('compare/fix-it')).toBeNull()
    expect(compareGroup('nick/compare/fix-it/claude')).toBeNull()
  })
})

describe('discardLine', () => {
  it('says what would be lost', () => {
    expect(discardLine(task('compare/x/codex', { changed: 1, unpushed: 2 }))).toBe(
      'compare/x/codex: 1 uncommitted file, 2 commits on no remote'
    )
    expect(discardLine(task('compare/x/codex'))).toBe('compare/x/codex: nothing unsaved')
  })
})

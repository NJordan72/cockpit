import { describe, expect, it } from 'bun:test'
import { DEFAULT_PRESETS, type Preset } from './config'
import {
  buildAgentInstructions,
  buildReopenPrompt,
  buildStartupPrompt,
  defaultTeamMembers,
  deriveTeamTitle,
  detectHarness,
  distinctHarnesses,
  formatDeliveryPrompt,
  isDeliverableMessage,
  isMemberId,
  isTeamId,
  isTeamRef,
  memberBranchName,
  nextTeamMemberSpec,
  normalizeHandle,
  parseMentions,
  readBoardMessage,
  readTeam,
  renderBoardMarkdown,
  resolveRecipients,
  validateTeamCreate,
  type BoardMessage,
  type Team,
  type TeamMember
} from './teams'

const PRESETS: Preset[] = [
  ...DEFAULT_PRESETS,
  { id: 'custom-cli', name: 'My Agent', command: 'my-agent --interactive', cwd: '~/dev' },
  { id: 'remote-codex', name: 'Codex on box', command: 'codex', cwd: '~/src', host: 'me@box' }
]

describe('harness detection and identifiers', () => {
  it('detects built-in harnesses and treats arbitrary commands as custom', () => {
    expect(detectHarness('claude')).toBe('claude')
    expect(detectHarness('FOO=1 /usr/local/bin/codex --search')).toBe('codex')
    expect(detectHarness('agy')).toBe('agy')
    expect(detectHarness('my-agent --interactive')).toBe('custom')
    expect(detectHarness(undefined)).toBe('custom')
  })

  it('validates team ids, member handles, and team refs while rejecting reserved handles', () => {
    expect(isTeamId('t1abc23')).toBe(true)
    expect(isTeamId('../escape')).toBe(false)
    expect(isMemberId('lead')).toBe(true)
    expect(isMemberId('codex-1')).toBe(true)
    expect(isMemberId('all')).toBe(false)
    expect(isMemberId('user')).toBe(false)
    expect(isMemberId('system')).toBe(false)
    expect(isMemberId('-bad')).toBe(false)
    expect(isTeamRef({ teamId: 't1', memberId: 'lead' })).toBe(true)
    expect(isTeamRef({ teamId: '../bad', memberId: 'lead' })).toBe(false)
    expect(normalizeHandle('  @Codex Backend!  ')).toBe('codex-backend')
    expect(normalizeHandle('all', 'worker')).toBe('worker')
  })

  it('derives titles and safe branch names', () => {
    expect(deriveTeamTitle('Ship OAuth\nwith tests')).toBe('Ship OAuth')
    expect(deriveTeamTitle('Long goal', 'Explicit Title')).toBe('Explicit Title')
    expect(memberBranchName('Ship OAuth v2!', 't1234abcd', 'codex-1')).toBe(
      'team/ship-oauth-v2-34abcd/codex-1'
    )
  })
})

describe('defaultTeamMembers and nextTeamMemberSpec', () => {
  it('builds a cross-harness default roster spanning Claude, Codex, and Antigravity CLI', () => {
    const members = defaultTeamMembers(DEFAULT_PRESETS)
    expect(members).toHaveLength(3)
    expect(members[0]).toMatchObject({ id: 'lead', presetId: 'claude', role: 'leader' })
    expect(members[1]).toMatchObject({ id: 'codex-1', presetId: 'codex', role: 'worker' })
    expect(members[2]).toMatchObject({ id: 'agy-1', presetId: 'agy', role: 'worker' })
  })

  it('cycles across least-used harnesses when adding agents', () => {
    const start = defaultTeamMembers(DEFAULT_PRESETS).slice(0, 2)
    const third = nextTeamMemberSpec(start, DEFAULT_PRESETS)
    expect(third).toMatchObject({ id: 'agy-1', presetId: 'agy', role: 'worker' })
    const fourth = nextTeamMemberSpec([...start, ...(third ? [third] : [])], DEFAULT_PRESETS)
    expect(fourth?.role).toBe('worker')
    expect(fourth?.id).not.toBe('lead')
    expect(fourth?.id).not.toBe('codex-1')
    expect(fourth?.id).not.toBe('agy-1')
  })
})

describe('validateTeamCreate', () => {
  it('accepts a valid cross-harness team with local, custom, and remote presets', () => {
    const res = validateTeamCreate(
      {
        goal: 'Refactor authentication\nKeep backwards compatibility.',
        cwd: '~/dev/app',
        workspaceMode: 'worktrees',
        deliveryMode: 'auto',
        yolo: true,
        members: [
          {
            id: 'lead',
            presetId: 'claude',
            role: 'leader',
            focus: 'plan & review',
            model: 'opus',
            effort: 'high'
          },
          {
            id: 'codex-1',
            presetId: 'codex',
            role: 'worker',
            focus: 'backend',
            model: 'gpt-5.5',
            effort: 'xhigh'
          },
          {
            id: 'agy-1',
            presetId: 'agy',
            role: 'worker',
            focus: 'UI',
            model: 'gemini-4-neon-high',
            effort: 'medium'
          },
          {
            id: 'custom-1',
            presetId: 'custom-cli',
            role: 'worker',
            model: 'ignored-on-custom',
            effort: 'low'
          },
          { id: 'remote-1', presetId: 'remote-codex', role: 'worker' }
        ]
      },
      PRESETS
    )
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.value.title).toBe('Refactor authentication')
    expect(res.value.layoutMode).toBe('tabs')
    expect(res.value.yolo).toBe(true)
    expect(res.value.members[0]).toMatchObject({ model: 'opus', effort: 'high' })
    expect(res.value.members[1]).toMatchObject({ model: 'gpt-5.5', effort: 'xhigh' })
    expect(res.value.members[2]).toMatchObject({ model: 'gemini-4-neon-high', effort: 'medium' })
    // Custom presets ignore model and effort overrides.
    expect(res.value.members[3]?.model).toBeUndefined()
    expect(res.value.members[3]?.effort).toBeUndefined()
    expect(
      distinctHarnesses(
        res.value.members.map((m) => ({ harness: m.harness, presetId: m.preset.id }))
      )
    ).toBe(4)
    expect(res.value.members[4]?.remote).toBe(true)
  })

  it('rejects invalid yolo values, malformed model names, and unknown effort levels', () => {
    const base = {
      goal: 'Ship feature',
      cwd: '~/dev/app',
      workspaceMode: 'shared',
      members: [
        { id: 'lead', presetId: 'claude', role: 'leader' },
        { id: 'codex-1', presetId: 'codex', role: 'worker' }
      ]
    }
    expect(validateTeamCreate({ ...base, yolo: 'yes' }, PRESETS).ok).toBe(false)
    expect(
      validateTeamCreate(
        {
          ...base,
          members: [
            { id: 'lead', presetId: 'claude', role: 'leader', model: '--bad-flag' },
            { id: 'codex-1', presetId: 'codex', role: 'worker' }
          ]
        },
        PRESETS
      ).ok
    ).toBe(false)
    expect(
      validateTeamCreate(
        {
          ...base,
          members: [
            { id: 'lead', presetId: 'claude', role: 'leader', model: 'has space' },
            { id: 'codex-1', presetId: 'codex', role: 'worker' }
          ]
        },
        PRESETS
      ).ok
    ).toBe(false)
    expect(
      validateTeamCreate(
        {
          ...base,
          members: [
            { id: 'lead', presetId: 'claude', role: 'leader', effort: 'turbo' },
            { id: 'codex-1', presetId: 'codex', role: 'worker' }
          ]
        },
        PRESETS
      ).ok
    ).toBe(false)
  })

  it('enforces goal, directory, member count, unique handles, valid presets, and exactly one leader', () => {
    const base = {
      goal: 'Ship feature',
      cwd: '~/dev/app',
      workspaceMode: 'shared',
      members: [
        { id: 'lead', presetId: 'claude', role: 'leader' },
        { id: 'codex-1', presetId: 'codex', role: 'worker' }
      ]
    }
    expect(validateTeamCreate({ ...base, goal: '  ' }, PRESETS).ok).toBe(false)
    expect(validateTeamCreate({ ...base, cwd: '' }, PRESETS).ok).toBe(false)
    expect(validateTeamCreate({ ...base, members: [base.members[0]] }, PRESETS).ok).toBe(false)
    expect(
      validateTeamCreate(
        {
          ...base,
          members: [
            { id: 'a', presetId: 'claude', role: 'worker' },
            { id: 'b', presetId: 'codex', role: 'worker' }
          ]
        },
        PRESETS
      ).ok
    ).toBe(false)
    expect(
      validateTeamCreate(
        {
          ...base,
          members: [
            { id: 'a', presetId: 'claude', role: 'leader' },
            { id: 'b', presetId: 'codex', role: 'leader' }
          ]
        },
        PRESETS
      ).ok
    ).toBe(false)
    expect(
      validateTeamCreate(
        {
          ...base,
          members: [
            { id: 'dup', presetId: 'claude', role: 'leader' },
            { id: 'dup', presetId: 'codex', role: 'worker' }
          ]
        },
        PRESETS
      ).ok
    ).toBe(false)
    expect(
      validateTeamCreate(
        {
          ...base,
          members: [
            { id: 'lead', presetId: 'unknown', role: 'leader' },
            { id: 'codex-1', presetId: 'codex', role: 'worker' }
          ]
        },
        PRESETS
      ).ok
    ).toBe(false)
  })
})

describe('mentions, routing, and delivery eligibility', () => {
  const members: Pick<TeamMember, 'id' | 'role'>[] = [
    { id: 'architect', role: 'leader' },
    { id: 'codex-1', role: 'worker' },
    { id: 'agy-1', role: 'worker' }
  ]

  it('parses @mentions while ignoring email addresses', () => {
    expect(parseMentions('Hey @codex-1 and (@agy-1), email bob@example.com about @lead')).toEqual([
      'codex-1',
      'agy-1',
      'lead'
    ])
  })

  it('expands @all, @lead/@leader aliases, excludes sender, and routes reports/blockers to leader', () => {
    expect(
      resolveRecipients({
        members,
        from: 'architect',
        explicitTo: ['all'],
        body: 'Sync up',
        kind: 'directive'
      })
    ).toEqual(['codex-1', 'agy-1'])

    expect(
      resolveRecipients({
        members,
        from: 'codex-1',
        body: 'Hey @leader, done with parser',
        kind: 'post'
      })
    ).toEqual(['architect'])

    expect(
      resolveRecipients({
        members,
        from: 'agy-1',
        body: 'Tests pass',
        kind: 'report'
      })
    ).toEqual(['architect'])

    expect(
      resolveRecipients({
        members,
        from: 'agy-1',
        explicitTo: ['@codex-1'],
        body: 'Need types from @agy-1',
        kind: 'post'
      })
    ).toEqual(['codex-1'])
  })

  it('respects deliveryMode, read cursor, sender, and completion messages', () => {
    const directive: BoardMessage = {
      seq: 5,
      id: 'm5',
      at: 100,
      from: 'architect',
      fromRole: 'leader',
      fromHarness: 'claude',
      kind: 'directive',
      to: ['codex-1'],
      body: 'Fix tests'
    }
    const peerPost: BoardMessage = {
      seq: 6,
      id: 'm6',
      at: 200,
      from: 'agy-1',
      fromRole: 'worker',
      fromHarness: 'agy',
      kind: 'post',
      to: ['codex-1'],
      body: 'FYI @codex-1'
    }
    const member = { id: 'codex-1', lastDeliveredSeq: 4 }
    expect(isDeliverableMessage(directive, member, 'auto')).toBe(true)
    expect(isDeliverableMessage(peerPost, member, 'auto')).toBe(true)
    expect(isDeliverableMessage(directive, member, 'leader-only')).toBe(true)
    expect(isDeliverableMessage(peerPost, member, 'leader-only')).toBe(false)
    expect(isDeliverableMessage(directive, member, 'manual')).toBe(false)
    expect(isDeliverableMessage(directive, { id: 'codex-1', lastDeliveredSeq: 5 }, 'auto')).toBe(
      false
    )
  })
})

describe('board Markdown and harness-specific instructions', () => {
  const team: Team = {
    id: 't1abc',
    title: 'Ship OAuth',
    goal: 'Implement OAuth login and verify end-to-end.',
    cwd: '~/dev/app',
    workspaceMode: 'worktrees',
    deliveryMode: 'auto',
    yolo: false,
    status: 'active',
    nextSeq: 3,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_005_000,
    members: [
      {
        id: 'lead',
        name: 'Lead',
        presetId: 'claude',
        presetName: 'Claude Code',
        harness: 'claude',
        remote: false,
        role: 'leader',
        focus: 'coordination',
        cwd: '~/.cockpit/worktrees/app/team-lead',
        branch: 'team/ship-oauth-t1abc/lead',
        paneId: 'pane-1',
        lastDeliveredSeq: 0
      },
      {
        id: 'codex-1',
        name: 'Codex',
        presetId: 'codex',
        presetName: 'Codex',
        harness: 'codex',
        remote: false,
        role: 'worker',
        focus: 'backend API',
        cwd: '~/.cockpit/worktrees/app/team-codex',
        branch: 'team/ship-oauth-t1abc/codex-1',
        paneId: 'pane-2',
        lastDeliveredSeq: 0
      },
      {
        id: 'agy-1',
        name: 'Antigravity',
        presetId: 'agy',
        presetName: 'Antigravity CLI',
        harness: 'agy',
        remote: false,
        role: 'worker',
        cwd: '~/.cockpit/worktrees/app/team-agy',
        branch: 'team/ship-oauth-t1abc/agy-1',
        paneId: 'pane-3',
        lastDeliveredSeq: 0
      },
      {
        id: 'remote-1',
        name: 'Remote Codex',
        presetId: 'remote-codex',
        presetName: 'Codex on box',
        harness: 'codex',
        remote: true,
        role: 'worker',
        cwd: 'me@box:~/src',
        paneId: 'pane-4',
        lastDeliveredSeq: 0
      }
    ]
  }
  const msg: BoardMessage = {
    seq: 2,
    id: 'm2',
    at: 1_700_000_005_000,
    from: 'lead',
    fromHarness: 'claude',
    fromRole: 'leader',
    kind: 'directive',
    to: ['codex-1'],
    body: 'Build the token exchange endpoint.'
  }

  it('renders BOARD.md with goal, roster harnesses, and chronological messages', () => {
    const md = renderBoardMarkdown(team, [msg])
    expect(md).toContain('# Team Board: Ship OAuth')
    expect(md).toContain('Claude Code')
    expect(md).toContain('Codex')
    expect(md).toContain('Antigravity CLI')
    expect(md).toContain('Codex (SSH)')
    expect(md).toContain('### #2 ·')
    expect(md).toContain('[DIRECTIVE] -> @codex-1')
    expect(md).toContain('Build the token exchange endpoint.')
  })

  it('escapes backslashes, pipes, and line breaks in roster table cells', () => {
    const first = team.members[0]
    if (!first) throw new Error('expected at least one member')
    const escapedTeam: Team = {
      ...team,
      members: [
        {
          ...first,
          cwd: '~/dev/a\\|b',
          branch: undefined,
          focus: 'auth\\|sso\nline2'
        }
      ]
    }
    const md = renderBoardMarkdown(escapedTeam, [])
    expect(md).toContain(
      '| `@lead` | Leader | Claude Code | ~/dev/a\\\\\\|b | auth\\\\\\|sso line2 |'
    )
  })

  it('includes YOLO permissions and member model/effort in BOARD.md and agent instructions', () => {
    const [lead, codex] = team.members
    if (!lead || !codex) throw new Error('expected members')
    const yoloTeam: Team = {
      ...team,
      yolo: true,
      members: [
        { ...lead, model: 'opus', effort: 'high' },
        { ...codex, model: 'gpt-5.5', effort: 'xhigh' }
      ]
    }
    const md = renderBoardMarkdown(yoloTeam, [])
    expect(md).toContain('- **Permissions**: YOLO (skip approvals)')
    expect(md).toContain('Claude Code (opus, high)')
    expect(md).toContain('Codex (gpt-5.5, xhigh)')

    const paths = {
      boardPath: '/tmp/teams/t1abc/BOARD.md',
      instructionsPath: '/tmp/teams/t1abc/instructions/codex-1.md',
      cliPath: '/Users/me/.cockpit/agents/cockpit-team'
    }
    const codexMember = yoloTeam.members[1]
    if (!codexMember) throw new Error('expected codex member')
    const instr = buildAgentInstructions(yoloTeam, codexMember, paths)
    expect(instr).toContain('- **Permissions**: YOLO (tool approvals skipped)')
    expect(instr).toContain('Codex (gpt-5.5, xhigh)')
    expect(instr).toContain('Claude Code, opus, high')
    expect(instr).not.toContain('if your sandbox blocks')
  })

  it('builds distinct leader, worker, harness-specific, and remote SSH instructions', () => {
    const paths = {
      boardPath: '/tmp/teams/t1abc/BOARD.md',
      instructionsPath: '/tmp/teams/t1abc/instructions/lead.md',
      cliPath: '/Users/me/.cockpit/agents/cockpit-team'
    }
    const [lead, codex, agy, remote] = team.members
    if (!lead || !codex || !agy || !remote) throw new Error('expected 4 members')

    const leadInstr = buildAgentInstructions(team, lead, paths)
    expect(leadInstr).toContain('Delegated Leader')
    expect(leadInstr).toContain('cockpit-team steer')
    expect(leadInstr).toContain('cockpit-team complete')
    expect(leadInstr).toContain('Claude Code turns through hooks')

    const agyInstr = buildAgentInstructions(team, agy, paths)
    expect(agyInstr).toContain('Worker (reporting to @lead)')
    expect(agyInstr).toContain('cockpit-team report')
    expect(agyInstr).toContain('rather than internal `/swarm`')
    expect(agyInstr).not.toContain('cockpit-team complete')

    const remoteInstr = buildAgentInstructions(team, remote, paths)
    expect(remoteInstr).toContain('curl -q -s --unix-socket "$COCKPIT_SOCKET"')

    const leadPrompt = buildStartupPrompt(team, lead, paths)
    expect(leadPrompt).toContain('LEADER COMMANDS')
    expect(leadPrompt).toContain('@codex-1')
    expect(leadPrompt).toContain('@agy-1')

    const delivery = formatDeliveryPrompt(team, codex, [msg], paths.boardPath)
    expect(delivery).toContain('DIRECTIVE for @codex-1')
    expect(delivery).toContain('Build the token exchange endpoint.')

    const reopen = buildReopenPrompt(team, codex, [msg], paths)
    expect(reopen).toContain('Rejoining Cockpit cross-harness team')
    expect(reopen).toContain('Build the token exchange endpoint.')
  })
})

describe('persistence deserializers', () => {
  it('reads saved teams and repairs duplicate or missing leaders without throwing', () => {
    const repaired = readTeam({
      version: 1,
      id: 't1',
      title: 'Goal',
      goal: 'Ship it',
      cwd: '~/dev/app',
      workspaceMode: 'shared',
      deliveryMode: 'auto',
      status: 'active',
      nextSeq: 2,
      members: [
        {
          id: 'a',
          name: 'A',
          presetId: 'claude',
          presetName: 'Claude',
          harness: 'claude',
          role: 'worker',
          cwd: '~/dev/app'
        },
        {
          id: 'b',
          name: 'B',
          presetId: 'codex',
          presetName: 'Codex',
          harness: 'codex',
          role: 'worker',
          cwd: '~/dev/app'
        }
      ],
      createdAt: 10,
      updatedAt: 20
    })
    expect(repaired?.members[0]?.role).toBe('leader')
    expect(repaired?.members[1]?.role).toBe('worker')
    expect(repaired?.yolo).toBe(false)

    const withSettings = readTeam({
      version: 1,
      id: 't2',
      title: 'Goal',
      goal: 'Ship it',
      cwd: '~/dev/app',
      workspaceMode: 'shared',
      deliveryMode: 'auto',
      yolo: true,
      status: 'active',
      nextSeq: 2,
      members: [
        {
          id: 'a',
          name: 'A',
          presetId: 'claude',
          presetName: 'Claude',
          harness: 'claude',
          role: 'leader',
          model: 'opus',
          effort: 'high',
          cwd: '~/dev/app'
        },
        {
          id: 'b',
          name: 'B',
          presetId: 'codex',
          presetName: 'Codex',
          harness: 'codex',
          role: 'worker',
          model: '--invalid',
          effort: 'bogus',
          cwd: '~/dev/app'
        }
      ],
      createdAt: 10,
      updatedAt: 20
    })
    expect(withSettings?.yolo).toBe(true)
    expect(withSettings?.members[0]).toMatchObject({ model: 'opus', effort: 'high' })
    expect(withSettings?.members[1]?.model).toBeUndefined()
    expect(withSettings?.members[1]?.effort).toBeUndefined()

    expect(readTeam({ version: 99, id: 't1' })).toBeNull()
    expect(
      readBoardMessage({
        seq: 1,
        id: 'm1',
        at: 5,
        from: 'lead',
        kind: 'post',
        to: ['codex-1'],
        body: 'hi'
      })
    ).toEqual({
      seq: 1,
      id: 'm1',
      at: 5,
      from: 'lead',
      kind: 'post',
      to: ['codex-1'],
      body: 'hi'
    })
    expect(readBoardMessage({ seq: 0, id: 'm0' })).toBeNull()
  })
})

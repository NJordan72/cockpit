// Sends each pane's queued follow-ups, one per finished turn. A turn that
// failed, or that the user stopped, holds the queue back until the user says
// to carry on: the next prompt was written for work that didn't happen.
//
// A prompt is pasted and sent with Enter, so it must reach an empty prompt
// box. In a dialog the Enter would answer it, and on top of text the user is
// typing it would send that too. So nothing is sent while the agent asks for
// something, while there may be text in its prompt, or after the user ran
// something that started no turn, such as /model, which may still be open.
import { randomUUID } from 'node:crypto'
import {
  followUpSummary,
  MAX_FOLLOW_UPS,
  type FollowUp,
  type FollowUpQueue,
  type FollowUpResult,
  type FollowUpSummary
} from '@shared/followUps'
import { onTurn, type PaneStatus } from './agents/tracker'
import { EMPTY, hasText, PASTE, typed, type Draft } from './draft'

/** Longest prompt that can be queued; the same as main types into a pane. */
export const MAX_FOLLOW_UP = 20_000
/** A finished turn can be followed at once by another (a hook, a teammate), so wait a moment. */
const SETTLE_MS = 1000
/** How long a sent prompt has to start a turn before the queue asks what happened. */
const START_MS = 15_000
/** Commands that replace the conversation and start no turn; the next prompt can follow. */
const NO_TURN = /^\/(?:clear|new|reset)(?:\s|$)/

export interface FollowUpsOptions {
  status: (paneId: string) => PaneStatus | null
  /** The agent has started, and taken up the prompt it was launched with. */
  started: (paneId: string) => boolean
  /** The agent has a dialog open. */
  asking: (paneId: string) => boolean
  /** Why to wait though the agent looks idle: it hasn't really finished, or has subagents going. */
  holding: (paneId: string) => string | null
  /** False while nothing may be typed into panes (kids mode). */
  canSend: () => boolean
  /** Types a prompt into the pane and submits it. */
  send: (paneId: string, text: string) => boolean
  onChange: (paneId: string) => void
  settleMs?: number
  startMs?: number
}

interface Queue {
  items: FollowUp[]
  paused: string | null
  /** No turn has begun since it paused, so the one that paused it can still turn out to have finished. */
  sameTurn: boolean
  timer: NodeJS.Timeout | null
  /** Fires if the prompt sent last hasn't started a turn; null once it has. */
  starting: NodeJS.Timeout | null
  /** What `waiting` and `stuck` last said. */
  said: string
}

/** What the user has been doing in an agent's prompt. */
interface Hands {
  draft: Draft
  /** They sent something while the agent was at its prompt, and no turn has begun. */
  ran: boolean
  /** They sent something during a turn, which stopping it can put back in the prompt. */
  ahead: boolean
  /** They stopped a turn, and what it was asked may be back in the prompt. */
  back: boolean
}

const IDLE_HANDS: Hands = { draft: EMPTY, ran: false, ahead: false, back: false }

export class FollowUps {
  private queues = new Map<string, Queue>()
  private hands = new Map<string, Hands>()
  /** Tool calls each agent had made when its turn began. */
  private calls = new Map<string, number>()

  constructor(private readonly opts: FollowUpsOptions) {}

  get(paneId: string): FollowUpQueue {
    const q = this.queues.get(paneId)
    return {
      paneId,
      items: q ? q.items.map((i) => ({ ...i })) : [],
      paused: q?.paused ?? null,
      waiting: q?.paused ? null : this.blocker(paneId),
      stuck: this.stuck(paneId)
    }
  }

  summary(paneId: string): FollowUpSummary | null {
    return this.queues.has(paneId) ? followUpSummary(this.get(paneId)) : null
  }

  /** Queues a prompt. With the agent at its prompt and nothing ahead of it, it goes out now. */
  add(paneId: string, raw: string): FollowUpResult {
    const text = raw.trim()
    const s = this.opts.status(paneId)
    if (!text) return { ok: false, error: 'There is nothing to send' }
    if (text.length > MAX_FOLLOW_UP) return { ok: false, error: 'That prompt is too long' }
    if (!s?.agent || s.status === 'exited') {
      return { ok: false, error: "That pane isn't running an agent" }
    }
    const q = this.queues.get(paneId) ?? {
      items: [],
      paused: null,
      sameTurn: false,
      timer: null,
      starting: null,
      said: ''
    }
    if (q.items.length >= MAX_FOLLOW_UPS) {
      return { ok: false, error: `A pane can have ${String(MAX_FOLLOW_UPS)} follow-ups waiting` }
    }
    this.queues.set(paneId, q)
    q.items.push({ id: randomUUID(), text })
    if (q.items.length === 1 && this.ready(paneId, q)) {
      this.sendNext(paneId, q)
      return { ok: true, sent: q.paused === null }
    }
    this.opts.onChange(paneId)
    return { ok: true, sent: false }
  }

  remove(paneId: string, id: string): void {
    const q = this.queues.get(paneId)
    if (!q) return
    q.items = q.items.filter((i) => i.id !== id)
    this.settle(paneId, q)
  }

  clear(paneId: string): void {
    const q = this.queues.get(paneId)
    if (q) this.drop(paneId, q)
  }

  /** Types one of the prompts in without waiting for the turn to finish, unless something is in the way. */
  sendNow(paneId: string, id: string): boolean {
    const q = this.queues.get(paneId)
    const item = q?.items.find((i) => i.id === id)
    if (!q || !item || !this.opts.canSend() || this.stuck(paneId)) return false
    return this.type(paneId, q, item)
  }

  /** The user looked at why it paused and wants the rest sent. */
  resume(paneId: string): void {
    const q = this.queues.get(paneId)
    if (!q?.paused) return
    q.paused = null
    if (this.ready(paneId, q)) this.sendNext(paneId, q)
    else this.opts.onChange(paneId)
  }

  statusChanged(paneId: string, prev: PaneStatus | null, next: PaneStatus): void {
    const begins = onTurn(next) && !(prev && onTurn(prev))
    if (begins) this.calls.set(paneId, next.toolCalls)
    if (next.status === 'exited' || (prev && next.agent !== prev.agent)) this.hands.delete(paneId)
    // A turn began, or the conversation was replaced, so what they ran is done with.
    else if (begins) this.touch(paneId, { ran: false, back: false })
    else if (next.sessionId !== prev?.sessionId) this.touch(paneId, { ran: false })

    const q = this.queues.get(paneId)
    if (onTurn(next)) {
      if (!q) return
      this.stopTimers(q)
      q.sameTurn = false
      if (q.items.length === 0) this.queues.delete(paneId)
      else this.notice(paneId, q)
      return
    }
    if (next.status === 'exited') {
      if (q) this.pause(paneId, q, 'The agent exited')
      return
    }
    // A restarted pane starts counting again; that isn't a turn ending.
    if (!prev || next.turns <= prev.turns) {
      if (q) this.notice(paneId, q)
      return
    }
    // Claude Code puts the prompt back when it's stopped before it answered.
    // Codex doesn't, but like others may do so with what was typed ahead.
    const early = next.agent !== 'codex' && next.toolCalls === this.calls.get(paneId)
    const back = next.lastTurn === 'stopped' && (early || this.hands.get(paneId)?.ahead === true)
    this.touch(paneId, { ran: false, ahead: false, back })
    if (!q) return
    if (next.lastTurn === 'failed') this.pause(paneId, q, 'The last turn failed')
    else if (next.lastTurn === 'stopped') {
      const first = q.paused === null
      this.pause(paneId, q, 'The last turn was stopped')
      q.sameTurn = first
    } else {
      // A turn given up on as stopped can still turn out to have finished.
      if (q.sameTurn) q.paused = null
      q.sameTurn = false
      this.schedule(paneId, q)
      this.notice(paneId, q)
    }
  }

  /**
   * What the user typed into a pane; not what Cockpit types. Call it before
   * the status tracker hears of the same input: a key that answers a dialog
   * isn't a draft, and the tracker takes the dialog for answered at once.
   */
  input(paneId: string, data: string): void {
    const s = this.opts.status(paneId)
    if (!s?.agent || s.status === 'exited') return
    const { draft, back } = this.hands.get(paneId) ?? IDLE_HANDS
    const before = back ? { ...draft, sure: false } : draft
    // The keys go to the dialog, and what was typed before it is still there
    // after. But in Claude Code they go to the prompt until that's empty, and
    // a paste always does.
    const toPrompt = s.agent === 'claude' && (hasText(before) || data.startsWith(PASTE))
    if (this.opts.asking(paneId) && !toPrompt) return
    const codex = s.agent === 'codex'
    const { draft: after, sent } = typed(before, data, {
      // In others it stops the turn, and what was being typed stays.
      clears: codex || !onTurn(s),
      tabSends: codex
    })
    this.touch(paneId, {
      draft: after,
      back: false,
      ...(sent ? (onTurn(s) ? { ahead: true } : { ran: true }) : {})
    })
    const q = this.queues.get(paneId)
    if (!q) return
    this.schedule(paneId, q)
    this.notice(paneId, q)
  }

  /** Something a queue may have been waiting for happened: subagents finished, or kids mode ended. */
  poke(paneId?: string): void {
    for (const [id, q] of this.queues) {
      if (paneId && id !== paneId) continue
      this.schedule(id, q)
      this.notice(id, q)
    }
  }

  /** The pane is gone, and its queue with it. */
  removed(paneId: string): void {
    this.hands.delete(paneId)
    this.calls.delete(paneId)
    const q = this.queues.get(paneId)
    if (q) this.drop(paneId, q)
  }

  close(): void {
    for (const q of this.queues.values()) this.stopTimers(q)
    this.queues.clear()
    this.hands.clear()
    this.calls.clear()
  }

  private touch(paneId: string, change: Partial<Hands>): void {
    const hands = { ...(this.hands.get(paneId) ?? IDLE_HANDS), ...change }
    if (hasText(hands.draft) || hands.ran || hands.ahead || hands.back) {
      this.hands.set(paneId, hands)
    } else this.hands.delete(paneId)
  }

  /** Why nothing can be typed into the prompt at all. */
  private stuck(paneId: string): string | null {
    if (!this.opts.started(paneId)) return "The agent hasn't said it's ready yet"
    if (this.opts.asking(paneId)) {
      return 'The agent is asking for something. Answer that first'
    }
    const { draft } = this.hands.get(paneId) ?? IDLE_HANDS
    return draft.text !== '' && draft.sure
      ? "There's text in the agent's prompt. Send it, or clear it with Ctrl+C"
      : null
  }

  /** Why the next prompt can't go out though the agent is at its prompt, or null. */
  private blocker(paneId: string): string | null {
    const s = this.opts.status(paneId)
    if (!s || onTurn(s)) return null
    const reason = this.stuck(paneId) ?? this.opts.holding(paneId)
    if (reason) return reason
    const hands = this.hands.get(paneId) ?? IDLE_HANDS
    if (hasText(hands.draft) || hands.back) {
      return "There may be text in the agent's prompt. Clear it with Ctrl+C, or send now if it's empty"
    }
    return hands.ran
      ? "What you ran last may still be open. Send now if the agent's prompt is free"
      : null
  }

  private ready(paneId: string, q: Queue): boolean {
    const s = this.opts.status(paneId)
    return (
      q.items.length > 0 &&
      q.paused === null &&
      q.starting === null &&
      (s?.status === 'idle' || s?.status === 'done') &&
      this.blocker(paneId) === null &&
      this.opts.canSend()
    )
  }

  private schedule(paneId: string, q: Queue): void {
    if (q.timer || !this.ready(paneId, q)) return
    q.timer = setTimeout(() => {
      q.timer = null
      if (this.queues.get(paneId) === q && this.ready(paneId, q)) this.sendNext(paneId, q)
    }, this.opts.settleMs ?? SETTLE_MS)
  }

  private sendNext(paneId: string, q: Queue): void {
    const [item] = q.items
    if (item && !this.type(paneId, q, item)) {
      this.pause(paneId, q, "It couldn't be typed into the pane")
    }
  }

  /** Types a prompt in. The next one waits until it has started a turn, and that's over. */
  private type(paneId: string, q: Queue, item: FollowUp): boolean {
    const s = this.opts.status(paneId)
    const ahead = s !== null && onTurn(s)
    if (!this.opts.send(paneId, item.text)) return false
    q.items = q.items.filter((i) => i !== item)
    // It took whatever was in the prompt along.
    this.hands.delete(paneId)
    if (ahead) this.touch(paneId, { ahead: true })
    else this.expectTurn(paneId, q, item.text)
    this.settle(paneId, q)
    return true
  }

  private expectTurn(paneId: string, q: Queue, text: string): void {
    this.stopTimers(q)
    const quick = NO_TURN.test(text)
    q.starting = setTimeout(
      () => {
        q.starting = null
        if (this.queues.get(paneId) !== q) return
        if (q.items.length === 0) this.settle(paneId, q)
        else if (quick) this.schedule(paneId, q)
        else this.pause(paneId, q, `"${text.slice(0, 40)}" didn't start a turn`)
      },
      quick ? 2 * (this.opts.settleMs ?? SETTLE_MS) : (this.opts.startMs ?? START_MS)
    )
  }

  private pause(paneId: string, q: Queue, reason: string): void {
    this.stopTimers(q)
    q.sameTurn = false
    if (q.items.length === 0) {
      this.drop(paneId, q)
      return
    }
    // The first reason is the one that explains what's held back.
    q.paused ??= reason
    this.opts.onChange(paneId)
  }

  /** Says so when what the queue waits for has changed. */
  private notice(paneId: string, q: Queue): void {
    const { waiting, stuck } = this.get(paneId)
    const said = `${waiting ?? ''}\n${stuck ?? ''}`
    if (q.said === said) return
    q.said = said
    if (this.queues.get(paneId) === q) this.opts.onChange(paneId)
  }

  /** The list changed. An empty queue goes once the prompt sent last has started its turn. */
  private settle(paneId: string, q: Queue): void {
    if (q.items.length === 0 && !q.starting) this.drop(paneId, q)
    else this.opts.onChange(paneId)
  }

  private drop(paneId: string, q: Queue): void {
    this.stopTimers(q)
    this.queues.delete(paneId)
    this.opts.onChange(paneId)
  }

  private stopTimers(q: Queue): void {
    if (q.timer) clearTimeout(q.timer)
    if (q.starting) clearTimeout(q.starting)
    q.timer = null
    q.starting = null
  }
}

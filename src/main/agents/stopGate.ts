// Tells a Claude Code turn that's over from one that only looks it.
//
// Claude's Stop hook fires when it has finished its reply. But if the user
// typed a message ahead, or another Stop hook told it to go on, it starts
// right up again, and fires no hook for that until it next uses a tool.
//
// Its terminal gives it away. Within some 10 ms of a real end, its OSC 7501
// status changes: to `done`, or to say what's still running in the background
// (see programSignal). When it goes on, the status stays `working` and the
// spinner keeps drawing, where a prompt draws nothing. Seen in 2.1.355.

/** How long to watch the terminal when its status doesn't change. */
const DECIDE_MS = 700
/** What's drawn this soon after Stop is the reply itself. */
const REPLY_MS = 150
/** Times the terminal must draw after that. The spinner manages about ten a second. */
const DRAWS = 2

interface Held {
  end: () => void
  goOn: () => void
  since: number
  draws: number
  timer: NodeJS.Timeout
}

export class StopGate {
  private readonly held = new Map<string, Held>()

  constructor(private readonly decideMs = DECIDE_MS) {}

  /** Holds a Stop until it's clear what it was, then calls `end` or `goOn`. */
  hold(paneId: string, end: () => void, goOn: () => void): void {
    this.over(paneId)
    const timer = setTimeout(() => {
      const h = this.take(paneId)
      if (h) (h.draws >= DRAWS ? h.goOn : h.end)()
    }, this.decideMs)
    this.held.set(paneId, { end, goOn, since: Date.now(), draws: 0, timer })
  }

  /** The pane's terminal drew something. */
  drew(paneId: string): void {
    const h = this.held.get(paneId)
    const reply = Math.min(REPLY_MS, this.decideMs / 4)
    if (h && Date.now() - h.since > reply) h.draws++
  }

  /** The terminal says so, or something came after it: the turn was over. */
  over(paneId: string): void {
    this.take(paneId)?.end()
  }

  /** The agent did something more by itself. */
  wentOn(paneId: string): void {
    this.take(paneId)?.goOn()
  }

  /** The pane is gone. */
  drop(paneId: string): void {
    this.take(paneId)
  }

  close(): void {
    for (const paneId of [...this.held.keys()]) this.drop(paneId)
  }

  private take(paneId: string): Held | null {
    const h = this.held.get(paneId)
    if (!h) return null
    clearTimeout(h.timer)
    this.held.delete(paneId)
    return h
  }
}

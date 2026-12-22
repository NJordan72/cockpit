// Turns: what changed in a checkout while an agent worked on one prompt.
// Main takes a snapshot of the files before and after each turn, so a turn
// can be reviewed on its own and the files put back. Kept until Cockpit quits.

/** How a turn ended: the agent finished it, it ended on an error, or it was cut short. */
export type TurnEnd = 'done' | 'failed' | 'stopped'

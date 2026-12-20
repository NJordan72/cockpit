/** Follow a pointer drag from `e`, reporting how far it has moved from where it started. */
export function dragPointer(
  e: React.PointerEvent<HTMLElement>,
  onMove: (dx: number, dy: number, ev: PointerEvent) => void,
  onEnd?: () => void
): void {
  e.preventDefault()
  const target = e.currentTarget
  target.setPointerCapture(e.pointerId)
  const x0 = e.clientX
  const y0 = e.clientY
  const move = (ev: PointerEvent): void => {
    onMove(ev.clientX - x0, ev.clientY - y0, ev)
  }
  const up = (): void => {
    target.removeEventListener('pointermove', move)
    target.removeEventListener('pointerup', up)
    target.removeEventListener('pointercancel', up)
    onEnd?.()
  }
  target.addEventListener('pointermove', move)
  target.addEventListener('pointerup', up)
  target.addEventListener('pointercancel', up)
}

/**
 * Horizontal auto-scroll speed (px/sec) when dragging near the left or right
 * edge of a scrollable strip. Smoothly ramps up quadratically as the pointer
 * nears or crosses the container edge; returns 0 inside the middle safe zone.
 */
export function edgeScrollVelocity(
  pointerX: number,
  containerLeft: number,
  containerRight: number,
  edgePx = 48,
  maxSpeedPxPerSec = 520
): number {
  const width = containerRight - containerLeft
  if (width <= 0 || edgePx <= 0 || maxSpeedPxPerSec <= 0) return 0
  const zone = Math.min(edgePx, width / 3)
  if (pointerX < containerLeft + zone) {
    const t = Math.min(1, Math.max(0, (containerLeft + zone - pointerX) / zone))
    return -maxSpeedPxPerSec * t * t
  }
  if (pointerX > containerRight - zone) {
    const t = Math.min(1, Math.max(0, (pointerX - (containerRight - zone)) / zone))
    return maxSpeedPxPerSec * t * t
  }
  return 0
}

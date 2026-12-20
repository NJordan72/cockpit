// CPU, memory, load, uptime, and disk space for the System panel. Sampled only while a
// System panel is on screen.
import { execFile } from 'node:child_process'
import { statfs } from 'node:fs/promises'
import os from 'node:os'
import type { SystemSample } from '@shared/ipc'

const INTERVAL_MS = 2000

export interface VmStat {
  pageSize: number
  /** "Pages wired down" -> 369909, keyed by the label vm_stat prints. */
  pages: Record<string, number>
}

export function parseVmStat(text: string): VmStat | null {
  const size = /page size of (\d+) bytes/.exec(text)?.[1]
  if (!size) return null
  const pages: Record<string, number> = {}
  for (const line of text.split('\n')) {
    const m = /^"?([^":]+)"?:\s+(\d+)\.?\s*$/.exec(line.trim())
    if (m?.[1] && m[2]) pages[m[1]] = Number(m[2])
  }
  return { pageSize: Number(size), pages }
}

/**
 * Memory in use the way Activity Monitor counts it: app memory (anonymous
 * pages that can't be purged), plus wired, plus what the compressor holds.
 */
export function memoryUsed(vm: VmStat): number | null {
  const p = vm.pages
  const anonymous = p['Anonymous pages']
  const purgeable = p['Pages purgeable'] ?? 0
  const wired = p['Pages wired down']
  const compressed = p['Pages occupied by compressor'] ?? 0
  if (anonymous === undefined || wired === undefined) return null
  return (anonymous - purgeable + wired + compressed) * vm.pageSize
}

interface CpuTimes {
  busy: number
  total: number
}

function cpuTimes(): CpuTimes {
  let busy = 0
  let total = 0
  for (const c of os.cpus()) {
    const t = c.times
    busy += t.user + t.nice + t.sys + t.irq
    total += t.user + t.nice + t.sys + t.irq + t.idle
  }
  return { busy, total }
}

/** Share of CPU time spent busy between two readings, 0 to 1. */
export function cpuShare(a: CpuTimes, b: CpuTimes): number {
  const total = b.total - a.total
  return total > 0 ? Math.min(1, Math.max(0, (b.busy - a.busy) / total)) : 0
}

/**
 * Free and total bytes from statfs. Free is what a normal user can write
 * (bavail, not bfree, which counts blocks reserved for root). On APFS it
 * leaves out purgeable space, so it can read lower than Finder's "available".
 */
export function diskSpace(s: {
  bsize: number
  blocks: number
  bavail: number
}): { free: number; total: number } | null {
  if (!(s.bsize > 0 && s.blocks > 0)) return null
  return { free: s.bavail * s.bsize, total: s.blocks * s.bsize }
}

async function disk(): Promise<{ free: number; total: number } | null> {
  try {
    return diskSpace(await statfs(os.homedir()))
  } catch {
    return null
  }
}

function vmStat(): Promise<VmStat | null> {
  return new Promise((resolve) => {
    execFile('/usr/bin/vm_stat', { timeout: 1500 }, (err, stdout) => {
      resolve(err ? null : parseVmStat(stdout))
    })
  })
}

export class SystemMonitor {
  private timer: NodeJS.Timeout | null = null
  private warmup: NodeJS.Timeout | null = null
  private run = 0
  private last: CpuTimes = cpuTimes()

  constructor(private readonly onSample: (s: SystemSample) => void) {}

  /** Sample while on, starting now. */
  set(on: boolean): void {
    if (on === (this.timer !== null)) return
    if (!on) {
      this.run++
      if (this.timer) clearInterval(this.timer)
      this.timer = null
      if (this.warmup) clearTimeout(this.warmup)
      this.warmup = null
      return
    }
    const run = ++this.run
    this.last = cpuTimes()
    this.timer = setInterval(() => void this.sample(run), INTERVAL_MS)
    // CPU use needs two readings some time apart.
    this.warmup = setTimeout(() => {
      this.warmup = null
      void this.sample(run)
    }, 300)
  }

  close(): void {
    this.set(false)
  }

  private async sample(run: number): Promise<void> {
    const now = cpuTimes()
    const cpu = cpuShare(this.last, now)
    this.last = now
    const [vm, space] = await Promise.all([vmStat(), disk()])
    const total = os.totalmem()
    const used = (vm && memoryUsed(vm)) ?? total - os.freemem()
    const [l1 = 0, l5 = 0, l15 = 0] = os.loadavg()
    if (this.timer === null || this.run !== run) return
    this.onSample({
      cpu,
      cores: os.cpus().length,
      load: [l1, l5, l15],
      memUsed: Math.min(total, Math.max(0, used)),
      memTotal: total,
      uptime: os.uptime(),
      disk: space
    })
  }
}

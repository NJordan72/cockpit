import { describe, expect, it, spyOn } from 'bun:test'
import { cpuShare, diskSpace, memoryUsed, parseVmStat, SystemMonitor } from './system'

const VM_STAT = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                                   147276.
Pages active:                                1056562.
Pages wired down:                             369909.
Pages purgeable:                                6351.
"Translation faults":                     1268885005.
Anonymous pages:                             1394967.
Pages occupied by compressor:                 470799.
`

describe('vm_stat', () => {
  it('reads the page size and counts', () => {
    const vm = parseVmStat(VM_STAT)
    expect(vm?.pageSize).toBe(16384)
    expect(vm?.pages['Pages wired down']).toBe(369909)
    expect(vm?.pages['Translation faults']).toBe(1268885005)
  })

  it('counts used memory as app memory, wired, and compressed', () => {
    const vm = parseVmStat(VM_STAT)
    expect(vm && memoryUsed(vm)).toBe((1394967 - 6351 + 369909 + 470799) * 16384)
  })

  it('gives up on output it does not recognize', () => {
    expect(parseVmStat('nope')).toBeNull()
    const vm = parseVmStat('Mach Virtual Memory Statistics: (page size of 4096 bytes)\n')
    expect(vm && memoryUsed(vm)).toBeNull()
  })
})

describe('cpuShare', () => {
  it('is the busy share of the time between two readings', () => {
    expect(cpuShare({ busy: 100, total: 1000 }, { busy: 350, total: 2000 })).toBe(0.25)
    expect(cpuShare({ busy: 1, total: 1 }, { busy: 1, total: 1 })).toBe(0)
  })
})

describe('diskSpace', () => {
  it('counts free space a user can write, not blocks kept for root', () => {
    expect(diskSpace({ bsize: 4096, blocks: 1000, bavail: 250 })).toEqual({
      free: 250 * 4096,
      total: 1000 * 4096
    })
  })

  it('gives up on an empty reading', () => {
    expect(diskSpace({ bsize: 0, blocks: 1000, bavail: 250 })).toBeNull()
    expect(diskSpace({ bsize: 4096, blocks: 0, bavail: 0 })).toBeNull()
  })
})

describe('SystemMonitor', () => {
  it('clears its 300ms warm-up timer on set(false) and close()', async () => {
    const samples: unknown[] = []
    const monitor = new SystemMonitor((s) => samples.push(s))
    const clearSpy = spyOn(globalThis, 'clearTimeout')
    try {
      monitor.set(true)
      monitor.set(false)
      expect(clearSpy).toHaveBeenCalledTimes(1)

      monitor.set(true)
      monitor.close()
      expect(clearSpy).toHaveBeenCalledTimes(2)
    } finally {
      clearSpy.mockRestore()
    }

    // Waiting past the 300ms warm-up confirms no stray sample fires.
    await new Promise((r) => setTimeout(r, 360))
    expect(samples).toEqual([])
  })

  it('cancels the previous warm-up timer when toggled off and back on', async () => {
    const samples: unknown[] = []
    const monitor = new SystemMonitor((s) => samples.push(s))
    const clearSpy = spyOn(globalThis, 'clearTimeout')
    try {
      monitor.set(true)
      monitor.set(false)
      monitor.set(true)
      expect(clearSpy).toHaveBeenCalledTimes(1)
      await new Promise((r) => setTimeout(r, 450))
      expect(samples).toHaveLength(1)
    } finally {
      monitor.close()
      clearSpy.mockRestore()
    }
  })
})

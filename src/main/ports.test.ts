import { describe, expect, it } from 'bun:test'
import { extractLocalServers, PortTracker, stripAnsi } from './ports'

describe('stripAnsi', () => {
  it('removes CSI color/style codes and OSC hyperlinks', () => {
    const vite =
      '  \x1b[32m➜\x1b[39m  \x1b[1mLocal\x1b[22m:   \x1b[36mhttp://localhost:\x1b[1m5173\x1b[22m/\x1b[39m'
    expect(stripAnsi(vite)).toBe('  ➜  Local:   http://localhost:5173/')

    const osc = '\x1b]8;;http://localhost:3000/\x07http://localhost:3000/\x1b]8;;\x07'
    expect(stripAnsi(osc)).toBe('http://localhost:3000/')
  })

  it('removes 2-byte escapes but keeps the introducers of longer sequences', () => {
    for (const c of '@ABCDEFGHIJKLMNOQRSTUVWYZ\\') {
      expect(stripAnsi(`a\x1b${c}b`)).toBe('ab')
    }
    for (const c of 'PX[]^_') {
      expect(stripAnsi(`\x1b${c}`)).toBe(`\x1b${c}`)
    }
  })
})

describe('extractLocalServers', () => {
  it('detects localhost, 127.0.0.1, and [::1] with http and https', () => {
    const text = [
      'Local:   http://localhost:5173/',
      'Loopback: https://127.0.0.1:8443/api',
      'IPv6:    http://[::1]:3000/'
    ].join('\n')
    expect(extractLocalServers(text)).toEqual([
      { url: 'http://localhost:5173', port: 5173 },
      { url: 'https://127.0.0.1:8443/api', port: 8443 },
      { url: 'http://[::1]:3000', port: 3000 }
    ])
  })

  it('extracts URLs wrapped in ANSI escapes and trailing punctuation', () => {
    const line =
      'Server ready at (\x1b[36mhttp://localhost:\x1b[1m4000\x1b[22m/docs\x1b[39m), press q to quit.'
    expect(extractLocalServers(line)).toEqual([{ url: 'http://localhost:4000/docs', port: 4000 }])
  })

  it('normalizes 0.0.0.0 and [::] wildcard binds to localhost', () => {
    const text = [
      'Uvicorn running on http://0.0.0.0:8000 (Press CTRL+C to quit)',
      'HTTPS: https://0.0.0.0:8443/api?v=1',
      'IPv6:  http://[::]:3000/',
      'IPv6S: https://[::]:3443/docs'
    ].join('\n')
    expect(extractLocalServers(text)).toEqual([
      { url: 'http://localhost:8000', port: 8000 },
      { url: 'https://localhost:8443/api?v=1', port: 8443 },
      { url: 'http://localhost:3000', port: 3000 },
      { url: 'https://localhost:3443/docs', port: 3443 }
    ])
  })

  it('ignores non-local hosts and invalid port numbers', () => {
    const text = [
      'https://example.com:8080',
      'http://192.168.1.5:3000',
      'http://localhost:0',
      'http://localhost:080',
      'http://localhost:70000'
    ].join('\n')
    expect(extractLocalServers(text)).toEqual([])
  })
})

describe('PortTracker', () => {
  it('deduplicates repeated URLs per pane and prefers localhost over 127.0.0.1', () => {
    const changes: string[] = []
    const tracker = new PortTracker((id) => changes.push(id))

    tracker.output('p1', 'Listening on http://127.0.0.1:5173/\n')
    tracker.output('p1', 'Listening on http://127.0.0.1:5173/\n')
    expect(tracker.get('p1')).toEqual([{ url: 'http://127.0.0.1:5173', port: 5173 }])
    expect(changes).toEqual(['p1'])

    tracker.output('p1', 'Local: http://localhost:5173/\n')
    expect(tracker.get('p1')).toEqual([{ url: 'http://localhost:5173', port: 5173 }])
    expect(changes).toEqual(['p1', 'p1'])
  })

  it('detects URLs and ANSI escapes split across chunks', () => {
    const changes: string[] = []
    const tracker = new PortTracker((id) => changes.push(id))

    tracker.output('p1', 'Ready at \x1b[3')
    tracker.output('p1', '6mhttp://local')
    tracker.output('p1', 'host:3001/\x1b[39m\n')

    expect(tracker.get('p1')).toEqual([{ url: 'http://localhost:3001', port: 3001 }])
    expect(changes).toEqual(['p1'])
  })

  it('preserves split OSC, DCS, PM, and APC sequences across chunks without leaking payloads', () => {
    const changes: string[] = []
    const tracker = new PortTracker((id) => changes.push(id))

    // Split OSC 8 hyperlink with BEL terminator — URL inside OSC payload must not leak.
    tracker.output('p1', 'link \x1b]8;;http://localhost:9001')
    tracker.output('p1', '/hidden\x07click\x1b]8;;\x07\n')

    // Split OSC with ST terminator split right across ESC and \.
    tracker.output('p1', 'status \x1b]7501;state=working:msg=http://localhost:9002\x1b')
    tracker.output('p1', '\\ok\n')

    // Split DCS, PM, and APC sequences containing localhost URLs.
    tracker.output('p1', 'a \x1bP1$rhttp://localhost:9003')
    tracker.output('p1', '/dcs\x1b\\ b\n')
    tracker.output('p1', 'c \x1b^http://localhost:9004')
    tracker.output('p1', '/pm\x1b\\ d\n')
    tracker.output('p1', 'e \x1b_http://localhost:9005')
    tracker.output('p1', '/apc\x1b\\ f\n')

    expect(tracker.get('p1')).toEqual([])
    expect(changes).toEqual([])

    // A real server URL printed afterwards (including split OSC right before it) is still detected.
    tracker.output('p1', '\x1b]0;dev server')
    tracker.output('p1', '\x07Listening on http://0.0.0.0:5173/\n')
    expect(tracker.get('p1')).toEqual([{ url: 'http://localhost:5173', port: 5173 }])
    expect(changes).toEqual(['p1'])
  })

  it('clears detected ports on pane exit or clear and notifies once', () => {
    const changes: string[] = []
    const tracker = new PortTracker((id) => changes.push(id))

    tracker.output('p1', 'http://localhost:5173\n')
    tracker.clear('p1')
    expect(tracker.get('p1')).toEqual([])
    expect(changes).toEqual(['p1', 'p1'])

    // Clearing an already-empty pane does not fire another change.
    tracker.clear('p1')
    expect(changes).toEqual(['p1', 'p1'])
  })
})

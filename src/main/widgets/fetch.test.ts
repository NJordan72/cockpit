import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it, spyOn } from 'bun:test'
import { brokerFetch, MAX_RESPONSE_BYTES, type FetchPolicy } from './fetch'
import { parseHostPattern } from './permissions'

let server: http.Server
let server2: http.Server
let base = ''
let base2 = ''
let port = 0
let port2 = 0

beforeAll(async () => {
  server2 = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x')
    switch (url.pathname) {
      case '/echo': {
        let body = ''
        req.on('data', (c: Buffer) => (body += c.toString()))
        req.on('end', () => {
          res.setHeader('content-type', 'application/json')
          res.end(
            JSON.stringify({
              method: req.method,
              body,
              auth: req.headers.authorization,
              cookie: req.headers.cookie,
              proxyAuth: req.headers['proxy-authorization'],
              custom: req.headers['x-custom']
            })
          )
        })
        return
      }
      case '/bounce':
        res.writeHead(302, { location: `${base}/echo` })
        res.end()
        return
      default:
        res.writeHead(404)
        res.end('nope')
    }
  })
  await new Promise<void>((r) => server2.listen(0, '127.0.0.1', r))
  port2 = (server2.address() as AddressInfo).port
  base2 = `http://127.0.0.1:${port2}`

  server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x')
    switch (url.pathname) {
      case '/echo': {
        let body = ''
        req.on('data', (c: Buffer) => (body += c.toString()))
        req.on('end', () => {
          res.setHeader('content-type', 'application/json')
          res.setHeader('x-test', 'yes')
          res.end(
            JSON.stringify({
              method: req.method,
              body,
              auth: req.headers.authorization,
              cookie: req.headers.cookie,
              proxyAuth: req.headers['proxy-authorization'],
              custom: req.headers['x-custom']
            })
          )
        })
        return
      }
      case '/to-echo':
        res.writeHead(302, { location: '/echo' })
        res.end()
        return
      case '/see-other':
        res.writeHead(303, { location: '/echo' })
        res.end()
        return
      case '/to-elsewhere':
        // Same server under a name the policy doesn't list.
        res.writeHead(302, { location: `http://localhost:${port}/echo` })
        res.end()
        return
      case '/to-other-port':
        res.writeHead(302, { location: `${base2}/echo` })
        res.end()
        return
      case '/to-other-port-307':
        res.writeHead(307, { location: `${base2}/echo` })
        res.end()
        return
      case '/to-bounce':
        res.writeHead(302, { location: `${base2}/bounce` })
        res.end()
        return
      case '/bad-location':
        res.writeHead(302, { location: 'http://[bad' })
        res.end()
        return
      case '/loop':
        res.writeHead(302, { location: '/loop' })
        res.end()
        return
      case '/huge':
        res.end(Buffer.alloc(MAX_RESPONSE_BYTES + 1, 'a'))
        return
      case '/slow':
        setTimeout(() => res.end('late'), 500)
        return
      default:
        res.writeHead(404)
        res.end('nope')
    }
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  port = (server.address() as AddressInfo).port
  base = `http://127.0.0.1:${port}`
})

afterAll(() => {
  server.close()
  server2.close()
})

const policy = (extra: string[] = []): FetchPolicy => {
  const listed = [`http://127.0.0.1:${port}`, ...extra]
  return { listed, patterns: listed.map(parseHostPattern) }
}

describe('brokerFetch', () => {
  it('returns status, headers, and body text from an allowed host', async () => {
    const res = await brokerFetch(
      `${base}/echo`,
      { method: 'post', body: 'hi', headers: { Authorization: 'Bearer t' } },
      policy()
    )
    expect(res).toMatchObject({ ok: true, status: 200, redirected: false, url: `${base}/echo` })
    expect(res.headers['x-test']).toBe('yes')
    expect(JSON.parse(res.body)).toEqual({ method: 'POST', body: 'hi', auth: 'Bearer t' })
  })

  it('reports non-2xx responses instead of throwing', async () => {
    const res = await brokerFetch(`${base}/missing`, undefined, policy())
    expect(res).toMatchObject({ ok: false, status: 404, body: 'nope' })
  })

  it('refuses a host that is not listed, naming the host and what is listed', async () => {
    const err = brokerFetch('https://example.org/', undefined, policy())
    await expect(err).rejects.toMatchObject({ code: 'permission_denied' })
    await expect(err).rejects.toThrow(/example\.org.*permissions\.network.*127\.0\.0\.1/)
  })

  it('follows redirects within the allowlist', async () => {
    const res = await brokerFetch(`${base}/to-echo`, undefined, policy())
    expect(res).toMatchObject({ status: 200, redirected: true, url: `${base}/echo` })
  })

  it('keeps sensitive headers on same-origin redirects', async () => {
    const res = await brokerFetch(
      `${base}/to-echo`,
      {
        headers: {
          Authorization: 'Bearer secret',
          Cookie: 'sid=123',
          'Proxy-Authorization': 'Basic abc',
          'X-Custom': 'keep'
        }
      },
      policy()
    )
    expect(JSON.parse(res.body)).toEqual({
      method: 'GET',
      body: '',
      auth: 'Bearer secret',
      cookie: 'sid=123',
      proxyAuth: 'Basic abc',
      custom: 'keep'
    })
  })

  it('strips sensitive headers on cross-origin redirects (host or port mismatch)', async () => {
    const headers = {
      AUTHORIZATION: 'Bearer secret',
      Cookie: 'sid=123',
      'Proxy-Authorization': 'Basic abc',
      'X-Custom': 'keep'
    }

    const diffHost = await brokerFetch(
      `${base}/to-elsewhere`,
      { headers },
      policy([`http://localhost:${port}`])
    )
    expect(JSON.parse(diffHost.body)).toEqual({
      method: 'GET',
      body: '',
      custom: 'keep'
    })

    const diffPort = await brokerFetch(
      `${base}/to-other-port`,
      { headers },
      policy([`http://127.0.0.1:${port2}`])
    )
    expect(JSON.parse(diffPort.body)).toEqual({
      method: 'GET',
      body: '',
      custom: 'keep'
    })

    const diffPort307 = await brokerFetch(
      `${base}/to-other-port-307`,
      { method: 'POST', body: 'payload', headers },
      policy([`http://127.0.0.1:${port2}`])
    )
    expect(JSON.parse(diffPort307.body)).toEqual({
      method: 'POST',
      body: 'payload',
      custom: 'keep'
    })

    // Redirecting back to the starting origin must not restore stripped credentials.
    const bounced = await brokerFetch(
      `${base}/to-bounce`,
      { headers },
      policy([`http://127.0.0.1:${port2}`])
    )
    expect(bounced.url).toBe(`${base}/echo`)
    expect(JSON.parse(bounced.body)).toEqual({
      method: 'GET',
      body: '',
      custom: 'keep'
    })
  })

  it('strips sensitive headers on https -> http scheme downgrade redirects', async () => {
    const seen: { url: string; headers: Record<string, string> }[] = []
    const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(((
      input: string | URL | Request,
      init?: RequestInit
    ) => {
      const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      const h = Object.fromEntries(new Headers(init?.headers).entries())
      seen.push({ url: href, headers: h })
      if (seen.length === 1) {
        return Promise.resolve(
          new Response(null, { status: 302, headers: { location: 'http://api.example.com/end' } })
        )
      }
      return Promise.resolve(new Response('ok', { status: 200 }))
    }) as typeof fetch)

    try {
      const listed = ['api.example.com', 'http://api.example.com']
      const res = await brokerFetch(
        'https://api.example.com/start',
        {
          headers: {
            Authorization: 'Bearer top-secret',
            Cookie: 'session=xyz',
            'Proxy-Authorization': 'Basic proxy',
            'X-Custom': 'kept'
          }
        },
        { listed, patterns: listed.map(parseHostPattern) }
      )
      expect(res).toMatchObject({ ok: true, status: 200, redirected: true })
      expect(seen).toHaveLength(2)
      expect(seen[0]?.headers).toMatchObject({
        authorization: 'Bearer top-secret',
        cookie: 'session=xyz',
        'proxy-authorization': 'Basic proxy',
        'x-custom': 'kept'
      })
      expect(seen[1]?.url).toBe('http://api.example.com/end')
      expect(seen[1]?.headers.authorization).toBeUndefined()
      expect(seen[1]?.headers.cookie).toBeUndefined()
      expect(seen[1]?.headers['proxy-authorization']).toBeUndefined()
      expect(seen[1]?.headers['x-custom']).toBe('kept')
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it('turns POST into GET on 303', async () => {
    const res = await brokerFetch(`${base}/see-other`, { method: 'POST', body: 'x' }, policy())
    expect(JSON.parse(res.body)).toMatchObject({ method: 'GET', body: '' })
  })

  it('refuses a redirect to a host that is not listed', async () => {
    await expect(brokerFetch(`${base}/to-elsewhere`, undefined, policy())).rejects.toMatchObject({
      code: 'permission_denied',
      message: expect.stringContaining('redirect') as unknown
    })
  })

  it('reports a malformed redirect as a network error', async () => {
    await expect(brokerFetch(`${base}/bad-location`, undefined, policy())).rejects.toMatchObject({
      code: 'network_error'
    })
  })

  it('stops redirect loops', async () => {
    await expect(brokerFetch(`${base}/loop`, undefined, policy())).rejects.toMatchObject({
      code: 'network_error'
    })
  })

  it('caps the response size', async () => {
    await expect(brokerFetch(`${base}/huge`, undefined, policy())).rejects.toMatchObject({
      code: 'too_large'
    })
  })

  it('times out', async () => {
    await expect(brokerFetch(`${base}/slow`, { timeoutMs: 50 }, policy())).rejects.toMatchObject({
      code: 'timeout'
    })
  })

  it('validates arguments', async () => {
    await expect(brokerFetch(42, undefined, policy())).rejects.toMatchObject({
      code: 'invalid_argument'
    })
    await expect(brokerFetch('/relative', undefined, policy())).rejects.toMatchObject({
      code: 'invalid_argument'
    })
    await expect(
      brokerFetch(`${base}/echo`, { method: 'GET', body: 'x' }, policy())
    ).rejects.toMatchObject({ code: 'invalid_argument' })
    await expect(brokerFetch(`${base}/echo`, { method: 'TRACE' }, policy())).rejects.toMatchObject({
      code: 'invalid_argument'
    })
    await expect(
      brokerFetch(`${base}/echo`, { method: 7 as unknown as string }, policy())
    ).rejects.toMatchObject({ code: 'invalid_argument' })
  })

  it('reports connection failures as network errors', async () => {
    const closed = http.createServer()
    await new Promise<void>((r) => closed.listen(0, '127.0.0.1', r))
    const p = (closed.address() as AddressInfo).port
    closed.close()
    const listed = [`http://127.0.0.1:${p}`]
    await expect(
      brokerFetch(`http://127.0.0.1:${p}/`, undefined, {
        listed,
        patterns: listed.map(parseHostPattern)
      })
    ).rejects.toMatchObject({
      code: 'network_error',
      message: expect.stringContaining('ECONNREFUSED') as unknown
    })
  })
})

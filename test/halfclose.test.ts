import test from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import tls from 'node:tls'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createGopherServer } from '../src/server.ts'
import { createGeminiServer } from '../src/gemini.ts'
import { ensureSelfSignedCert } from '../src/certs.ts'
import type { HoleStore } from '../src/fetch.ts'
import { makeStore, npub } from './helpers.ts'

// A client may send its request and then close its own side of the
// connection while it waits. The reply must still arrive when the page takes
// a moment to build, as an uncached hole page does. A client that closes
// before sending a whole request must not hold a socket until the timers.

function slowStore(ms: number): HoleStore {
  const store = makeStore()
  const methods = store as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>
  for (const name of ['doc', 'hole', 'profile', 'notes']) {
    const real = methods[name]?.bind(store)
    if (real === undefined) continue
    methods[name] = async (...args: unknown[]) => {
      await new Promise((resolve) => setTimeout(resolve, ms))
      return real(...args)
    }
  }
  return store
}

async function listen(server: net.Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  return (server.address() as net.AddressInfo).port
}

// Send the request, optionally close our side straight away, and collect
// whatever comes back until the server closes, with how long that took.
function ask(
  socket: net.Socket,
  request: string,
  halfClose: boolean,
): Promise<{ reply: string; ms: number }> {
  const started = Date.now()
  return new Promise((resolve) => {
    let reply = ''
    const done = (): void => resolve({ reply, ms: Date.now() - started })
    const send = (): void => {
      if (request !== '') socket.write(request)
      if (halfClose) socket.end()
    }
    socket.once(socket instanceof tls.TLSSocket ? 'secureConnect' : 'connect', send)
    socket.on('data', (chunk) => {
      reply += chunk.toString('utf8')
    })
    socket.on('end', () => {
      socket.destroy()
      done()
    })
    socket.on('close', done)
    socket.on('error', done)
  })
}

async function gopherServer(t: test.TestContext): Promise<() => net.Socket> {
  const server = createGopherServer({
    relays: ['wss://stub.invalid'],
    bridge: { host: 'bridge.test', port: 70 },
    pins: [],
    store: slowStore(200),
  })
  const port = await listen(server)
  t.after(() => server.close())
  return () => net.connect({ port, host: '127.0.0.1', allowHalfOpen: true })
}

async function geminiServer(
  t: test.TestContext,
): Promise<{ open: () => net.Socket; port: number }> {
  const dir = mkdtempSync(path.join(tmpdir(), 'gopherkind-halfclose-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const files = ensureSelfSignedCert(dir, 'localhost')
  const server = createGeminiServer({
    relays: ['wss://stub.invalid'],
    pins: [],
    virtual: true,
    certFile: files.cert,
    keyFile: files.key,
    store: slowStore(200),
  })
  const port = await listen(server)
  t.after(() => server.close())
  const open = (): net.Socket => {
    const options = { port, host: '127.0.0.1', rejectUnauthorized: false, allowHalfOpen: true }
    return tls.connect(options)
  }
  return { open, port }
}

test('gopher answers a client that half-closes after its selector', async (t) => {
  const open = await gopherServer(t)
  const kept = await ask(open(), `/${npub}/\r\n`, false)
  assert.match(kept.reply, /^i/, 'a client that keeps its side open is answered')
  const halfClosed = await ask(open(), `/${npub}/\r\n`, true)
  assert.equal(halfClosed.reply, kept.reply, 'and so is one that half-closes')
})

test('gopher closes at once on a client that leaves before a whole selector', {
  timeout: 5_000,
}, async (t) => {
  const open = await gopherServer(t)
  for (const request of ['', `/${npub}/`]) {
    const out = await ask(open(), request, true)
    assert.equal(out.reply, '', `nothing is answered to ${JSON.stringify(request)}`)
    assert.ok(out.ms < 2_000, `closed after ${out.ms} ms, not left to the timers`)
  }
})

test('Gemini answers a client that closes its side after the request', async (t) => {
  const { open } = await geminiServer(t)
  const kept = await ask(open(), `gemini://localhost/${npub}\r\n`, false)
  assert.match(kept.reply, /^20 /, 'a client that keeps its side open is answered')
  const halfClosed = await ask(open(), `gemini://localhost/${npub}\r\n`, true)
  assert.equal(halfClosed.reply, kept.reply, 'and so is one that closes its side')
})

test('Gemini closes at once on a client that leaves before a whole request', {
  timeout: 5_000,
}, async (t) => {
  const { open } = await geminiServer(t)
  const out = await ask(open(), `gemini://localhost/${npub}`, true)
  assert.equal(out.reply, '', 'nothing is answered')
  assert.ok(out.ms < 2_000, `closed after ${out.ms} ms, not left to the timers`)
})

test('Gemini closes at once on a client that leaves mid-handshake', {
  timeout: 5_000,
}, async (t) => {
  const { port } = await geminiServer(t)
  // Plain TCP: no bytes at all, then a partial ClientHello record header.
  for (const request of ['', '\x16\x03\x01\x02\x00\x01']) {
    const socket = net.connect({ port, host: '127.0.0.1', allowHalfOpen: true })
    const out = await ask(socket, request, true)
    assert.ok(out.ms < 2_000, `closed after ${out.ms} ms, not left to the handshake timeout`)
  }
})

import test from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import tls from 'node:tls'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createGopherServer } from '../src/server.ts'
import { createGeminiServer } from '../src/gemini.ts'
import { ensureSelfSignedCert } from '../src/certs.ts'
import { refuseConnection, type RateLimiter } from '../src/ratelimit.ts'

// A refused connection must not outlive the refusal. Before this was fixed
// every refused gopher or Gemini connection kept its descriptor open for the
// life of the process, and a refused gopher client that reset the
// connection crashed it.

const refuseAll = { allow: () => false } as unknown as RateLimiter
const openFds = (): number => readdirSync('/dev/fd').length
const settle = (ms = 300): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

async function listen(server: net.Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  return (server.address() as net.AddressInfo).port
}

// Connect, send one request line, collect the reply until the server closes.
function ask(connect: () => net.Socket, line: string, reset = false): Promise<string> {
  return new Promise((resolve) => {
    let reply = ''
    const socket = connect()
    socket.once(socket instanceof tls.TLSSocket ? 'secureConnect' : 'connect', () => {
      socket.write(line)
      if (reset) setTimeout(() => socket.resetAndDestroy(), 5)
    })
    socket.on('data', (chunk) => {
      reply += chunk.toString('utf8')
    })
    socket.on('close', () => resolve(reply))
    socket.on('error', () => resolve(reply))
  })
}

test('refused gopher connections are answered and closed, even when the client resets', async (t) => {
  const server = createGopherServer({
    relays: ['wss://stub.invalid'],
    bridge: { host: 'bridge.test', port: 70 },
    pins: [],
    limiter: refuseAll,
  })
  const port = await listen(server)
  t.after(() => server.close())
  const connect = (): net.Socket => net.connect(port, '127.0.0.1')
  await settle()
  const before = openFds()
  for (let i = 0; i < 40; i++) {
    assert.match(await ask(connect, '/about\r\n'), /rate limited/)
  }
  for (let i = 0; i < 20; i++) await ask(connect, '/about\r\n', true)
  await settle(600)
  assert.ok(openFds() <= before + 3, `descriptors grew from ${before} to ${openFds()}`)
})

test('refused Gemini connections are answered and closed', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'gopherkind-refused-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const files = ensureSelfSignedCert(dir, 'localhost')
  const server = createGeminiServer({
    relays: ['wss://stub.invalid'],
    pins: [],
    virtual: true,
    certFile: files.cert,
    keyFile: files.key,
    limiter: refuseAll,
  })
  const port = await listen(server)
  t.after(() => server.close())
  const connect = (): net.Socket =>
    tls.connect({ port, host: '127.0.0.1', rejectUnauthorized: false })
  await settle()
  const before = openFds()
  for (let i = 0; i < 40; i++) {
    assert.equal(await ask(connect, 'gemini://localhost/about\r\n'), '44 slow down\r\n')
  }
  await settle(600)
  assert.ok(openFds() <= before + 3, `descriptors grew from ${before} to ${openFds()}`)
})

test('a refused peer that never closes is let go after the grace period', {
  timeout: 5_000,
}, async (t) => {
  let serverSideClosed!: () => void
  const closed = new Promise<void>((resolve) => {
    serverSideClosed = resolve
  })
  const server = net.createServer((socket) => {
    socket.on('close', () => serverSideClosed())
    refuseConnection(socket, 'no\r\n', 50)
  })
  const port = await listen(server)
  t.after(() => server.close())
  // allowHalfOpen: this client reads the reply but never sends its own close
  const client = net.connect({ port, host: '127.0.0.1', allowHalfOpen: true })
  t.after(() => client.destroy())
  let reply = ''
  client.on('data', (chunk) => {
    reply += chunk.toString('utf8')
  })
  client.on('error', () => {})
  const started = Date.now()
  await closed
  assert.ok(Date.now() - started < 2_000, 'the server let the socket go')
  assert.equal(reply, 'no\r\n')
})

import test from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import tls from 'node:tls'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { BUSY, CLIENT_BUSY, InFlightLimit, limited } from '../src/inflight.ts'
import { createHttpServer } from '../src/http.ts'
import { createGopherServer } from '../src/server.ts'
import { createGeminiServer } from '../src/gemini.ts'
import { ensureSelfSignedCert } from '../src/certs.ts'
import { PairingStore } from '../src/identity.ts'
import { makeStore, npub } from './helpers.ts'

// One heavy client must not fill the shared cap and refuse everyone else:
// each address gets a share of it, across every frontend.

test('each client has a share of the cap', () => {
  const limit = new InFlightLimit(16, 2)
  const first = limit.enter('a')
  const second = limit.enter('a')
  assert.equal(typeof first, 'function')
  assert.equal(typeof second, 'function')
  assert.equal(limit.enter('a'), CLIENT_BUSY, 'a third page for the same client')
  assert.equal(typeof limit.enter('b'), 'function', 'another client is unaffected')
  if (typeof first === 'function') {
    first()
    first()
  }
  assert.equal(typeof limit.enter('a'), 'function', 'one place came back')
  assert.equal(limit.enter('a'), CLIENT_BUSY, 'and only one')
})

test('the shared cap still holds, and idle clients are forgotten', () => {
  const limit = new InFlightLimit(2, 2)
  const a = limit.enter('a')
  const b = limit.enter('b')
  assert.equal(limit.enter('c'), BUSY)
  assert.equal(limit.clientsActive, 2)
  if (typeof a === 'function') a()
  if (typeof b === 'function') b()
  assert.equal(limit.clientsActive, 0)
  assert.equal(limit.active, 0)
  assert.equal(typeof limit.enter(), 'function', 'no client means the shared cap only')
})

test('limited answers a client over its share without running the work', async () => {
  const limit = new InFlightLimit(16, 1)
  const held = limit.forClient('a').enter()
  let ran = false
  const out = await limited(limit.forClient('a'), async () => {
    ran = true
  })
  assert.equal(out, CLIENT_BUSY)
  assert.equal(ran, false)
  assert.equal(await limited(limit.forClient('b'), async () => 'ok'), 'ok')
  if (typeof held === 'function') held()
  assert.equal(limit.active, 0)
})

function gopherAsk(port: number, selector: string): Promise<string> {
  return new Promise((resolve) => {
    let reply = ''
    const socket = net.connect(port, '127.0.0.1', () => socket.write(`${selector}\r\n`))
    socket.on('data', (chunk) => {
      reply += chunk.toString('utf8')
    })
    socket.on('close', () => resolve(reply))
    socket.on('error', () => resolve(reply))
  })
}

function geminiAsk(port: number, url: string): Promise<string> {
  return new Promise((resolve) => {
    let reply = ''
    const socket = tls.connect({ port, host: '127.0.0.1', rejectUnauthorized: false }, () =>
      socket.write(`${url}\r\n`),
    )
    socket.on('data', (chunk) => {
      reply += chunk.toString('utf8')
    })
    socket.on('close', () => resolve(reply))
    socket.on('error', () => resolve(reply))
  })
}

async function listen(server: net.Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  return (server.address() as net.AddressInfo).port
}

test('every frontend holds a client to its share and serves the others', async (t) => {
  const limit = new InFlightLimit(16, 1)
  const store = makeStore()
  const dir = mkdtempSync(path.join(tmpdir(), 'gopherkind-share-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const web = createHttpServer({
    relays: ['wss://stub.invalid'],
    pins: [npub],
    virtual: true,
    identity: false,
    pairings: new PairingStore(path.join(dir, 'pairings.json')),
    store,
    holeLimit: limit,
    trustedProxy: true,
  })
  const webPort = await listen(web)
  t.after(() => web.close())
  const gopher = createGopherServer({
    relays: ['wss://stub.invalid'],
    bridge: { host: 'bridge.test', port: 70 },
    pins: [npub],
    store,
    holeLimit: limit,
  })
  const gopherPort = await listen(gopher)
  t.after(() => gopher.close())
  const files = ensureSelfSignedCert(dir, 'localhost')
  const gemini = createGeminiServer({
    relays: ['wss://stub.invalid'],
    pins: [npub],
    virtual: true,
    certFile: files.cert,
    keyFile: files.key,
    store,
    holeLimit: limit,
  })
  const geminiPort = await listen(gemini)
  t.after(() => gemini.close())

  // The heavy web client and the local gopher/Gemini client each already
  // have their one page loading.
  const heavy = limit.enter('203.0.113.5')
  const local = limit.enter('127.0.0.1')
  assert.equal(typeof heavy, 'function')
  assert.equal(typeof local, 'function')

  const page = (from: string): Promise<Response> =>
    fetch(`http://127.0.0.1:${webPort}/${npub}/`, { headers: { 'x-forwarded-for': from } })
  const refused = await page('203.0.113.5')
  assert.equal(refused.status, 429)
  assert.equal(refused.headers.get('retry-after'), '10')
  assert.match(await refused.text(), /<h1>Slow down<\/h1>/)
  const other = await page('198.51.100.7')
  assert.equal(other.status, 200, 'a different reader is served')
  await other.text()
  assert.match(await gopherAsk(gopherPort, `/${npub}/`), /^3slow down:/)
  assert.equal(await geminiAsk(geminiPort, `gemini://localhost/${npub}`), '44 10\r\n')

  if (typeof heavy === 'function') heavy()
  if (typeof local === 'function') local()
  const again = await page('203.0.113.5')
  assert.equal(again.status, 200)
  await again.text()
  assert.doesNotMatch(await gopherAsk(gopherPort, `/${npub}/`), /^3/)
  assert.match(await geminiAsk(geminiPort, `gemini://localhost/${npub}`), /^20 /)
  assert.equal(limit.active, 0)
})

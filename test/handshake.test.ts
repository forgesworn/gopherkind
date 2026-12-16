import test from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import tls from 'node:tls'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createGeminiServer, GEMINI_HANDSHAKE_TIMEOUT_MS } from '../src/gemini.ts'
import { ensureSelfSignedCert } from '../src/certs.ts'
import { makeStore, npub } from './helpers.ts'

// A client that connects to Gemini and never finishes the TLS handshake must
// be dropped soon, not held for Node's two-minute default.

// Connect over plain TCP, send `bytes` (or nothing), keep our side open, and
// time how long the server takes to close.
function heldFor(port: number, bytes: string): Promise<number> {
  const started = Date.now()
  return new Promise((resolve) => {
    const socket = net.connect({ port, host: '127.0.0.1' }, () => {
      if (bytes !== '') socket.write(bytes)
    })
    socket.on('data', () => {})
    socket.on('close', () => resolve(Date.now() - started))
    socket.on('error', () => {})
  })
}

function geminiRead(port: number, url: string): Promise<string> {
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

test('the default handshake allowance is short', () => {
  assert.ok(GEMINI_HANDSHAKE_TIMEOUT_MS <= 15_000)
})

test('Gemini drops a client that never finishes the handshake', { timeout: 5_000 }, async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'gopherkind-handshake-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const files = ensureSelfSignedCert(dir, 'localhost')
  const server = createGeminiServer({
    relays: ['wss://stub.invalid'],
    pins: [],
    virtual: true,
    certFile: files.cert,
    keyFile: files.key,
    store: makeStore(),
    handshakeTimeoutMs: 300,
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  t.after(() => server.close())
  const port = (server.address() as net.AddressInfo).port

  // Silent, then a partial ClientHello record header.
  for (const bytes of ['', '\x16\x03\x01\x02\x00\x01']) {
    const ms = await heldFor(port, bytes)
    assert.ok(ms >= 250, `closed after ${ms} ms, before the allowance ran out`)
    assert.ok(ms < 2_000, `closed after ${ms} ms, well past the allowance`)
  }
  // The server is still up and a real client is served.
  assert.match(await geminiRead(port, `gemini://localhost/${npub}`), /^20 /)
})

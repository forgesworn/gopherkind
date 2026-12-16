import test from 'node:test'
import assert from 'node:assert/strict'
import { BUSY, InFlightLimit, limited, DEFAULT_HOLE_PAGES_IN_FLIGHT } from '../src/inflight.ts'
import { createHttpServer } from '../src/http.ts'
import { respond, HOLE_BUSY } from '../src/server.ts'
import { respondGemini, HOLE_BUSY_GEMINI } from '../src/gemini.ts'
import { PairingStore } from '../src/identity.ts'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type net from 'node:net'
import { makeStore, npub, pubkey } from './helpers.ts'

test('the limit admits up to its cap and frees a place on release', () => {
  const limit = new InFlightLimit(2)
  const a = limit.tryEnter()
  const b = limit.tryEnter()
  assert.ok(a && b)
  assert.equal(limit.tryEnter(), null)
  a()
  a() // a second release must not free a second place
  assert.equal(limit.active, 1)
  assert.ok(limit.tryEnter())
  assert.equal(limit.tryEnter(), null)
})

test('the default cap is a small positive number', () => {
  assert.ok(DEFAULT_HOLE_PAGES_IN_FLIGHT > 0 && DEFAULT_HOLE_PAGES_IN_FLIGHT <= 64)
  assert.equal(new InFlightLimit().tryEnter() === null, false)
})

test('limited runs the work inside the cap and gives the place back even on a throw', async () => {
  const limit = new InFlightLimit(1)
  assert.equal(await limited(limit, async () => 'done'), 'done')
  await assert.rejects(
    limited(limit, async () => {
      throw new Error('relay exploded')
    }),
    /relay exploded/,
  )
  assert.equal(limit.active, 0)
  const held = limit.tryEnter()
  let ran = false
  const out = await limited(limit, async () => {
    ran = true
  })
  assert.equal(out, BUSY)
  assert.equal(ran, false, 'busy work never starts')
  held?.()
})

test('no limit means no cap', async () => {
  assert.equal(await limited(undefined, async () => 7), 7)
})

test('one limit holds hole pages on every frontend, and only hole pages', async (t) => {
  const limit = new InFlightLimit(1)
  const store = makeStore()
  const dir = mkdtempSync(path.join(tmpdir(), 'gopherkind-inflight-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const server = createHttpServer({
    relays: ['wss://stub.invalid'],
    pins: [npub],
    virtual: true,
    identity: false,
    pairings: new PairingStore(path.join(dir, 'pairings.json')),
    store,
    holeLimit: limit,
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  t.after(() => server.close())
  const base = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`
  const gopherOpts = {
    relays: ['wss://stub.invalid'],
    bridge: { host: 'bridge.test', port: 7070 },
    pins: [npub],
    holeLimit: limit,
  }
  const geminiCtx = {
    relays: ['wss://stub.invalid'],
    pins: [npub],
    virtual: true,
    holeLimit: limit,
  }

  // Something else (any frontend) holds the only place.
  const release = limit.tryEnter()
  assert.ok(release)

  const page = await fetch(`${base}/${npub}/`)
  assert.equal(page.status, 503)
  assert.equal(page.headers.get('retry-after'), '10')
  assert.match(await page.text(), /<h1>Busy<\/h1>/)
  const search = await fetch(`${base}/_gopherkind/search/${npub}?q=hay`)
  assert.equal(search.status, 503)
  await search.text()
  assert.match(await respond(`/${npub}/`, gopherOpts, store), new RegExp(`^3${HOLE_BUSY}`))
  assert.equal(
    await respondGemini(`gemini://localhost/${npub}`, geminiCtx, store),
    HOLE_BUSY_GEMINI,
  )
  assert.equal(
    await respondGemini(`gemini://localhost/_gopherkind/search/${npub}?hay`, geminiCtx, store),
    HOLE_BUSY_GEMINI,
  )

  // Pages that read no hole stay up.
  for (const p of ['/', '/about', '/robots.txt', '/healthz']) {
    const res = await fetch(`${base}${p}`)
    assert.equal(res.status, 200, p)
    await res.text()
  }
  assert.match(await respond('/about', gopherOpts, store), /^i/)

  release()
  const again = await fetch(`${base}/${npub}/`)
  assert.equal(again.status, 200)
  await again.text()
  assert.doesNotMatch(await respond(`/${npub}/`, gopherOpts, store), /busy/)
  assert.match(await respondGemini(`gemini://localhost/${npub}`, geminiCtx, store), /^20 /)
  // every page gave its place back
  assert.equal(limit.active, 0)
})

test('a page that never finishes gives its place back at the deadline', async () => {
  const limit = new InFlightLimit(1)
  const never = new Promise<string>(() => {})
  const started = Date.now()
  const out = await limited(limit, () => never, 50)
  assert.equal(out, BUSY)
  assert.ok(Date.now() - started < 1_000)
  assert.equal(limit.active, 0, 'the place is free again')
  assert.equal(await limited(limit, async () => 'next', 50), 'next')
})

test('NIP-05 lookups on the web frontend share the limit', async (t) => {
  const limit = new InFlightLimit(1)
  const dir = mkdtempSync(path.join(tmpdir(), 'gopherkind-inflight-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  let lookups = 0
  const server = createHttpServer({
    relays: ['wss://stub.invalid'],
    pins: [npub],
    virtual: true,
    identity: false,
    pairings: new PairingStore(path.join(dir, 'pairings.json')),
    store: makeStore(),
    holeLimit: limit,
    resolveTarget: async () => {
      lookups += 1
      return { kind: 'hole', pubkey, npub, path: '/' }
    },
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  t.after(() => server.close())
  const base = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`
  const release = limit.tryEnter()
  const go = await fetch(`${base}/go?npub=someone@example.org`, { redirect: 'manual' })
  assert.equal(go.status, 503)
  await go.text()
  const alias = await fetch(`${base}/someone@example.org`, { redirect: 'manual' })
  assert.equal(alias.status, 503)
  await alias.text()
  assert.equal(lookups, 0, 'no lookup starts past the cap')
  release?.()
  const ok = await fetch(`${base}/go?npub=someone@example.org`, { redirect: 'manual' })
  assert.equal(ok.status, 303)
  await ok.text()
  assert.equal(lookups, 1)
})

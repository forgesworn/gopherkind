import test from 'node:test'
import assert from 'node:assert/strict'
import https from 'node:https'
import { lookup as dnsLookup } from 'node:dns'
import type { LookupFunction } from 'node:net'
import type net from 'node:net'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { getPublicHttps } from '../src/netguard.ts'
import { ensureSelfSignedCert } from '../src/certs.ts'
import { publicNip05Resolver, resolvePublicTarget, TargetError } from '../src/target.ts'
import { pubkey, npub } from './helpers.ts'

// A loopback HTTPS server standing in for a visitor-named domain. The real
// lookup refuses loopback, so the happy paths pass a lookup that admits it
// and trust the test certificate; the refusal tests use the real one.
async function serve(
  t: test.TestContext,
  handler: (
    req: import('node:http').IncomingMessage,
    res: import('node:http').ServerResponse,
  ) => void,
): Promise<{ base: string; ca: string; hits: string[]; connections: () => number }> {
  const dir = mkdtempSync(path.join(tmpdir(), 'gopherkind-https-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const files = ensureSelfSignedCert(dir, 'localhost')
  const ca = readFileSync(files.cert, 'utf8')
  const hits: string[] = []
  const server = https.createServer({ cert: ca, key: readFileSync(files.key) }, (req, res) => {
    hits.push(req.url ?? '')
    handler(req, res)
  })
  let connections = 0
  server.on('connection', () => {
    connections += 1
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  return {
    base: `https://localhost:${(server.address() as net.AddressInfo).port}`,
    ca,
    hits,
    connections: () => connections,
  }
}

const limits = { timeoutMs: 2_000, maxBytes: 1_024 }
const admitLoopback = dnsLookup as unknown as LookupFunction

test('a host that resolves to loopback is refused before any request', async (t) => {
  const { base, ca, connections } = await serve(t, (_req, res) => res.end('{}'))
  // The certificate is trusted, so only the lookup can refuse.
  assert.equal(await getPublicHttps(`${base}/.well-known/nostr.json`, limits, { ca }), null)
  assert.equal(connections(), 0, 'no connection was opened')
})

test('an internal IP literal is refused without connecting', async (t) => {
  const { base, ca, connections } = await serve(t, (_req, res) => res.end('{}'))
  const port = new URL(base).port
  for (const host of ['127.0.0.1', '[::1]']) {
    assert.equal(await getPublicHttps(`https://${host}:${port}/x`, limits, { ca }), null, host)
  }
  assert.equal(connections(), 0, 'no connection was opened')
})

test('a 200 within the limits is returned', async (t) => {
  const { base, ca } = await serve(t, (_req, res) => res.end('{"names":{}}'))
  assert.equal(
    await getPublicHttps(`${base}/x`, limits, { lookup: admitLoopback, ca }),
    '{"names":{}}',
  )
})

test('redirects are not followed and other statuses are null', async (t) => {
  const { base, ca, hits } = await serve(t, (req, res) => {
    if (req.url === '/moved') {
      res.writeHead(302, { location: '/target' })
      res.end()
      return
    }
    if (req.url === '/target') {
      res.end('{"names":{}}')
      return
    }
    res.writeHead(404)
    res.end('{"names":{}}')
  })
  const transport = { lookup: admitLoopback, ca }
  assert.equal(await getPublicHttps(`${base}/moved`, limits, transport), null)
  assert.equal(await getPublicHttps(`${base}/missing`, limits, transport), null)
  assert.deepEqual(hits, ['/moved', '/missing'], 'the redirect target was never fetched')
})

test('an oversized body is refused, declared or not', async (t) => {
  const big = 'x'.repeat(4_096)
  const { base, ca } = await serve(t, (req, res) => {
    if (req.url === '/declared') {
      res.writeHead(200, { 'content-length': String(big.length) })
      res.end(big)
      return
    }
    // chunked, no length: the cap must trip while reading
    res.writeHead(200)
    res.write(big.slice(0, 800))
    setTimeout(() => res.end(big.slice(800)), 20)
  })
  const transport = { lookup: admitLoopback, ca }
  assert.equal(await getPublicHttps(`${base}/declared`, limits, transport), null)
  assert.equal(await getPublicHttps(`${base}/chunked`, limits, transport), null)
})

test('a server that never answers is given up at the deadline', { timeout: 5_000 }, async (t) => {
  const { base, ca } = await serve(t, () => {})
  const started = Date.now()
  assert.equal(
    await getPublicHttps(
      `${base}/slow`,
      { timeoutMs: 100, maxBytes: 1_024 },
      { lookup: admitLoopback, ca },
    ),
    null,
  )
  assert.ok(Date.now() - started < 1_500)
})

test('the public resolver asks the right URL and accepts only a hex key for that name', async () => {
  const asked: string[] = []
  const answer =
    (body: string | null): typeof getPublicHttps =>
    async (url) => {
      asked.push(url)
      return body
    }
  assert.equal(
    await publicNip05Resolver(
      'Donkey.Name@Example.ORG',
      answer(`{"names":{"Donkey.Name":"${pubkey}"}}`),
    ),
    pubkey,
  )
  assert.equal(asked[0], 'https://example.org/.well-known/nostr.json?name=Donkey.Name')
  assert.equal(await publicNip05Resolver('a@example.org', answer(null)), null)
  assert.equal(await publicNip05Resolver('a@example.org', answer('not json')), null)
  assert.equal(await publicNip05Resolver('a@example.org', answer('null')), null)
  assert.equal(
    await publicNip05Resolver('a@example.org', answer(`{"names":{"b":"${pubkey}"}}`)),
    null,
  )
  assert.equal(
    await publicNip05Resolver('a@example.org', answer('{"names":{"a":"npub1nothex"}}')),
    null,
  )
  assert.equal(
    await publicNip05Resolver('a@example.org', answer(`{"names":{"a":"${pubkey.toUpperCase()}"}}`)),
    null,
  )
  assert.equal(await publicNip05Resolver('constructor@example.org', answer('{"names":{}}')), null)
  assert.equal(await publicNip05Resolver('@example.org', answer('{}')), null)
})

test('the bridge form parses direct targets and makes a failed lookup a TargetError', async () => {
  assert.deepEqual(await resolvePublicTarget(npub), { kind: 'hole', pubkey, npub, path: '/' })
  await assert.rejects(resolvePublicTarget('someone@example.invalid'), TargetError)
})

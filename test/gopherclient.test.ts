import test from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import {
  parseProxyPath,
  proxyPath,
  parseGopherMenu,
  browseGopher,
  fetchGopher,
  gopherUrl,
} from '../src/gopherclient.ts'

test('proxy paths round-trip', () => {
  assert.deepEqual(parseProxyPath('/gopher/example.org/1/foo/bar'), {
    host: 'example.org',
    port: 70,
    type: '1',
    selector: '/foo/bar',
  })
  assert.deepEqual(parseProxyPath('/gopher/example.org:7070/0/x'), {
    host: 'example.org',
    port: 7070,
    type: '0',
    selector: '/x',
  })
  assert.deepEqual(parseProxyPath('/gopher/example.org'), {
    host: 'example.org',
    port: 70,
    type: '1',
    selector: '',
  })
  assert.equal(parseProxyPath('/notgopher/x'), null)
  assert.equal(parseProxyPath('/gopher/example.org:99999/1/'), null)

  assert.equal(
    proxyPath({ host: 'a.org', port: 70, type: '1', selector: '/x' }),
    '/gopher/a.org/1/x',
  )
  assert.equal(
    proxyPath({ host: 'a.org', port: 7070, type: '0', selector: '' }),
    '/gopher/a.org:7070/0',
  )
  // the selector round-trips through the proxy with its leading slash intact
  const rt = parseProxyPath(proxyPath({ host: 'a.org', port: 70, type: '1', selector: '/world' }))
  assert.equal(rt?.selector, '/world')
})

test('gopher menus parse into menu items', () => {
  const body = [
    'iWelcome\t-\terror.host\t1',
    '1Subdir\t/sub\tgopher.example\t70',
    '0A file\t/file.txt\tgopher.example\t70',
    'hWebsite\tURL:https://example.com\tgopher.example\t70',
    '3Something broke\t-\terror.host\t1',
    '.',
    'ignored after dot\t-\terror.host\t1',
  ].join('\r\n')
  const items = parseGopherMenu(body)
  assert.equal(items.length, 5)
  assert.deepEqual(items[0], { type: 'i', display: 'Welcome', target: { scheme: 'none' } })
  assert.deepEqual(items[1]?.target, {
    scheme: 'gopher',
    host: 'gopher.example',
    port: 70,
    itemType: '1',
    selector: '/sub',
  })
  assert.deepEqual(items[3]?.target, { scheme: 'web', url: 'https://example.com' })
  assert.equal(items[4]?.target.scheme, 'none')
})

test('gophermap links into nostr go native', async () => {
  const { npub } = await import('./helpers.ts')
  const body = [
    `1A gopherkind bridge\t/${npub}/notes\tbridge.example\t7070`,
    `hSomeone on nostr\tURL:nostr:${npub}\tbridge.example\t70`,
    'hPlain web\tURL:https://example.com\tgopher.example\t70',
    '1Plain dir\t/dir\tgopher.example\t70',
    '.',
  ].join('\r\n')
  const items = parseGopherMenu(body)
  assert.deepEqual(items[0]?.target, { scheme: 'hole', npub, path: '/notes' })
  assert.deepEqual(items[1]?.target, { scheme: 'hole', npub, path: '/' })
  assert.deepEqual(items[2]?.target, { scheme: 'web', url: 'https://example.com' })
  assert.equal(items[3]?.target.scheme, 'gopher')
})

test('type 7 search sends selector tab query', async (t) => {
  const seen: string[] = []
  const server = net.createServer((socket) => {
    socket.on('data', (chunk) => {
      seen.push(chunk.toString('utf8'))
      socket.end('0Result\t/hit.txt\tlocal.test\t70\r\n.\r\n')
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  t.after(() => server.close())
  const port = (server.address() as net.AddressInfo).port

  const res = await browseGopher({ host: '127.0.0.1', port, type: '7', selector: '/search' }, 'hay')
  assert.equal(res.kind, 'menu')
  assert.deepEqual(seen, ['/search\thay\r\n'])
})

test('browses a local gopher server end to end', async (t) => {
  const server = net.createServer((socket) => {
    socket.on('data', (chunk) => {
      const sel = chunk.toString('utf8').trim()
      if (sel === '/text') {
        socket.end('line one\r\n..dotted\r\n.\r\n')
      } else {
        socket.end('iHello\t-\terror.host\t1\r\n1Dir\t/d\tlocal.test\t70\r\n.\r\n')
      }
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  t.after(() => server.close())
  const port = (server.address() as net.AddressInfo).port

  const menu = await browseGopher({ host: '127.0.0.1', port, type: '1', selector: '' })
  assert.equal(menu.kind, 'menu')
  assert.match(menu.title, /^gopher:\/\/127\.0\.0\.1:/)
  if (menu.kind === 'menu') {
    assert.equal(menu.items.length, 2)
    assert.equal(menu.items[1]?.display, 'Dir')
  }

  const text = await browseGopher({ host: '127.0.0.1', port, type: '0', selector: '/text' })
  assert.equal(text.kind, 'text')
  if (text.kind === 'text') assert.equal(text.body, 'line one\n.dotted')
})

test('unreachable host is an error content, not a throw', async () => {
  const res = await browseGopher({ host: '127.0.0.1', port: 1, type: '1', selector: '' })
  assert.equal(res.kind, 'error')
})

test('gopherUrl rebuilds the address a target names in gopherspace', () => {
  // The page heading and the proxy's "read it directly" note both use this, so
  // they cannot drift apart and offer the reader two different addresses.
  assert.equal(
    gopherUrl({
      host: 'gopher.floodgap.com',
      port: 70,
      type: '0',
      selector: '/gopher/relevance.txt',
    }),
    'gopher://gopher.floodgap.com/0/gopher/relevance.txt',
  )
  // A non-default port is kept; the default is omitted.
  assert.equal(
    gopherUrl({ host: 'example.org', port: 7070, type: '1', selector: '' }),
    'gopher://example.org:7070/1',
  )
  // A selector without a leading slash gains one, matching the wire form.
  assert.equal(
    gopherUrl({ host: 'example.org', port: 70, type: '1', selector: 'world' }),
    'gopher://example.org/1/world',
  )
})

// The timeout turns a missing deadline into a failure rather than a hang.
test('a server that drips bytes cannot hold a fetch past its deadline', {
  timeout: 5_000,
}, async (t) => {
  const sockets = new Set<net.Socket>()
  const server = net.createServer((socket) => {
    sockets.add(socket)
    // one byte every 20 ms keeps the idle timer from ever firing
    const drip = setInterval(() => socket.write('i'), 20)
    socket.on('close', () => clearInterval(drip))
    socket.on('error', () => clearInterval(drip))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  t.after(() => {
    for (const s of sockets) s.destroy()
    server.close()
  })
  const port = (server.address() as net.AddressInfo).port
  const started = Date.now()
  await assert.rejects(
    fetchGopher(
      { host: '127.0.0.1', port, type: '1', selector: '' },
      undefined,
      undefined,
      1_000,
      512 * 1024,
      200,
    ),
    /took too long/,
  )
  assert.ok(Date.now() - started < 1_000, 'the deadline, not the idle timer, ended it')
})

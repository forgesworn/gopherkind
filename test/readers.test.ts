import test from 'node:test'
import assert from 'node:assert/strict'
import { RecentReaders, opensAsReading } from '../src/readers.ts'

test('a client is a reader once it has opened one of the bridge pages', () => {
  const readers = new RecentReaders()
  assert.equal(readers.has('198.51.100.1'), false)
  readers.note('198.51.100.1')
  assert.equal(readers.has('198.51.100.1'), true)
  assert.equal(readers.has('198.51.100.2'), false)
})

test('a reader is forgotten after a while', () => {
  let now = 0
  const readers = new RecentReaders({ ttlMs: 1_000 }, () => now)
  readers.note('a')
  now = 1_000
  assert.equal(readers.has('a'), true)
  now = 1_001
  assert.equal(readers.has('a'), false)
  // forgetting also frees the entry
  assert.equal(readers.size, 0)
})

test('the reader list is bounded, oldest first', () => {
  const readers = new RecentReaders({ max: 3 })
  for (const c of ['a', 'b', 'c']) readers.note(c)
  readers.note('a')
  readers.note('d')
  assert.equal(readers.size, 3)
  assert.equal(readers.has('b'), false)
  for (const c of ['a', 'c', 'd']) assert.equal(readers.has(c), true)
})

test('only the bridge own pages count as reading', () => {
  for (const p of ['/', '/favicon.png', '/favicon.ico', '/account', '/npub1xyz/notes']) {
    assert.equal(opensAsReading(p), true, p)
  }
  // proxied pages, the address form that leads to them, and what crawlers
  // fetch first do not
  for (const p of [
    '/gopher',
    '/gopher/',
    '/gopher/h.example/1/',
    '/go',
    '/robots.txt',
    '/healthz',
  ]) {
    assert.equal(opensAsReading(p), false, p)
  }
})

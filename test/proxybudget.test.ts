import test from 'node:test'
import assert from 'node:assert/strict'
import { ProxyBudget, DEFAULT_PROXY_LIMITS, type ProxyGrant } from '../src/proxybudget.ts'

function granted(g: ProxyGrant): () => void {
  assert.equal(g.ok, true, `expected a grant, got ${g.ok ? 'ok' : g.reason}`)
  return (g as { ok: true; release: () => void }).release
}

function refused(g: ProxyGrant): { reason: string; retryAfterSec: number } {
  assert.equal(g.ok, false, 'expected a refusal')
  return g as { ok: false; reason: string; retryAfterSec: number }
}

test('the defaults bound the proxy as a whole and each host', () => {
  assert.ok(DEFAULT_PROXY_LIMITS.maxInFlight > DEFAULT_PROXY_LIMITS.maxPerHost)
  assert.ok(DEFAULT_PROXY_LIMITS.hostPerSec > 0)
  assert.ok(DEFAULT_PROXY_LIMITS.hostBurst >= 1)
})

test('the proxy as a whole refuses past its limit until a fetch finishes', () => {
  const budget = new ProxyBudget({ maxInFlight: 2, maxPerHost: 2 })
  const a = granted(budget.acquire('one.example'))
  granted(budget.acquire('two.example'))
  const r = refused(budget.acquire('three.example'))
  assert.equal(r.reason, 'busy')
  assert.ok(r.retryAfterSec >= 1)
  a()
  granted(budget.acquire('three.example'))
  assert.equal(budget.active, 2)
})

test('one host is limited without holding up another', () => {
  const budget = new ProxyBudget({ maxInFlight: 10, maxPerHost: 1 })
  const a = granted(budget.acquire('busy.example'))
  assert.equal(refused(budget.acquire('busy.example')).reason, 'host-busy')
  granted(budget.acquire('quiet.example'))
  a()
  granted(budget.acquire('busy.example'))
})

test('host names are limited case-insensitively', () => {
  const budget = new ProxyBudget({ maxPerHost: 1 })
  granted(budget.acquire('Hole.Example'))
  assert.equal(refused(budget.acquire('hole.example')).reason, 'host-busy')
})

test('a host gets a burst, then the sustained rate, with an honest retry time', () => {
  let now = 1_000_000
  const budget = new ProxyBudget({ hostBurst: 3, hostPerSec: 0.5 }, () => now)
  for (let i = 0; i < 3; i++) granted(budget.acquire('crawled.example'))()
  const r = refused(budget.acquire('crawled.example'))
  assert.equal(r.reason, 'host-rate')
  assert.equal(r.retryAfterSec, 2)
  // other hosts are untouched
  granted(budget.acquire('other.example'))()
  now += 2_000
  granted(budget.acquire('crawled.example'))()
  assert.equal(refused(budget.acquire('crawled.example')).reason, 'host-rate')
})

test('the bucket refills no further than the burst', () => {
  let now = 0
  const budget = new ProxyBudget({ hostBurst: 2, hostPerSec: 1 }, () => now)
  granted(budget.acquire('h.example'))()
  now += 3_600_000
  granted(budget.acquire('h.example'))()
  granted(budget.acquire('h.example'))()
  assert.equal(refused(budget.acquire('h.example')).reason, 'host-rate')
})

test('a refused request spends nothing', () => {
  const budget = new ProxyBudget({ maxInFlight: 1, hostBurst: 1, hostPerSec: 0 })
  const a = granted(budget.acquire('first.example'))
  // the whole proxy is full: this must not spend second.example's only token
  assert.equal(refused(budget.acquire('second.example')).reason, 'busy')
  a()
  granted(budget.acquire('second.example'))
})

test('a host with no refill waits a minute', () => {
  const budget = new ProxyBudget({ hostBurst: 1, hostPerSec: 0 })
  granted(budget.acquire('h.example'))()
  const r = refused(budget.acquire('h.example'))
  assert.equal(r.reason, 'host-rate')
  assert.equal(r.retryAfterSec, 60)
})

test('releasing twice frees one slot, not two', () => {
  const budget = new ProxyBudget({ maxInFlight: 2, maxPerHost: 2 })
  const a = granted(budget.acquire('h.example'))
  granted(budget.acquire('h.example'))
  a()
  a()
  assert.equal(budget.active, 1)
  granted(budget.acquire('h.example'))
  assert.equal(refused(budget.acquire('h.example')).reason, 'busy')
})

test('invented host names cannot grow the bucket map without limit', () => {
  const budget = new ProxyBudget({ hostBurst: 1, hostPerSec: 0 })
  granted(budget.acquire('first.example'))()
  for (let i = 0; i < 10_001; i++) granted(budget.acquire(`h${i}.example`))()
  // first.example was the least recently seen, so it was dropped and starts
  // again with a full bucket rather than the empty one it left with
  granted(budget.acquire('first.example'))()
})

// A crawler swarm sends one or a few requests from each of hundreds of
// addresses, so every address looks like a new visitor. What sets a reader
// apart is having opened one of the bridge's own pages; the caller passes
// such a client's key, and part of each limit is held back for them.

test('a swarm of one-shot clients cannot lock a reader out of a host', () => {
  const now = 1_000_000
  const budget = new ProxyBudget({}, () => now)
  let swarm = 0
  for (let i = 0; i < 50; i++) {
    const g = budget.acquire('crawled.example')
    if (g.ok) {
      swarm += 1
      g.release()
    }
  }
  // the swarm gets the open part of the burst and no more
  assert.equal(swarm, 14)
  assert.equal(refused(budget.acquire('crawled.example')).reason, 'host-rate')
  granted(budget.acquire('crawled.example', 'reader-1'))()
  // the held-back part is for readers only
  assert.equal(refused(budget.acquire('crawled.example')).reason, 'host-rate')
})

test('one reader cannot take the whole held-back part', () => {
  const now = 1_000_000
  const budget = new ProxyBudget({}, () => now)
  for (let i = 0; i < 14; i++) granted(budget.acquire('crawled.example'))()
  for (let i = 0; i < 4; i++) granted(budget.acquire('crawled.example', 'greedy'))()
  const r = refused(budget.acquire('crawled.example', 'greedy'))
  assert.equal(r.reason, 'host-rate')
  assert.ok(r.retryAfterSec >= 1)
  granted(budget.acquire('crawled.example', 'other-reader'))()
})

test('every grant to a host still fits its burst and rate', () => {
  let now = 1_000_000
  const budget = new ProxyBudget({}, () => now)
  let total = 0
  let toReaders = 0
  const seconds = 600
  for (let tick = 0; tick < seconds * 10; tick++) {
    now += 100
    // a swarm request every tick, and a request from one of fifty readers
    // every second
    const g = budget.acquire('crawled.example')
    if (g.ok) {
      total += 1
      g.release()
    }
    if (tick % 10 === 0) {
      const r = budget.acquire('crawled.example', `reader-${tick % 50}`)
      if (r.ok) {
        total += 1
        toReaders += 1
        r.release()
      }
    }
  }
  const { hostBurst, hostPerSec } = DEFAULT_PROXY_LIMITS
  // the reserve is carved out of the host's limit, not added to it
  assert.ok(total <= hostBurst + hostPerSec * seconds, `${total} grants`)
  assert.ok(toReaders >= 60, `${toReaders} reached readers`)
})

test('a reader may use the fetch slots held back at a busy host', () => {
  const budget = new ProxyBudget()
  for (let i = 0; i < 3; i++) granted(budget.acquire('slow.example'))
  assert.equal(refused(budget.acquire('slow.example')).reason, 'host-busy')
  granted(budget.acquire('slow.example', 'reader-1'))
  assert.equal(refused(budget.acquire('slow.example', 'reader-2')).reason, 'host-busy')
})

test('a reader may use the fetch slots held back when the proxy is full', () => {
  const budget = new ProxyBudget({ maxInFlight: 10 })
  for (let i = 0; i < 7; i++) granted(budget.acquire(`h${i}.example`))
  assert.equal(refused(budget.acquire('next.example')).reason, 'busy')
  for (let i = 0; i < 3; i++) granted(budget.acquire('next.example', `reader-${i}`))
  assert.equal(refused(budget.acquire('next.example', 'reader-9')).reason, 'busy')
})

test('limits too small to split are not split', () => {
  const budget = new ProxyBudget({ maxInFlight: 3, maxPerHost: 3, hostBurst: 3 })
  for (let i = 0; i < 3; i++) granted(budget.acquire('h.example'))
  assert.equal(refused(budget.acquire('h.example', 'reader')).reason, 'host-rate')
})

test('readers cannot grow the per-reader map without limit', () => {
  const now = 1_000_000
  const budget = new ProxyBudget({}, () => now)
  for (let i = 0; i < 14; i++) granted(budget.acquire('crawled.example'))()
  granted(budget.acquire('crawled.example', 'first-reader'))()
  for (let i = 0; i < 20_000; i++) budget.acquire(`h${i % 3}.example`, `reader-${i}`)
  assert.ok(budget.tracked <= 30_000, `${budget.tracked} entries`)
})

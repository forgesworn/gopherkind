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

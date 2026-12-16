import test from 'node:test'
import assert from 'node:assert/strict'
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import type { Event, Filter } from 'nostr-tools'
import { HoleStore, type PoolLike } from '../src/fetch.ts'

// A crawl reads many authors, each through the outbox relays they list. The
// store closes a relay outside the bridge's own set once nothing has used it
// for a short while, and never closes the bridge's own relays.

const sk = generateSecretKey()
const pk = getPublicKey(sk)
const now = Math.floor(Date.now() / 1000)
const relayList: Event = finalizeEvent(
  { kind: 10002, created_at: now, tags: [['r', 'wss://outbox.example']], content: '' },
  sk,
)
const IDLE = 100
const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

function fakePool(gate?: (filter: Filter) => Promise<void> | undefined): PoolLike & {
  closed: string[]
} {
  const closed: string[] = []
  return {
    closed,
    async querySync(_relays: string[], filter: Filter) {
      await gate?.(filter)
      return filter.kinds?.includes(10002) ? [relayList] : []
    },
    publish: (relays: string[]) => relays.map(() => Promise.resolve('ok')),
    async ensureRelay() {
      return { onnotice: () => {} }
    },
    close(relays: string[]) {
      closed.push(...relays)
    },
    destroy() {},
  }
}

const outbox = (closed: string[]): string[] => closed.filter((url) => url.includes('outbox'))
const bridge = (closed: string[]): string[] => closed.filter((url) => url.includes('bridge'))

test('an outside relay is closed once idle, and the bridge relays never are', async () => {
  const pool = fakePool()
  const store = new HoleStore(['wss://bridge.example'], pool, undefined, { idleRelayCloseMs: IDLE })
  await store.doc(pk, '/a')
  assert.deepEqual(pool.closed, [], 'nothing closes while the page may still need it')
  await wait(IDLE * 2)
  assert.equal(outbox(pool.closed).length, 1, 'the outbox relay was closed once')
  assert.equal(bridge(pool.closed).length, 0, 'the bridge relay stays open')
  store.close()
})

test('a relay still in use by another read is not closed', async () => {
  let release!: () => void
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  const pool = fakePool((filter) =>
    filter['#d']?.includes('/slow') && filter.kinds?.includes(31436) ? held : undefined,
  )
  const store = new HoleStore(['wss://bridge.example'], pool, undefined, { idleRelayCloseMs: IDLE })
  const slow = store.doc(pk, '/slow')
  await store.doc(pk, '/fast')
  await wait(IDLE * 2)
  assert.deepEqual(outbox(pool.closed), [], 'the slow read still holds it')
  release()
  await slow
  await wait(IDLE * 2)
  assert.equal(outbox(pool.closed).length, 1)
  store.close()
})

test('using a relay again before it closes keeps it open', async () => {
  const pool = fakePool()
  const store = new HoleStore(['wss://bridge.example'], pool, undefined, { idleRelayCloseMs: IDLE })
  await store.doc(pk, '/a')
  await wait(IDLE / 2)
  await store.doc(pk, '/b')
  await wait(IDLE * 0.7)
  assert.deepEqual(outbox(pool.closed), [], 'the second read restarted the idle time')
  await wait(IDLE)
  assert.equal(outbox(pool.closed).length, 1)
  store.close()
})

test('closing the store cancels pending closes', async () => {
  const pool = fakePool()
  const store = new HoleStore(['wss://bridge.example'], pool, undefined, { idleRelayCloseMs: IDLE })
  await store.doc(pk, '/a')
  store.close()
  await wait(IDLE * 2)
  assert.deepEqual(pool.closed, [])
})

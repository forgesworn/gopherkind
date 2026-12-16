// Limits on the HTTP bridge's gopherspace proxy.
//
// Every proxied page is fetched from somebody else's server on the reader's
// behalf, so a crawler walking one hole's URLs through a bridge loads that
// server and the bridge together. A swarm of thousands of addresses sending
// about one request each never trips the per-visitor limit, so these limits
// hold whoever is asking: per remote host, and for the proxy as a whole. A
// refusal costs no DNS lookup and no connection, and the whole-proxy limit
// also bounds the memory held by fetches in flight.

export interface ProxyLimits {
  // Proxy fetches in flight at once, across every host.
  maxInFlight: number
  // Fetches in flight at once to one host.
  maxPerHost: number
  // Requests to one host before the sustained rate applies.
  hostBurst: number
  // Sustained requests per second to one host.
  hostPerSec: number
  // Share of each limit above held back for readers: clients that have
  // opened one of the bridge's own pages (see readers.ts). A swarm of fresh
  // addresses can then drain only the rest. The share is carved out of each
  // limit, never added to it, so a host is spared exactly as much as before.
  readerShare: number
  // Each reader's own allowance from the held-back part, per host, so one
  // reader cannot take all of it.
  readerBurst: number
  readerPerSec: number
}

export const DEFAULT_PROXY_LIMITS: ProxyLimits = {
  maxInFlight: 24,
  maxPerHost: 4,
  hostBurst: 20,
  hostPerSec: 0.5,
  readerShare: 0.3,
  readerBurst: 4,
  readerPerSec: 0.1,
}

// `busy`: the proxy as a whole is full. `host-busy`: that host already has
// its share of fetches in flight. `host-rate`: that host has had its share of
// requests for now.
export type ProxyRefusal = 'busy' | 'host-busy' | 'host-rate'

export type ProxyGrant =
  { ok: true; release: () => void } | { ok: false; reason: ProxyRefusal; retryAfterSec: number }

interface Bucket {
  tokens: number
  at: number
}

// The part of each limit held back for readers. A limit whose share rounds
// down to nothing is not split, and without a held-back burst there is no
// held-back rate either.
interface Reserve {
  inFlight: number
  perHost: number
  burst: number
  perSec: number
}

const MAX_BUCKETS = 10_000

export class ProxyBudget {
  private limits: ProxyLimits
  private reserve: Reserve
  private now: () => number
  private inFlight = 0
  private perHost = new Map<string, number>()
  // Per host: the part anyone may use, and the part held back for readers.
  private buckets = new Map<string, Bucket>()
  private reserved = new Map<string, Bucket>()
  // Per reader and host: that reader's allowance from the held-back part.
  private readerBuckets = new Map<string, Bucket>()

  constructor(limits: Partial<ProxyLimits> = {}, now: () => number = Date.now) {
    this.limits = { ...DEFAULT_PROXY_LIMITS, ...limits }
    this.now = now
    const share = Math.min(Math.max(this.limits.readerShare, 0), 1)
    const held = (n: number): number => Math.floor(n * share)
    const burst = held(this.limits.hostBurst)
    this.reserve = {
      inFlight: held(this.limits.maxInFlight),
      perHost: held(this.limits.maxPerHost),
      burst,
      perSec: burst > 0 ? this.limits.hostPerSec * share : 0,
    }
  }

  // `reader` is the key of a client that has opened one of the bridge's own
  // pages lately, or undefined for anyone else.
  acquire(rawHost: string, reader?: string): ProxyGrant {
    // Host names are case-insensitive, so one host must not get a bucket per
    // spelling.
    const host = rawHost.toLowerCase()
    const { maxInFlight, maxPerHost, hostBurst, hostPerSec, readerBurst, readerPerSec } =
      this.limits
    const r = this.reserve
    const openPerSec = hostPerSec - r.perSec
    const open = this.refill(this.buckets, host, hostBurst - r.burst, openPerSec)
    // A reader falls back on the held-back part, within its own allowance.
    let held: Bucket | undefined
    let own: Bucket | undefined
    if (reader !== undefined && r.burst > 0) {
      held = this.refill(this.reserved, host, r.burst, r.perSec)
      own = this.refill(this.readerBuckets, `${reader} ${host}`, readerBurst, readerPerSec)
    }
    const fromOpen = open.tokens >= 1
    const fromHeld =
      !fromOpen && held !== undefined && own !== undefined && held.tokens >= 1 && own.tokens >= 1
    if (!fromOpen && !fromHeld) {
      let wait = waitFor(open, openPerSec)
      if (held !== undefined && own !== undefined) {
        wait = Math.min(wait, Math.max(waitFor(held, r.perSec), waitFor(own, readerPerSec)))
      }
      return { ok: false, reason: 'host-rate', retryAfterSec: wait }
    }
    const isReader = reader !== undefined
    if (this.inFlight >= maxInFlight - (isReader ? 0 : r.inFlight)) {
      return { ok: false, reason: 'busy', retryAfterSec: 10 }
    }
    const running = this.perHost.get(host) ?? 0
    if (running >= maxPerHost - (isReader ? 0 : r.perHost)) {
      return { ok: false, reason: 'host-busy', retryAfterSec: 10 }
    }

    if (fromOpen) open.tokens -= 1
    else if (held !== undefined && own !== undefined) {
      held.tokens -= 1
      own.tokens -= 1
    }
    this.inFlight += 1
    this.perHost.set(host, running + 1)
    let released = false
    return {
      ok: true,
      release: () => {
        if (released) return
        released = true
        this.inFlight -= 1
        const left = (this.perHost.get(host) ?? 1) - 1
        if (left <= 0) this.perHost.delete(host)
        else this.perHost.set(host, left)
      },
    }
  }

  // Fetches in flight now, for tests and diagnostics.
  get active(): number {
    return this.inFlight
  }

  // Buckets held now, for tests and diagnostics.
  get tracked(): number {
    return this.buckets.size + this.reserved.size + this.readerBuckets.size
  }

  // Bounded, least recently used first, so a scan of invented host names or
  // reader keys cannot grow a map without limit.
  private refill(map: Map<string, Bucket>, key: string, burst: number, perSec: number): Bucket {
    const now = this.now()
    let bucket = map.get(key)
    if (bucket) {
      map.delete(key)
      bucket.tokens = Math.min(burst, bucket.tokens + ((now - bucket.at) / 1000) * perSec)
      bucket.at = now
    } else {
      bucket = { tokens: burst, at: now }
    }
    map.set(key, bucket)
    while (map.size > MAX_BUCKETS) {
      const oldest = map.keys().next().value
      if (oldest === undefined) break
      map.delete(oldest)
    }
    return bucket
  }
}

// Seconds until a bucket holds a whole token again; a minute if it never will.
function waitFor(bucket: Bucket, perSec: number): number {
  if (bucket.tokens >= 1) return 1
  const wait = perSec > 0 ? Math.ceil((1 - bucket.tokens) / perSec) : 60
  return Math.max(1, wait)
}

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
}

export const DEFAULT_PROXY_LIMITS: ProxyLimits = {
  maxInFlight: 24,
  maxPerHost: 4,
  hostBurst: 20,
  hostPerSec: 0.5,
}

// `busy`: the proxy as a whole is full. `host-busy`: that host already has
// its share of fetches in flight. `host-rate`: that host has had its share of
// requests for now.
export type ProxyRefusal = 'busy' | 'host-busy' | 'host-rate'

export type ProxyGrant =
  | { ok: true; release: () => void }
  | { ok: false; reason: ProxyRefusal; retryAfterSec: number }

interface Bucket {
  tokens: number
  at: number
}

export class ProxyBudget {
  private limits: ProxyLimits
  private now: () => number
  private inFlight = 0
  private perHost = new Map<string, number>()
  private buckets = new Map<string, Bucket>()
  private maxBuckets = 10_000

  constructor(limits: Partial<ProxyLimits> = {}, now: () => number = Date.now) {
    this.limits = { ...DEFAULT_PROXY_LIMITS, ...limits }
    this.now = now
  }

  acquire(rawHost: string): ProxyGrant {
    // Host names are case-insensitive, so one host must not get a bucket per
    // spelling.
    const host = rawHost.toLowerCase()
    const { maxInFlight, maxPerHost, hostPerSec } = this.limits
    const bucket = this.refill(host)
    if (bucket.tokens < 1) {
      const wait = hostPerSec > 0 ? Math.ceil((1 - bucket.tokens) / hostPerSec) : 60
      return { ok: false, reason: 'host-rate', retryAfterSec: Math.max(1, wait) }
    }
    if (this.inFlight >= maxInFlight) return { ok: false, reason: 'busy', retryAfterSec: 10 }
    const running = this.perHost.get(host) ?? 0
    if (running >= maxPerHost) return { ok: false, reason: 'host-busy', retryAfterSec: 10 }

    bucket.tokens -= 1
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

  // Bounded, least recently used first, so a scan of invented host names
  // cannot grow the map without limit.
  private refill(host: string): Bucket {
    const now = this.now()
    const { hostBurst, hostPerSec } = this.limits
    let bucket = this.buckets.get(host)
    if (bucket) {
      this.buckets.delete(host)
      bucket.tokens = Math.min(hostBurst, bucket.tokens + ((now - bucket.at) / 1000) * hostPerSec)
      bucket.at = now
    } else {
      bucket = { tokens: hostBurst, at: now }
    }
    this.buckets.set(host, bucket)
    while (this.buckets.size > this.maxBuckets) {
      const oldest = this.buckets.keys().next().value
      if (oldest === undefined) break
      this.buckets.delete(oldest)
    }
    return bucket
  }
}

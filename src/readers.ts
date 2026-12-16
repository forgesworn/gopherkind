// Clients that have lately opened one of the bridge's own pages.
//
// A crawler swarm walking gopherspace through the bridge sends one or a few
// requests from each of hundreds of addresses, so its addresses look like new
// visitors and drain each remote host's budget for everyone. On the reference
// bridge on 16 December 2026, none of the 824 addresses that fetched proxied
// pages in five minutes opened anything else; a person reaches the proxy from
// the bridge's own pages, and their browser fetches the bridge's icon. The
// proxy holds part of its budget back for such readers (see proxybudget.ts).
//
// This is a bar, not a wall: a crawler that opens a bridge page first is a
// reader too, and each reader then gets only a small share of what is held
// back. Kept in memory only, bounded, and forgotten after half an hour.

export interface ReaderOptions {
  // How long one bridge page keeps a client a reader.
  ttlMs: number
  // Most clients remembered at once; the least recently seen go first.
  max: number
}

export const DEFAULT_READER_OPTIONS: ReaderOptions = { ttlMs: 30 * 60_000, max: 20_000 }

export class RecentReaders {
  private options: ReaderOptions
  private now: () => number
  private seen = new Map<string, number>()

  constructor(options: Partial<ReaderOptions> = {}, now: () => number = Date.now) {
    this.options = { ...DEFAULT_READER_OPTIONS, ...options }
    this.now = now
  }

  note(client: string): void {
    this.seen.delete(client)
    this.seen.set(client, this.now())
    while (this.seen.size > this.options.max) {
      const oldest = this.seen.keys().next().value
      if (oldest === undefined) break
      this.seen.delete(oldest)
    }
  }

  has(client: string): boolean {
    const at = this.seen.get(client)
    if (at === undefined) return false
    if (this.now() - at > this.options.ttlMs) {
      this.seen.delete(client)
      return false
    }
    return true
  }

  // Clients remembered now, for tests and diagnostics.
  get size(): number {
    return this.seen.size
  }
}

// Whether opening this (decoded) path makes a client a reader. Proxied pages
// do not, nor does the address form that leads to them, nor the files a
// crawler fetches before anything else.
export function opensAsReading(path: string): boolean {
  if (path === '/gopher' || path.startsWith('/gopher/')) return false
  return path !== '/go' && path !== '/robots.txt' && path !== '/healthz'
}

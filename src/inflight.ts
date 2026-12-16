// One cap on relay-backed pages in flight at once, shared by every frontend.
//
// Every npub is a hole, and every hole links to more npubs (mentions,
// follows, threads), so a bridge's hole pages are an endless URL space that
// reads Nostr relays for each page not already cached. A crawler spread
// across many addresses never trips the per-visitor limits, and a bridge
// that started a relay read for every request it received would hold an
// unbounded amount of work and send the relays it reads as many queries as
// the crawler liked. Cached pages finish at once and give their place
// straight back; past the cap a frontend answers busy at once, in its own
// protocol, without touching a relay.
//
// The cap is shared, so one client could fill it and refuse everyone else.
// Each client therefore gets a share: at most a few pages in flight per
// address (an IPv6 /64 counts as one), across every frontend. A swarm that
// sends one request per address is held by the shared cap alone; a single
// heavy client is held by its share and told to slow down.

export const DEFAULT_HOLE_PAGES_IN_FLIGHT = 16
export const DEFAULT_HOLE_PAGES_PER_CLIENT = 4

// A page that has not finished by then gives its place back and is answered
// busy, so reads that never settle cannot fill the cap for good. Relay reads
// carry their own shorter waits; this is the backstop.
export const HOLE_PAGE_DEADLINE_MS = 30_000

// The bridge's cap is full.
export const BUSY: unique symbol = Symbol('busy')
// This client already has its share of pages in flight.
export const CLIENT_BUSY: unique symbol = Symbol('client busy')
export type Refusal = typeof BUSY | typeof CLIENT_BUSY

export function isRefusal(value: unknown): value is Refusal {
  return value === BUSY || value === CLIENT_BUSY
}

// What `limited` needs: take a place, or say why not.
export interface HoleGate {
  enter(): (() => void) | Refusal
}

export class InFlightLimit implements HoleGate {
  private max: number
  private perClient: number
  private count = 0
  private clients = new Map<string, number>()

  constructor(max = DEFAULT_HOLE_PAGES_IN_FLIGHT, perClient = DEFAULT_HOLE_PAGES_PER_CLIENT) {
    this.max = max
    this.perClient = perClient
  }

  // A release function, or why the page may not start. A client over its
  // share is refused first, so the heavy client hears it is the cause.
  enter(client?: string): (() => void) | Refusal {
    const held = client === undefined ? 0 : (this.clients.get(client) ?? 0)
    if (client !== undefined && held >= this.perClient) return CLIENT_BUSY
    if (this.count >= this.max) return BUSY
    this.count += 1
    if (client !== undefined) this.clients.set(client, held + 1)
    let released = false
    return () => {
      if (released) return
      released = true
      this.count -= 1
      if (client === undefined) return
      const left = (this.clients.get(client) ?? 1) - 1
      if (left > 0) this.clients.set(client, left)
      else this.clients.delete(client)
    }
  }

  // The older form: a release function, or null for any refusal.
  tryEnter(client?: string): (() => void) | null {
    const entered = this.enter(client)
    return typeof entered === 'function' ? entered : null
  }

  // This limit as seen by one client, for a frontend to hand its handlers.
  forClient(client: string): HoleGate {
    return { enter: () => this.enter(client) }
  }

  get active(): number {
    return this.count
  }

  // Clients with pages in flight; never more than the pages themselves.
  get clientsActive(): number {
    return this.clients.size
  }
}

// Run `work` inside the limit, or return the refusal without running it.
// Work that outlives the deadline is answered BUSY and its place given back;
// it keeps running, since a relay read cannot be cancelled, but no longer
// counts. An absent limit means none, for tests and embedders that bring
// their own.
export async function limited<T>(
  limit: HoleGate | undefined,
  work: () => Promise<T>,
  deadlineMs = HOLE_PAGE_DEADLINE_MS,
): Promise<T | Refusal> {
  if (limit === undefined) return work()
  const release = limit.enter()
  if (typeof release !== 'function') return release
  let timer: ReturnType<typeof setTimeout> | undefined
  const expired = new Promise<typeof BUSY>((resolve) => {
    timer = setTimeout(() => resolve(BUSY), deadlineMs)
  })
  try {
    return await Promise.race([work(), expired])
  } finally {
    clearTimeout(timer)
    release()
  }
}

// Scope a frontend's limit to one client for one request. A bare HoleGate
// (a test double, or an embedder's own) is used as it is.
export function gateFor(
  limit: InFlightLimit | HoleGate | undefined,
  client: string,
): HoleGate | undefined {
  return limit instanceof InFlightLimit ? limit.forClient(client) : limit
}

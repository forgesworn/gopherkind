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
// The cap has no key: a crawl through one frontend refuses readers on every
// frontend while it lasts, authored and cached pages included. That is the
// price of keeping the bridge and the relays it reads within bounds.

export const DEFAULT_HOLE_PAGES_IN_FLIGHT = 16

// A page that has not finished by then gives its place back and is answered
// busy, so reads that never settle cannot fill the cap for good. Relay reads
// carry their own shorter waits; this is the backstop.
export const HOLE_PAGE_DEADLINE_MS = 30_000

export class InFlightLimit {
  private max: number
  private count = 0

  constructor(max = DEFAULT_HOLE_PAGES_IN_FLIGHT) {
    this.max = max
  }

  // A release function, or null when the cap is reached.
  tryEnter(): (() => void) | null {
    if (this.count >= this.max) return null
    this.count += 1
    let released = false
    return () => {
      if (released) return
      released = true
      this.count -= 1
    }
  }

  get active(): number {
    return this.count
  }
}

export const BUSY: unique symbol = Symbol('busy')

// Run `work` inside the limit, or return BUSY without running it. Work that
// outlives the deadline is answered BUSY and its place given back; it keeps
// running, since a relay read cannot be cancelled, but no longer counts. An
// absent limit means none, for tests and embedders that bring their own.
export async function limited<T>(
  limit: InFlightLimit | undefined,
  work: () => Promise<T>,
  deadlineMs = HOLE_PAGE_DEADLINE_MS,
): Promise<T | typeof BUSY> {
  if (limit === undefined) return work()
  const release = limit.tryEnter()
  if (release === null) return BUSY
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

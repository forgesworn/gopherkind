import { SimplePool } from 'nostr-tools/pool'
import { normalizeURL } from 'nostr-tools/utils'
import type { Event, Filter } from 'nostr-tools'
import { TtlLru } from './lru.ts'
import {
  DOC_KIND,
  PROFILE_KIND,
  NOTE_KIND,
  CONTACTS_KIND,
  RELAY_LIST_KIND,
  LONG_FORM_KIND,
  DELETE_KIND,
  docPath,
  expirationTimestamp,
  currentDocument,
  currentReplacement,
  isExpired,
  isNewerEvent,
  parseDocument,
  tagValue,
  writeRelays,
} from './protocol.ts'
import { PAGE, type TimeCursor } from './virtual.ts'
import { publicRelayUrls, trustRelayUrls } from './netguard.ts'

const MINUTE = 60_000

// Relay hints come from other people's documents; a hole cannot make the
// bridge fan a query out across an unbounded relay set.
const MAX_HINTS = 4

interface CachedPeople {
  values: string[]
  expiration: number | null
}

interface CachedFollower {
  pubkey: string
  expiration: number | null
}

// The subset of SimplePool the store uses, so tests can inject a fake and
// exercise the fetch/dedupe/expiry logic without a network.
export interface PoolLike {
  querySync(relays: string[], filter: Filter, opts: { maxWait: number }): Promise<Event[]>
  publish(relays: string[], event: Event): Promise<string>[]
  ensureRelay(url: string): Promise<{ onnotice: (() => void) | ((msg: string) => void) }>
  // Drop these relays' connections. Optional so simple test doubles can skip it.
  close?(relays: string[]): void
  destroy(): void
}

export interface HoleStoreOptions {
  idleRelayCloseMs?: number
}

// How long a relay outside the bridge's own set may sit unused before its
// connection is closed. Long enough that one page's several reads of an
// author share a connection, short enough that a crawl over many authors
// does not leave a socket open to every relay any of them lists.
export const IDLE_RELAY_CLOSE_MS = 15_000

function relayKey(url: string): string {
  try {
    return normalizeURL(url)
  } catch {
    return url
  }
}

export interface ThreadView {
  focus: Event
  ancestors: Event[]
  replies: Event[]
}

// Fetches events from relays with bounded TTL caches so gopher clients
// hammering menus don't hammer relays. One-shot queries only; no live
// subscriptions.
export class HoleStore {
  private pool: PoolLike
  private relays: string[]
  private filterUntrustedRelays: (urls: readonly string[]) => Promise<string[]>
  private docsCache = new TtlLru<Event | null>(500, MINUTE)
  private holeCache = new TtlLru<Event[]>(100, MINUTE)
  private profileCache = new TtlLru<Event | null>(200, 5 * MINUTE)
  private notesCache = new TtlLru<Event[]>(100, 2 * MINUTE)
  private interactionsCache = new TtlLru<Event[]>(200, 2 * MINUTE)
  private threadCache = new TtlLru<ThreadView | null>(200, 2 * MINUTE)
  private articlesCache = new TtlLru<Event[]>(100, 2 * MINUTE)
  private articleCache = new TtlLru<Event | null>(500, 2 * MINUTE)
  private eventCache = new TtlLru<Event | null>(500, 10 * MINUTE)
  private searchCache = new TtlLru<Event[]>(200, MINUTE)
  private contactsCache = new TtlLru<CachedPeople>(100, 5 * MINUTE)
  private followersCache = new TtlLru<CachedFollower[]>(100, 5 * MINUTE)
  private feedCache = new TtlLru<Event[]>(50, MINUTE)
  private relayListCache = new TtlLru<{ relays: string[]; expiration: number | null }>(
    200,
    10 * MINUTE,
  )
  private hintCache = new TtlLru<string[]>(200, 30 * MINUTE)
  private noticesSilenced = false
  private ownRelays: Set<string>
  private relayUses = new Map<string, number>()
  private idleRelayTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private idleRelayCloseMs: number

  constructor(
    relays: string[],
    pool?: PoolLike,
    filterUntrustedRelays?: (urls: readonly string[]) => Promise<string[]>,
    options: HoleStoreOptions = {},
  ) {
    this.relays = relays
    this.ownRelays = new Set(relays.map(relayKey))
    this.idleRelayCloseMs = options.idleRelayCloseMs ?? IDLE_RELAY_CLOSE_MS
    trustRelayUrls(relays)
    this.pool = pool ?? new SimplePool()
    // Injected pools are test doubles which do not open sockets. Preserve their
    // deterministic relay fixtures unless a test supplies its own guard.
    this.filterUntrustedRelays =
      filterUntrustedRelays ?? (pool === undefined ? publicRelayUrls : async (urls) => [...urls])
  }

  private async query(filter: Filter, maxWait: number, relays = this.relays): Promise<Event[]> {
    try {
      await this.silenceNotices()
      return await this.usingRelays(relays, () => this.pool.querySync(relays, filter, { maxWait }))
    } catch {
      return []
    }
  }

  // Relays outside the bridge's own set are opened to read, or publish for,
  // one author: an outbox relay or a remembered hint. SimplePool keeps every
  // connection it opens until the process ends, so count the operations
  // using each such relay and close its connection once it has sat unused
  // for idleRelayCloseMs. The bridge's own relays stay open.
  private async usingRelays<T>(relays: readonly string[], work: () => Promise<T>): Promise<T> {
    const outside = [...new Set(relays.map(relayKey))].filter((url) => !this.ownRelays.has(url))
    for (const url of outside) {
      const timer = this.idleRelayTimers.get(url)
      if (timer !== undefined) {
        clearTimeout(timer)
        this.idleRelayTimers.delete(url)
      }
      this.relayUses.set(url, (this.relayUses.get(url) ?? 0) + 1)
    }
    try {
      return await work()
    } finally {
      for (const url of outside) {
        const left = (this.relayUses.get(url) ?? 1) - 1
        if (left > 0) {
          this.relayUses.set(url, left)
          continue
        }
        this.relayUses.delete(url)
        const timer = setTimeout(() => {
          this.idleRelayTimers.delete(url)
          if (!this.relayUses.has(url)) this.pool.close?.([url])
        }, this.idleRelayCloseMs)
        timer.unref?.()
        this.idleRelayTimers.set(url, timer)
      }
    }
  }

  // NIP-19 relay hints from an nprofile/naddr link. A gopher selector has
  // nowhere to carry them, so a hint seen while rendering a menu is
  // remembered here and widens the read set when the visitor follows the
  // link. Untrusted input: callers pass them through safeRelayUrls first,
  // and only a bounded number per author is kept.
  addRelayHints(pubkey: string, relays: string[]): void {
    if (relays.length === 0) return
    const merged = union(this.hintCache.get(pubkey) ?? [], relays).slice(0, MAX_HINTS)
    this.hintCache.set(pubkey, merged)
  }

  // NIP-65 outbox: an author's events live on their own write relays, which
  // the bridge may not carry. Resolve the author's kind 10002 list from the
  // bridge relays, then read that author from the bridge relays UNION their
  // write relays UNION any relay hints seen for them, so a hole is found
  // wherever it was actually published. Falls back to the bridge relays
  // alone when no list is found.
  private async authorRelays(pubkey: string): Promise<string[]> {
    const hinted = this.hintCache.get(pubkey) ?? []
    const hit = this.relayListCache.get(pubkey)
    if (hit !== undefined) {
      const current = hit.expiration === null || hit.expiration > Math.floor(Date.now() / 1000)
      const untrusted = await this.filterUntrustedRelays(union(current ? hit.relays : [], hinted))
      return union(this.relays, untrusted)
    }
    const events = await this.query(
      { kinds: [RELAY_LIST_KIND], authors: [pubkey], limit: 1 },
      3000,
      union(this.relays, hinted),
    )
    const newest = latest(events)
    const write = newest ? writeRelays(newest) : []
    this.relayListCache.set(pubkey, {
      relays: write,
      expiration: newest ? expirationTimestamp(newest) : null,
    })
    const untrusted = await this.filterUntrustedRelays(union(write, hinted))
    return union(this.relays, untrusted)
  }

  // Relays without NIP-50 answer a `search` filter with a NOTICE, which
  // nostr-tools logs to the console by default. That is normal traffic,
  // not something a user needs to read.
  private async silenceNotices(): Promise<void> {
    if (this.noticesSilenced) return
    this.noticesSilenced = true
    await Promise.allSettled(
      this.relays.map(async (url) => {
        const relay = await this.pool.ensureRelay(url)
        relay.onnotice = () => {}
      }),
    )
  }

  async doc(pubkey: string, path: string): Promise<Event | null> {
    const key = `${pubkey}|${path}`
    const hit = this.docsCache.get(key)
    if (hit !== undefined) return currentEvent(hit)
    const relays = await this.authorRelays(pubkey)
    const coordinate = `${DOC_KIND}:${pubkey}:${path}`
    const [events, deletions] = await Promise.all([
      this.query({ kinds: [DOC_KIND], authors: [pubkey], '#d': [path] }, 4000, relays),
      this.query({ kinds: [DELETE_KIND], authors: [pubkey], '#a': [coordinate] }, 4000, relays),
    ])
    const candidate = currentDocument(
      events.filter((event) => tagValue(event, 'd') === path),
      Math.floor(Date.now() / 1000),
    )
    const value = candidate !== null && documentDeleted(candidate, deletions) ? null : candidate
    this.docsCache.set(key, value)
    return value
  }

  async hole(pubkey: string): Promise<Event[]> {
    const hit = this.holeCache.get(pubkey)
    if (hit !== undefined) return currentEvents(hit)
    const relays = await this.authorRelays(pubkey)
    const [events, deletions] = await Promise.all([
      this.query({ kinds: [DOC_KIND], authors: [pubkey], limit: 500 }, 6000, relays),
      this.query({ kinds: [DELETE_KIND], authors: [pubkey], limit: 500 }, 6000, relays),
    ])
    const byPath = new Map<string, Event[]>()
    for (const ev of events) {
      const coordinate = tagValue(ev, 'd')
      if (coordinate === undefined) continue
      const revisions = byPath.get(coordinate)
      if (revisions) revisions.push(ev)
      else byPath.set(coordinate, [ev])
    }
    const now = Math.floor(Date.now() / 1000)
    const value = [...byPath.values()]
      .map((revisions) => currentDocument(revisions, now))
      .filter((ev): ev is Event => ev !== null)
      .filter((event) => !documentDeleted(event, deletions))
      .sort((a, b) => docPath(a).localeCompare(docPath(b)))
    this.holeCache.set(pubkey, value)
    return value
  }

  async profile(pubkey: string): Promise<Event | null> {
    const hit = this.profileCache.get(pubkey)
    if (hit !== undefined) return currentEvent(hit)
    const events = await this.query(
      { kinds: [PROFILE_KIND], authors: [pubkey], limit: 1 },
      4000,
      await this.authorRelays(pubkey),
    )
    const value = latest(events)
    this.profileCache.set(pubkey, value)
    return value
  }

  // A composite cursor preserves every same-second event while still giving
  // the generated path a stable, exclusive boundary.
  async notes(pubkey: string, before?: TimeCursor): Promise<Event[]> {
    const key = before === undefined ? pubkey : `${pubkey}|${before.createdAt}|${before.id}`
    const hit = this.notesCache.get(key)
    if (hit !== undefined) return currentEvents(hit)
    const events = await this.query(
      {
        kinds: [NOTE_KIND],
        authors: [pubkey],
        limit: 500,
        ...(before ? { until: before.createdAt } : {}),
      },
      6000,
      await this.authorRelays(pubkey),
    )
    const now = Math.floor(Date.now() / 1000)
    const value = dedupeById(events)
      .filter((ev) => !isExpired(ev, now))
      .filter((ev) => !ev.tags.some((t) => t[0] === 'e'))
      .filter((ev) => before === undefined || isAfterCursor(ev, before))
      .sort(eventOrder)
      .slice(0, PAGE)
    this.notesCache.set(key, value)
    return value
  }

  private async interactions(
    pubkey: string,
    kind: 'replies' | 'mentions',
    before?: TimeCursor,
  ): Promise<Event[]> {
    const key = `${kind}|${pubkey}${before ? `|${before.createdAt}|${before.id}` : ''}`
    const hit = this.interactionsCache.get(key)
    if (hit !== undefined) return currentEvents(hit)
    const events = await this.query(
      {
        kinds: [NOTE_KIND],
        '#p': [pubkey],
        limit: 500,
        ...(before ? { until: before.createdAt } : {}),
      },
      6000,
      await this.authorRelays(pubkey),
    )
    const wantsReplies = kind === 'replies'
    const now = Math.floor(Date.now() / 1000)
    const value = dedupeById(events)
      .filter((event) => event.kind === NOTE_KIND)
      .filter((event) => !isExpired(event, now))
      .filter((event) => event.tags.some((tag) => tag[0] === 'p' && tag[1] === pubkey))
      .filter((event) => event.tags.some((tag) => tag[0] === 'e') === wantsReplies)
      .filter((event) => before === undefined || isAfterCursor(event, before))
      .sort(eventOrder)
      .slice(0, PAGE)
    this.interactionsCache.set(key, value)
    return value
  }

  async replies(pubkey: string, before?: TimeCursor): Promise<Event[]> {
    return this.interactions(pubkey, 'replies', before)
  }

  async mentions(pubkey: string, before?: TimeCursor): Promise<Event[]> {
    return this.interactions(pubkey, 'mentions', before)
  }

  async articles(pubkey: string, before?: TimeCursor): Promise<Event[]> {
    const key = before === undefined ? pubkey : `${pubkey}|${before.createdAt}|${before.id}`
    const hit = this.articlesCache.get(key)
    if (hit !== undefined) return currentEvents(hit)
    const relays = await this.authorRelays(pubkey)
    const events = await this.query(
      {
        kinds: [LONG_FORM_KIND],
        authors: [pubkey],
        limit: 500,
        ...(before ? { until: before.createdAt } : {}),
      },
      6000,
      relays,
    )
    const now = Math.floor(Date.now() / 1000)
    let byD = newestByIdentifier(events)
    if (before !== undefined && byD.size > 0) {
      // An archive relay can return an old revision once `until` excludes the
      // current one. Re-query the candidate coordinates without the cursor and
      // keep only genuine current winners. One batched query retains deep
      // pagination without an N+1 request per article.
      const current = newestByIdentifier(
        await this.query(
          {
            kinds: [LONG_FORM_KIND],
            authors: [pubkey],
            '#d': [...byD.keys()],
            limit: 500,
          },
          6000,
          relays,
        ),
      )
      byD = new Map(
        [...byD].filter(([identifier, candidate]) => current.get(identifier)?.id === candidate.id),
      )
    }
    const value = [...byD.values()]
      .filter((ev) => !isExpired(ev, now))
      .filter((ev) => before === undefined || isAfterCursor(ev, before))
      .sort(eventOrder)
      .slice(0, PAGE)
    this.articlesCache.set(key, value)
    return value
  }

  async article(pubkey: string, d: string): Promise<Event | null> {
    const key = `${pubkey}|${d}`
    const hit = this.articleCache.get(key)
    if (hit !== undefined) return currentEvent(hit)
    const events = await this.query(
      { kinds: [LONG_FORM_KIND], authors: [pubkey], '#d': [d] },
      4000,
      await this.authorRelays(pubkey),
    )
    const value = latest(events)
    this.articleCache.set(key, value)
    return value
  }

  async event(id: string): Promise<Event | null> {
    const hit = this.eventCache.get(id)
    if (hit !== undefined) {
      // A cached event can expire within its TTL; re-check on every hit.
      if (hit && isExpired(hit, Math.floor(Date.now() / 1000))) return null
      return hit
    }
    const events = await this.query({ ids: [id] }, 4000)
    const candidate = events[0] ?? null
    const value =
      candidate && !isExpired(candidate, Math.floor(Date.now() / 1000)) ? candidate : null
    this.eventCache.set(id, value)
    return value
  }

  async note(pubkey: string, id: string): Promise<Event | null> {
    const hit = this.eventCache.get(id)
    if (hit !== undefined) {
      const current = currentEvent(hit)
      return current?.kind === NOTE_KIND && current.pubkey === pubkey ? current : null
    }
    const events = await this.query(
      { ids: [id], kinds: [NOTE_KIND], authors: [pubkey] },
      4000,
      await this.authorRelays(pubkey),
    )
    const candidate = events.find(
      (event) => event.id === id && event.kind === NOTE_KIND && event.pubkey === pubkey,
    )
    const value = candidate ? currentEvent(candidate) : null
    this.eventCache.set(id, value)
    return value
  }

  async thread(pubkey: string, id: string): Promise<ThreadView | null> {
    const key = `${pubkey}|${id}`
    const hit = this.threadCache.get(key)
    if (hit !== undefined) {
      if (hit === null) return null
      return {
        focus: hit.focus,
        ancestors: currentEvents(hit.ancestors),
        replies: currentEvents(hit.replies),
      }
    }
    const focus = await this.note(pubkey, id)
    if (focus === null) {
      this.threadCache.set(key, null)
      return null
    }
    const refs = threadReferences(focus)
    const contextIds = [
      ...new Set(
        [refs.root, refs.parent].filter((value): value is string => value !== null && value !== id),
      ),
    ]
    const replyRefs = [...new Set([refs.root ?? id, id])]
    const relays = union(this.relays, await this.authorRelays(pubkey))
    const [context, replies] = await Promise.all([
      contextIds.length === 0
        ? Promise.resolve([])
        : this.query(
            { ids: contextIds, kinds: [NOTE_KIND], limit: contextIds.length },
            4000,
            relays,
          ),
      this.query({ kinds: [NOTE_KIND], '#e': replyRefs, limit: 500 }, 6000, relays),
    ])
    const now = Math.floor(Date.now() / 1000)
    const byId = new Map(
      context
        .filter((event) => contextIds.includes(event.id))
        .filter((event) => event.kind === NOTE_KIND && !isExpired(event, now))
        .map((event) => [event.id, event]),
    )
    const ancestors = contextIds
      .map((contextId) => byId.get(contextId))
      .filter((event): event is Event => event !== undefined)
    const replyEvents = dedupeById(replies)
      .filter((event) => event.kind === NOTE_KIND && event.id !== id)
      .filter((event) => !isExpired(event, now))
      .filter((event) =>
        event.tags.some((tag) => tag[0] === 'e' && replyRefs.includes(tag[1] ?? '')),
      )
      .filter((event) => !contextIds.includes(event.id))
      .sort((a, b) => a.created_at - b.created_at || a.id.localeCompare(b.id))
      .slice(0, 100)
    const value = { focus, ancestors, replies: replyEvents }
    this.threadCache.set(key, value)
    return value
  }

  // NIP-50. Relays without search support return nothing; the router
  // merges these results with its own client-side grep.
  async searchRelays(pubkey: string, q: string): Promise<Event[]> {
    const key = `${pubkey}|${q}`
    const hit = this.searchCache.get(key)
    if (hit !== undefined) return currentEvents(hit)
    const events = await this.query(
      { kinds: [DOC_KIND, NOTE_KIND, LONG_FORM_KIND], authors: [pubkey], search: q, limit: 30 },
      4000,
      await this.authorRelays(pubkey),
    )
    const now = Math.floor(Date.now() / 1000)
    const value = collapseSearchResults(events).filter((ev) => !isExpired(ev, now))
    this.searchCache.set(key, value)
    return value
  }

  async contacts(pubkey: string): Promise<string[]> {
    const hit = this.contactsCache.get(pubkey)
    if (hit !== undefined) {
      return hit.expiration === null || hit.expiration > Math.floor(Date.now() / 1000)
        ? hit.values
        : []
    }
    const events = await this.query(
      { kinds: [CONTACTS_KIND], authors: [pubkey], limit: 1 },
      4000,
      await this.authorRelays(pubkey),
    )
    const newest = latest(events)
    const value = newest
      ? [...new Set(newest.tags.filter((t) => t[0] === 'p' && t[1]).map((t) => t[1] as string))]
      : []
    this.contactsCache.set(pubkey, {
      values: value,
      expiration: newest ? expirationTimestamp(newest) : null,
    })
    return value
  }

  // Everyone whose contact list mentions this pubkey. Relays only know
  // what they carry, so this is a sample rather than a true count.
  async followers(pubkey: string): Promise<string[]> {
    const hit = this.followersCache.get(pubkey)
    if (hit !== undefined) return currentFollowers(hit)
    const events = await this.query({ kinds: [CONTACTS_KIND], '#p': [pubkey], limit: 300 }, 6000)
    const now = Math.floor(Date.now() / 1000)
    const newestByAuthor = new Map<string, Event>()
    for (const ev of events) {
      const prev = newestByAuthor.get(ev.pubkey)
      if (!prev || isNewerEvent(ev, prev)) newestByAuthor.set(ev.pubkey, ev)
    }
    const value = [...newestByAuthor.values()]
      .filter((ev) => !isExpired(ev, now) && ev.tags.some((t) => t[0] === 'p' && t[1] === pubkey))
      .map((ev) => ({ pubkey: ev.pubkey, expiration: expirationTimestamp(ev) }))
    this.followersCache.set(pubkey, value)
    return currentFollowers(value)
  }

  async profilesBatch(pubkeys: string[]): Promise<Map<string, Event>> {
    const out = new Map<string, Event>()
    const missing: string[] = []
    for (const pk of new Set(pubkeys)) {
      const hit = this.profileCache.get(pk)
      if (hit === undefined) missing.push(pk)
      else {
        const current = currentEvent(hit)
        if (current) out.set(pk, current)
      }
    }
    if (missing.length > 0) {
      const events = await this.query({ kinds: [PROFILE_KIND], authors: missing }, 4000)
      const byPk = new Map<string, Event>()
      for (const ev of events) {
        const prev = byPk.get(ev.pubkey)
        if (!prev || isNewerEvent(ev, prev)) byPk.set(ev.pubkey, ev)
      }
      const now = Math.floor(Date.now() / 1000)
      for (const pk of missing) {
        const candidate = byPk.get(pk) ?? null
        const ev = candidate && !isExpired(candidate, now) ? candidate : null
        this.profileCache.set(pk, ev)
        if (ev) out.set(pk, ev)
      }
    }
    return out
  }

  async feedNotes(pubkeys: string[]): Promise<Event[]> {
    if (pubkeys.length === 0) return []
    const key = pubkeySetKey(pubkeys)
    const hit = this.feedCache.get(key)
    if (hit !== undefined) return currentEvents(hit)
    const events = await this.query({ kinds: [NOTE_KIND], authors: pubkeys, limit: 100 }, 6000)
    const value = dedupeById(events)
      .filter((ev) => !isExpired(ev, Math.floor(Date.now() / 1000)))
      .filter((ev) => !ev.tags.some((t) => t[0] === 'e'))
      .sort(eventOrder)
      .slice(0, 30)
    this.feedCache.set(key, value)
    return value
  }

  async publish(ev: Event): Promise<number> {
    const results = await Promise.allSettled(this.pool.publish(this.relays, ev))
    return results.filter((r) => r.status === 'fulfilled').length
  }

  async publishForAuthor(ev: Event): Promise<{ accepted: number; total: number }> {
    const relays = await this.authorRelays(ev.pubkey)
    const results = await this.usingRelays(relays, () =>
      Promise.allSettled(this.pool.publish(relays, ev)),
    )
    return {
      accepted: results.filter((result) => result.status === 'fulfilled').length,
      total: relays.length,
    }
  }

  invalidateDocument(pubkey: string, path: string): void {
    this.docsCache.delete(`${pubkey}|${path}`)
    this.holeCache.delete(pubkey)
  }

  close(): void {
    for (const timer of this.idleRelayTimers.values()) clearTimeout(timer)
    this.idleRelayTimers.clear()
    this.pool.destroy()
  }
}

function documentDeleted(document: Event, deletions: Event[]): boolean {
  const coordinate = `${DOC_KIND}:${document.pubkey}:${docPath(document)}`
  return deletions.some(
    (deletion) =>
      deletion.kind === DELETE_KIND &&
      deletion.pubkey === document.pubkey &&
      !isExpired(deletion, Math.floor(Date.now() / 1000)) &&
      deletion.created_at >= document.created_at &&
      deletion.tags.some(
        (tag) =>
          (tag[0] === 'e' && tag[1] === document.id) || (tag[0] === 'a' && tag[1] === coordinate),
      ),
  )
}

function latest(events: Event[]): Event | null {
  return currentReplacement(events, Math.floor(Date.now() / 1000))
}

function currentEvent(ev: Event | null): Event | null {
  return ev && !isExpired(ev, Math.floor(Date.now() / 1000)) ? ev : null
}

function currentEvents(events: Event[]): Event[] {
  const now = Math.floor(Date.now() / 1000)
  return events.filter((ev) => !isExpired(ev, now))
}

function currentFollowers(entries: CachedFollower[]): string[] {
  const now = Math.floor(Date.now() / 1000)
  return entries
    .filter((entry) => entry.expiration === null || entry.expiration > now)
    .map((entry) => entry.pubkey)
}

function eventOrder(a: Event, b: Event): number {
  return b.created_at - a.created_at || a.id.localeCompare(b.id)
}

function isAfterCursor(ev: Event, cursor: TimeCursor): boolean {
  return (
    ev.created_at < cursor.createdAt || (ev.created_at === cursor.createdAt && ev.id > cursor.id)
  )
}

function collapseSearchResults(events: Event[]): Event[] {
  const byKey = new Map<string, Event>()
  const ordinary: Event[] = []
  for (const ev of dedupeById(events)) {
    let key: string | null = null
    if (ev.kind === DOC_KIND) {
      const identifier = tagValue(ev, 'd')
      if (identifier === undefined) continue
      key = `${DOC_KIND}:${ev.pubkey}:${identifier}`
    } else if (ev.kind === LONG_FORM_KIND) {
      const d = tagValue(ev, 'd')
      if (d === undefined) continue
      key = `${LONG_FORM_KIND}:${ev.pubkey}:${d}`
    }
    if (key === null) {
      ordinary.push(ev)
      continue
    }
    const prev = byKey.get(key)
    if (!prev || isNewerEvent(ev, prev)) byKey.set(key, ev)
  }
  return [
    ...ordinary,
    ...[...byKey.values()].filter(
      (event) => event.kind !== DOC_KIND || parseDocument(event) !== null,
    ),
  ]
}

function newestByIdentifier(events: Event[]): Map<string, Event> {
  const byIdentifier = new Map<string, Event>()
  for (const event of events) {
    const identifier = tagValue(event, 'd')
    if (identifier === undefined) continue
    const previous = byIdentifier.get(identifier)
    if (previous === undefined || isNewerEvent(event, previous)) {
      byIdentifier.set(identifier, event)
    }
  }
  return byIdentifier
}

// Stable key for a set of follow pubkeys: order-independent, collision-free
// across different sets (the previous length+first-8 key aliased them).
function pubkeySetKey(pubkeys: string[]): string {
  let h = 5381
  for (const pk of [...pubkeys].sort()) {
    for (let i = 0; i < pk.length; i++) h = ((h << 5) + h + pk.charCodeAt(i)) | 0
  }
  return `${pubkeys.length}:${(h >>> 0).toString(36)}`
}

function dedupeById(events: Event[]): Event[] {
  const byId = new Map<string, Event>()
  for (const ev of events) byId.set(ev.id, ev)
  return [...byId.values()]
}

function threadReferences(event: Event): { root: string | null; parent: string | null } {
  const refs = event.tags.filter(
    (tag) => tag[0] === 'e' && typeof tag[1] === 'string' && /^[0-9a-f]{64}$/.test(tag[1]),
  )
  const markedRoot = refs.find((tag) => tag[3] === 'root')?.[1] ?? null
  const markedParent = refs.find((tag) => tag[3] === 'reply')?.[1] ?? null
  const unmarked = refs.filter((tag) => tag[3] === undefined).map((tag) => tag[1] as string)
  return {
    root: markedRoot ?? unmarked[0] ?? null,
    parent: markedParent ?? unmarked.at(-1) ?? null,
  }
}

function union(a: string[], b: string[]): string[] {
  return [...new Set([...a, ...b])]
}

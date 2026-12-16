# Changelog

## 0.16.21 (2026-12-16)

- A crawl through the gopherspace proxy can no longer lock readers out of a
  host. The proxy's limits per remote host and in total are shared, so a
  swarm of addresses walking one host used them all and every reader of that
  host got `429` until the swarm moved on. Part of each limit (30%) is now
  held back for clients that have opened one of the bridge's own pages in the
  last half hour, each with up to 4 pages from a host and then one every ten
  seconds. On the reference bridge on 16 December 2026, none of the 824
  addresses fetching proxied pages in five minutes opened anything else. The
  held-back part comes out of each limit, so a host is spared as much as
  before; the open part a swarm can use is 14 requests to a host, then 0.35 a
  second. Reader addresses are held in memory only, at most 20,000, for half
  an hour. A crawler that opens a bridge page first gets the same small share
  as anyone.

## 0.16.20 (2026-12-16)

- Gemini now drops a client that connects but does not finish the TLS
  handshake within 10 s. Node's handshake timeout only reports the failure and
  leaves the socket open, so until now such a client was held for as long as
  it stayed connected, and no rate limit applies before the handshake. Any
  other failure before the handshake completes now closes the socket too.

## 0.16.19 (2026-12-16)

- The project's own relay is no longer a default relay. It has refused
  anonymous reads since October, and a bridge holds no key to sign in with,
  so every read through the default relays waited about five seconds for its
  refusal. On the reference bridge an uncached hole page took 5 to 10 s with
  it and 0.4 to 1.1 s without. The defaults are now Damus, nos.lol and Primal;
  `--relay` still sets any list, and a hole should also be published to a
  relay its author runs or trusts that serves anonymous reads.

## 0.16.18 (2026-12-16)

- A Gemini client that disconnects during the TLS handshake is closed at once
  again. 0.16.17 kept the server's side open from the moment a client
  connected, so such a client was held until the two-minute handshake timeout
  instead of being closed. The server's side now stays open only once the
  handshake is done.
- Correction to the 0.16.17 entry: not every netcat closes its own side by
  default. The macOS one does; the OpenBSD one, which most Linux systems ship,
  does so only with `-N` or `-q`.

## 0.16.17 (2026-12-16)

- A gopher or Gemini client that closes its own side of the connection once
  it has sent its request now gets its reply. Both servers used to close the
  connection as soon as the client did, so the reply to any page not ready at
  once, such as an uncached hole page, was lost and the client saw an empty
  answer; netcat does this by default. A client that closes before sending a
  whole request is still closed straight away.

## 0.16.16 (2026-12-16)

- Each client now gets a share of the cap on hole pages: at most 4 pages that
  read relays at once per address, across gopher, Gemini and HTTP together,
  with an IPv6 /64 counted as one address. Over its share a client is told to
  slow down (HTTP `429` with `Retry-After`, Gemini `44`, gopher a type 3 error
  starting `slow down:`), while other readers keep their places. On the
  reference bridge the shared cap of 16 kept filling and a quarter of requests
  for the project's own hole were refused, while two Gemini clients, each
  admitted at about one request a second, were its heaviest traffic.

## 0.16.15 (2026-12-16)

- The bridge now closes its connection to a relay outside its own set once
  nothing has used it for 15 seconds. Reading an author goes through the
  relays that author lists for publishing, and through relay hints from links,
  and the relay pool kept every such connection open until the process
  ended. Crawled across many authors, the reference bridge held 145
  connections to 110 relays after 25 minutes, and the number only grew. The
  bridge's own relays stay open, and a relay another read is still using is
  not closed.

## 0.16.14 (2026-12-16)

- Connections the gopher and Gemini servers refuse for sending too fast are now
  closed properly. The refusal was written but the socket was never read, so
  the server never learned that the client had gone and kept the socket's
  descriptor, and the memory behind it, for the life of the process: one per
  refused connection. One Gemini client on the reference bridge made about 2
  connections a second against a limit of 1 a second, and the bridge reached
  483 MiB of its 512 MiB limit 41 minutes after starting. A refused gopher client that reset the connection
  also crashed the process. The refused request is now read and discarded,
  errors are handled, and the socket is destroyed after 5 seconds if the client
  never closes.

## 0.16.13 (2026-12-16)

- NIP-05 lookups that the HTTP frontend makes for a visitor (`/go` and
  `/name@domain`) no longer use the library's fetch. The bridge resolves the
  visitor's domain itself and refuses loopback, private and link-local
  addresses at connection time, as the gopher proxy does, and refuses such
  an address written as an IP literal before connecting. It ignores
  redirects, gives up after 5 seconds and refuses an answer larger than
  256 KiB. Only a 64-character lowercase hex key for the exact name is
  accepted. The CLI keeps the library's lookup, since its user fetches on
  their own behalf.

## 0.16.12 (2026-12-16)

- Hole pages now share one cap across gopher, Gemini and HTTP: at most 16
  pages that read Nostr relays are built at once. Every npub is a hole and
  every hole links to more npubs, so a crawler can walk a bridge's hole pages
  without end, and each page not already cached reads several relays. Past
  the cap the bridge answers at once without reading a relay: HTTP `503` with
  `Retry-After`, Gemini `44` (slow down), gopher a type 3 error starting
  `busy:`. Cached pages give their place back at once, and the welcome, about
  and `robots.txt` pages are not limited. A page still unfinished after 30
  seconds is answered busy and gives its place back, so reads that never
  settle cannot fill the cap for good. NIP-05 lookups on the HTTP frontend
  (`/go` and `/name@domain`) share the same cap.
- The cap has no key. While a crawl fills it, readers on every frontend are
  refused too, authored and cached pages included, until it eases.

## 0.16.11 (2026-12-16)

- The HTTP bridge's gopherspace proxy now limits its fetches per remote host
  and in total, whoever is asking. A crawler swarm of thousands of addresses,
  about one request each, walked a gopher game's endless move URLs through a
  public bridge at about 700 a second: the per-visitor limit never saw it, the
  bridge sat at its CPU limit and kept restarting, and every request also
  landed on the game's own server. A host now gets 20 requests and then one every two
  seconds, with at most 4 fetches to it and 24 in all at once. Past those
  limits the bridge answers at once with `429` or `503`, a `Retry-After` and
  the page's `gopher://` address, before any DNS lookup or connection.
- A gopher fetch now ends after 20 seconds in all, not only after 10 seconds
  of silence, so a server that drips bytes cannot hold a place in the
  proxy's limits.
- Every reply from the proxy now carries `X-Robots-Tag: noindex, nofollow`,
  for crawlers that arrive by a link rather than through `robots.txt`.

## 0.16.10 (2026-12-10)

- `serve --http-behind-proxy` now runs with `--no-identity`. A public bridge
  behind a TLS proxy could keep sign-in off only by dropping the proxy
  option, and then every request arrived from the proxy's address, so all
  visitors shared one rate limit (60 requests, refilling at two a second) and
  a busy bridge answered most of them with 429. Proxy mode with sign-in off
  serves read-only pages and limits each visitor by the single client address
  the proxy supplies, as proxy mode with sign-in already did.

## 0.16.9 (2026-12-10)

Dependency updates only; the behaviour is as in 0.16.8.

- `ws` 8.23.1. Earlier versions answered every ping with a pong and set no
  limit, so a relay that flooded the bridge with pings could exhaust its
  memory ([GHSA-37g9-w4hg-h9qr](https://github.com/advisories/GHSA-37g9-w4hg-h9qr)).
- `ip-address` 10.7.7, which only the SOCKS client uses. The advisories
  against 10.7.3 and earlier are about classifying addresses, which
  gopherkind does not use it for, so audits are the reason it moves.
- `socks-proxy-agent` 10.1.0 (from 8.0.5), which carries the `--proxy` route.

## 0.16.8 (2026-08-07)

- relay connections can be routed through a SOCKS5 proxy with `--proxy
  socks5h://host:port` or `GOPHERKIND_PROXY`, so a reader or bridge no longer
  hands its network location to every relay it queries. socks5h is enforced
  so DNS, and any `.onion` relay name, resolves at the proxy. Trusted local
  development relays are still dialled directly. When a proxy is active the
  connection-time DNS guard cannot run, so untrusted relay URLs keep only
  the hostname-level internal-address check. docs/privacy.md states the whole
  threat model: what is public by design, what relays and bridges can
  observe, and what this tool does not claim to be

- the project page reads on a phone. Two things broke below about 372px: the
  card grid asked for a 22rem minimum track, which is wider than a phone, so
  the floor could not shrink and the whole page scrolled sideways with the
  text cut off at the right edge; and the architecture diagram is 860 units
  wide, so it scaled to roughly a third and put its labels near 4px. The grid
  minimums are now `min(22rem,100%)`, and below 48rem a portrait version of
  the same diagram is swapped in, capped in width so its labels stay near
  their true size. The landscape diagram is untouched, so nothing about the
  desktop page changes. The bridge itself already held up: its chrome
  reflows and its fixed-width gopher content scrolls inside its own `pre`,
  which is the only correct answer when a profile banner is SGR block art
  that must not reflow

## 0.16.7 (2026-08-07)

- `post` takes `--as npub1...` and refuses to sign as anyone else. The signer
  that answers is whichever bunker happens to be running, so announcing from
  the wrong identity was silent and easy: publish one thing as a project key,
  leave the bunker up, post a note, and the note goes out under the project
  rather than under you. `publish` and `unpublish` have refused a mismatch
  since 0.16.2 and there was never a reason for `post` not to

## 0.16.6 (2026-08-07)

- permit SGR colour in menu display text, and forbid every other control there.
  0.16.3 removed a colour carve-out on the grounds that RFC 1436 asks the
  display field to hold only printable characters. Gopherspace disagrees:
  `gopher://baud.baby/1/` builds its root menu out of truecolour SGR info
  lines, and a bridge on the strict rule rendered them as literal escape text,
  so proxying a real hole mangled it. A link still carries no control character
  of any kind, because a link is parsed and acted upon while a display is only
  shown. Conformance fixture v3 pins both halves and the independent Python
  client agrees
- colour the hole banner again, foreground only. The version before 0.16.3 set
  a background on every cell and so painted a near-black slab across a light
  terminal; this one colours the glyphs and leaves the background alone, which
  is how baud.baby's art sits happily on any theme. `tools/halfblock.mjs`
  gained `--ink=R,G,B`

## 0.16.5 (2026-08-07)

- make the published entry point executable. `tsc` writes `dist/cli.js` at
  0644, so the tarball carried it that way and `npx gopherkind` died with
  "Permission denied". A global install worked, which is what hid it: `npm
  install` chmods a bin target on the way in and npx does not. The build now
  sets the bit, so the mode is right in the tarball itself rather than
  depending on which installer a reader happened to use

## 0.16.4 (2026-08-07)

- only sign the documents that actually changed. `publish` asked the signer for
  every document in the directory every time, so correcting one typo in a
  nine-document hole cost nine signatures, and on a hardware signer that is
  nine button presses. It now asks the relays what they already hold, compares
  content, type and title, and signs only what differs. Publishing this
  project's own hole after the banner change drops from nine signatures to one.
  Nothing is skipped when the relays cannot be reached, because not knowing
  what is published is not the same as knowing it is current; `--expire` still
  signs everything, since republishing is how a document's life is extended;
  and `--force` is there for when you want the old behaviour
- `--dry-run` no longer costs a full set of signatures before printing what it
  would have done. It signs the changed set, which is usually nothing

## 0.16.3 (2026-08-07)

Includes everything tagged as 0.16.2, which never reached the registry: its
release event was dropped, so the publish never ran. Install 0.16.3 to get both.

- keep terminal control characters out of menu records. A record whose display
  held only SGR colour was being treated as valid and keeping its link, with
  the escapes going straight onto the gopher wire. SPEC.md says a display
  carries no control character and that such a record becomes information text
  with the controls replaced by spaces and no link, so the reference
  implementation was contradicting the kind it proposes. RFC 1436 asks for the
  same thing, recommending the display field hold only printable characters
  "since many different clients will be using it", and Gemini puts styling
  "under the exclusive control of the rendering user agent". Colour in a type 0
  body is untouched and still becomes inert styling over HTTP, which is where
  `docs/bridge-profile.md` always said it belonged
- render the hole banner as monochrome half-block art. `█`, `▀`, `▄` and a
  space are a complete two-pixels-per-cell alphabet for a 1-bit source, so the
  doubled vertical resolution that made the face work survives without an
  escape anywhere. The banner drops from 4117 bytes to 1960, and a background
  left as a space takes the reader's own terminal colour rather than painting a
  dark rectangle onto a light theme
- give the spec a motivation section and the filter examples a client needs:
  one REQ for a whole hole, one narrowed by `#d` for a single document
- fail the build when a release tag never reached the registry. This is what
  0.16.2 needed and did not have: the check cannot live in the release workflow,
  because a workflow that does not fire cannot fail, so it runs in ci and on a
  daily schedule and compares the tags against what npm actually serves

## 0.16.2 (2026-08-06)

- install from the registry. gopherkind is on npm as of 0.16.1, so
  `npm install --global gopherkind` replaces the git install everywhere it was
  documented, and `npx gopherkind` runs it without installing at all
- record that the one-time npm bootstrap needs `--provenance=false`. The
  documented command could never have worked: `publishConfig.provenance` is
  true, which is right for every release through the workflow and fatal on a
  workstation, where npm finds no provider and fails before uploading
- name NIP-5A (static websites) as the closest existing work in the spec's
  rationale, replacing a vague reference to the nsite family whose kind 34128
  is now legacy. Three differences: text inline rather than Blossom blob
  hashes, one event per document rather than a path manifest, and gopher item
  types for clients with no HTML parser

## 0.16.1 (2026-08-06)

- stop calling this the public bridge. The about page argues that a hole
  outlives any one host, then linked gopherkind.com as "the public bridge on
  the web"; the definite article quietly contradicts the argument, on all four
  surfaces. It is "a" public bridge now, with running your own beside it, and
  the pitch states the strongest true version outright: no bridge is
  load-bearing, the command line client reads relays directly, so a hole is
  readable with no bridge at all, and every bridge announces itself on its own
  key, so no operator's list is the list

## 0.16.0 (2026-08-06)

- stop building a page description out of ASCII art. Banners, rules and
  boxes are ordinary info lines, and gopherspace is fond of all three, so the
  first line of a hole is as likely to be box-drawing as prose. The bridge now
  takes the first lines that read like sentences, rejoins wrapped paragraphs
  and cuts on a word boundary. This is what search results and every shared
  link render, and the project's own front page was previewing as a wall of
  punctuation
- serve the bridge's own icons and a share image, so a link to a hole previews
  as something recognisable and a tab has an icon. They are inlined into the
  build rather than read from disk, so a self-hosted bridge is complete on its
  own without static files configured beside it
- allow `img-src 'self'` in the content security policy, which the icons need.
  Rendered hole content is escaped text, so no document can introduce an image,
  and a remote one could not be fetched even if it did
- serve the project page from `gopherkind.com/project/` in the reference
  deployment, with the GitHub Pages copy kept as a mirror pointing at it. The
  project had two front doors competing for its own name

## 0.15.3 (2026-08-06)

- say what the hole opener actually accepts. It has always resolved a
  `gopher://` URL or a bare gopher host as well as an npub or NIP-05 name, but
  the label and placeholder only mentioned npubs, so nobody would guess that
  typing `baud.baby` works

## 0.15.2 (2026-08-06)

- tell a reader when a page came from gopherspace through the proxy, and give
  them the original address to open with a gopher client. The proxy exists
  because browsers stopped speaking gopher, not because the bridge wants to sit
  in the middle, so leaving it should be one copy and paste
- share one address builder between the proxied page heading and that note, so
  the two cannot drift apart and offer different addresses

## 0.15.1 (2026-08-06)

- put the hole opener above the home hole rather than below it. A visitor who
  did not come to read that particular hole wants their own, or someone
  else's, and should not have to scroll a whole front page to find the way

## 0.15.0 (2026-08-06)

- link addresses written inside a type 0 document on the HTTP frontend. RFC
  1436 gives text files no link structure, so an address in prose is just
  prose; a browser reader reasonably expects to follow it. `gopher://`
  addresses route through the built-in proxy so they work in a browser, only
  http, https, gopher and gemini are ever emitted as an href, and sentence
  punctuation is not swallowed into the address
- add the relevance essay to the project hole as a real menu item, because in
  gopher a link belongs in a menu

## 0.14.0 (2026-08-06)

- add `--home <npub>`: serve that hole's own root menu in place of the welcome
  page on gopher, Gemini and HTTP, so a bridge's front door is content. Reading
  anyone else and managing your own pages stay on the same page, and an
  unreachable or malformed home falls back to the generic welcome
- add relay.trotters.cc to the default relay set. A general-purpose relay may
  refuse an unfamiliar kind: relay.damus.io rejects every kind 31436 document,
  so a hole published only to the popular set can be unreadable through them
- give the project hole ASCII art derived from the logo

- carry the project's own hole in `hole/`, published with
  `gopherkind publish hole`: what it is, why gopher on Nostr, getting started,
  questions, the protocol in brief, funding, and a phlog. `test/hole.test.ts`
  fails the build on a dead same-hole link, an unsignably large document or a
  file the manifest forgot
- document the kindmap trap that a line with no tab loses one leading `i`,
  because that is how a gophermap marks an information record. Found by
  publishing prose which began with the word "it"
- give the project its own Nostr identity,
  `npub18y4d9g6gjc8n6vkqdq0wphh5zzt6zna9tleyvhwzw063pvr5p4fsv05p0s`, rather
  than publishing its pages from the maintainer's key and replacing that
  person's hole root with a product page on every bridge. The key is a
  deterministic nsec-tree leaf, so it is a separate identity without being a
  separate secret; it lives behind a NIP-46 signer like any other, because
  gopherkind refuses raw secret keys including its own
- serve the project's NIP-05 name statically from the reference Caddyfile,
  since who owns a name at a hostname is the operator's claim rather than
  something relay data can answer. Validated with `caddy validate`, and the
  route checked for the JSON body and the CORS header NIP-05 requires
- first publication of `hole/` is pending: the npub renders as an empty
  virtual hole until then

## 0.13.0 (2026-08-06)

### The case, served in its own medium

- serve one `/about` document on gopher, Gemini and HTTP, built from the same
  `Content` value, explaining what a gopherkind hole is and why a document
  should outlive its host; it needs no identity on any surface
- link it from every welcome page, and print the same page from the terminal
  with `gopherkind why` or the `why` command inside the interactive browser

### Command line

- add `gopherkind version` (`--version`, `-v`), read from the package manifest
  so the stripped source and the compiled entry always agree
- add `gopherkind help` (`--help`, `-h`) alongside the existing usage output

### Documentation

- add a documentation hub, a getting-started guide, an FAQ, a troubleshooting
  guide, the long-form case for gopher on Nostr, and a support page which says
  what funding buys and what it will never buy
- add a static home page under `site/`, published to GitHub Pages, with no
  JavaScript and no third-party requests
- document the `/about` route in the bridge profile, and ship the whole `docs`
  directory in the npm package

### Repository

- add issue and pull request templates, a code of conduct, and an
  `npm run check` shortcut for the full lint, typecheck and coverage gate

## 0.12.1 (2026-08-04)

### Fixed

- restore rich ANSI menu artwork when both its signing request and signed
  response fit the safe 20 KiB NIP-44 plaintext step, after eliminating the
  hardware signer's large-frame and response-copy memory spikes; encrypted
  envelopes remain below 32 KiB

## 0.12.0 (2026-08-04)

### Page management

- turn the signed-in `/me` page into an owner workspace which lists every
  authored page with direct view, edit and deletion-request actions
- prefill the publisher from the current signed event and lock its exact path
  while editing, so republishing updates the intended page in place
- add confirmed page deletion with both event and address references, hide
  revisions covered by a NIP-09 request, and allow a later republish to restore
  the same path
- send deletion requests to the author's NIP-65 write relays as well as the
  configured bridge relays
- expose edit, deletion and all-pages actions while viewing one of your own
  authored pages

## 0.11.3 (2026-08-04)

### Fixed

- cap remote signing requests at 1.5 KiB so NIP-44 padding and the signed
  response envelope stay below the practical 4 KiB transport boundary on
  constrained hardware signers
- preserve inert ANSI SGR colour in signed kindmap displays across Gopher and
  HTTP rendering, while removing it cleanly from Gemini and page metadata

## 0.11.2 (2026-08-04)

### Fixed

- keep both the encrypted NIP-46 request and its larger signed response within
  portable 32 KiB hardware-signer frames, instead of checking only the relay
  event ceiling

## 0.11.1 (2026-08-04)

### Fixed

- reject oversized relay-backed signing requests before invoking NIP-46 or a
  browser extension, with a clear prompt to reduce the page instead of waiting
  for a remote `signEvent` timeout

## 0.11.0 (2026-08-04)

### Navigation

- add a persistent `my hole` link to the signed-in HTTP navigation and account
  page, backed by a session-aware `/me` redirect to the viewer's npub
- make the signed-in home page say that an identity is connected and offer a
  direct route into its hole

### Appearance

- follow the browser's light or dark preference by default and add an explicit
  theme switch to every HTTP page
- remember the visitor's theme choice locally while retaining a JavaScript-free
  system-theme fallback

## 0.10.1 (2026-08-04)

### Publishing guidance

- explain text pages and menu pages by what they let someone make before
  introducing the kindmap protocol name
- show exact path examples and a copyable kindmap covering text, menu, search
  and website links in the JavaScript-free publishing form
- keep public retention and exact-path replacement explicit, then suggest the
  relevant next step after a text page or menu is published

### Gopher proxy

- render safe ANSI SGR colours and text attributes from traditional Gopher
  menus as inert HTML styling instead of printing terminal escape fragments
- discard cursor movement, terminal hyperlinks and other active control
  sequences while preserving the underlying text, artwork and links

## 0.10.0 (2026-08-03)

### Browser identity

- connect a standard NIP-07 `window.nostr` browser extension with a fresh,
  exact-URL NIP-98 event and an HttpOnly, same-site bridge session
- keep every post, document publication and deletion signature inside the
  extension, then verify its signature, session author, freshness and exact
  event template on the server before publishing
- retain NIP-65 relay selection and post-acceptance read-back for documents
  signed in the browser, without allowing a NIP-07 session to borrow the
  bridge's NIP-46 signer

### Navigation

- add a back link to every HTTP page which uses real browser history when
  available and remains an ordinary Home link in Lynx or on a direct visit
- keep approval and signing status visible while the extension is waiting for
  the user

## 0.9.2 (2026-08-03)

### Fixed

- keep the HTTP frontend within narrow mobile viewports by wrapping the
  signed-in navigation, sizing form controls to their container and wrapping
  long identifiers without changing preformatted document rendering

## 0.9.1 (2026-08-03)

### Fixed

- rate-limit visitors by one validated `X-Forwarded-For` address in explicit
  TLS proxy mode instead of treating the reverse proxy as one global visitor
- ignore missing, malformed and multi-hop forwarded addresses rather than
  accepting an ambiguous rate-limit identity

## 0.9.0 (2026-08-03)

### Public launch surface

- accept NIP-05 names in the HTTP opener and direct routes, then redirect to
  the bridge-portable canonical npub path
- add canonical, description and social-preview metadata to public HTTP pages
- add a JavaScript-free document publisher for signed-in HTTP sessions, with
  explicit exact-path replacement consent, credential scanning, NIP-65 relay
  discovery and post-publication read-back
- add an explicit TLS reverse-proxy mode which enables remote HTTP identity
  only with a canonical HTTPS origin and local operator trust disabled
- add `gopherkind inspect --json` for stable machine-readable relay and
  recovery checks

### Protocol status

- link the submitted kind `31436` proposal to nostr-protocol/nips PR 2429 and
  keep its unmerged status explicit

## 0.8.0 (2026-08-03)

### Recovery and relay truth

- add `gopherkind export` for lossless, editable snapshots whose manifest
  round-trips exact document paths, types and titles back through `publish`
- add `gopherkind inspect` to report current, stale, missing and unreachable
  document copies per configured, hinted and NIP-65 author relay
- replace absolute mirroring and durability claims with the actual boundary:
  holes are hostname-independent while a relay still retains a readable copy
- generate a correct IP subjectAltName for Gemini certificates when a public
  bridge is advertised by IP rather than DNS

### Reading

- add generated `/replies` and `/mentions` views plus `/threads/<event-id>`
  context pages using NIP-10 markers with the legacy unmarked fallback
- fetch note permalinks from the author's discovered relay set instead of only
  the bridge defaults
- add `/feed.xml`, a bridge-independent Atom feed of recent notes and articles
  using `nostr:` entry identifiers and the correct HTTP and Gemini media type

### Protocol

- publish the fixture-compatible independent Python implementation and record
  its exact commit, checksum, command and passing result in the NIP submission
  evidence

## 0.7.0 (2026-08-03)

### Security

- remove all local secret-key and `GOPHERKIND_NSEC` signing paths; publishing,
  posting and deletion now use NIP-46 exclusively
- validate that a remote signer returns the exact event template and author
  requested
- guard relay hints and public bunker relays at socket DNS lookup time,
  rejecting loopback, private, link-local and rebinding answers while retaining
  an explicit operator path for local relays
- bind every frontend to `127.0.0.1` by default and disable HTTP identity on a
  direct public bind

### Publishing

- publish and unpublish across the union of configured relays and the author's
  current NIP-65 write relays
- spread the author's existing signed relay list to those destinations and report
  per-relay document read-back after publication
- fail truthfully when every relay rejects a document or deletion request, or
  when an accepted document is not readable anywhere

### Operations and quality

- add `/healthz`, graceful SIGTERM/SIGINT shutdown, a non-root multi-stage
  Docker image and a deployment, backup and rollback guide
- enforce source-only line, branch and function coverage floors in CI, audit
  high-severity dependencies and dry-run the npm package on both supported Node
  versions
- support installation directly from GitHub by compiling the package bin in
  the `prepare` lifecycle while the first npm publication remains pending
- attach a checksummed package tarball to every GitHub release and keep npm
  publication explicitly disabled until an owner completes its one-time setup

## 0.6.0 (2026-08-03)

### Changed

- **renamed from burrow to gopherkind.** The npm package is now the
  unscoped `gopherkind`, the binary is `gopherkind`, the state directory is
  `~/.gopherkind` and the signer env vars are `GOPHERKIND_NSEC` and
  `GOPHERKIND_BUNKER`. No published version ever carried the old name, so
  there is nothing to migrate and no compatibility alias
- protocol vocabulary follows: a kind 31436 event is a **gopherkind
  document** and `type 1` content is a **kindmap** (was `burrowmap`). The
  wire format is unchanged; only the names in SPEC.md moved
- the proposed kind is now deliberately narrow: strict event metadata, exact
  path identity, deterministic kindmap parsing, and NIP-01 replacement before
  validation and NIP-40 expiry. A malformed or expired winner does not reveal
  an older revision
- bridge-only behaviour now lives in a separate profile. Article permalinks
  use naddr, time pagination uses timestamp-and-id cursors, and Gemini/HTTP
  search no longer shadows an authored `/search` document

### Added

- a language-neutral conformance fixture covering document validity, paths,
  kindmaps, replacement/expiry and RFC 1436 text rendering
- regression coverage for exact URL decoding, same-second pagination,
  addressable article replacement and line-oriented frontend injection

## 0.5.1 (2026-08-03)

### Bug Fixes

- sha-pin the ci actions so releases can publish



## 0.5.0 (2026-08-03)

A security and protocol pass. Anyone running a public bridge should take
this one: it closes an SSRF and a CRLF injection in the gopher proxy, and
CSRF and DNS-rebinding holes in the HTTP frontend.

### Fixed

- the loopback `/me` gopher menu: its links were npub-prefixed and 404d, and
  the post prompt silently ran a search instead of signing
- gopher menu and gemtext injection via unsanitised selectors, titles and
  profile names
- SSRF and CRLF injection through the `/gopher` HTTP proxy; it now refuses
  loopback/private/link-local targets and rejects CR/LF in the request
- HTTP frontend hardening: CSRF tokens and an Origin check on state-changing
  forms, `Host` validation so a DNS-rebound page cannot act as the operator,
  operator trust disabled on a non-loopback bind (reverse-proxy footgun),
  `Secure` cookie over TLS, security headers, fail-closed deletion
- NIP-40 expired events are now filtered on every read path
- `javascript:`/`data:` links from a hostile gopher server no longer reach
  the HTML frontend
- TLS key and `pairings.json` written mode 600 (atomically); gemini pending
  connections bounded; rate limiter keyed on the IPv6 /64
- gopher proxy preserves a selector's leading slash; replaceable events
  resolve by lowest id on a `created_at` tie

### Added

- NIP-65 outbox reads: a hole is found on the author's own write relays
- NIP-19 relay hints: an `nprofile`/`naddr` link's relays widen the read set
  for that author, validated and bounded (ws/wss only, no internal
  addresses, at most 4)
- single-item permalinks (`/notes/<id>`, `/articles/<d>`) served under
  `--no-virtual`
- NIP-31 `alt` tag on published documents
- `gopherkind announce`: a NIP-89 handler announcement (kind 31990) so Nostr
  clients know this bridge opens kind 31436
- pagination for the generated streams: `/notes/before/<unix>`,
  `/articles/before/<unix>`, `/follows/from/<n>`, `/followers/from/<n>`. A
  long follow list is paged rather than silently cut off at 200
- `/robots.txt` on the HTTP and Gemini frontends: the gopherspace proxy and
  the account paths are closed to crawlers, holes stay indexable
- biome for linting and formatting, enforced in CI (`npm run lint`)
- CI (typecheck + tests with coverage), SECURITY.md, CONTRIBUTING.md,
  dependabot, packaging metadata and `prepack`
- tests for `fetch.ts`, `nip46client.ts`, `netguard.ts`, the CLI, and the
  SPEC test vectors

## 0.4.0 (2026-08-03)

### Features

- open nip-05 names as holes (someone@example.org)

## 0.3.0 (2026-08-03)

### Features

- interactive browser, universal targets, nostr-aware gophermaps
- personal gopher menu, follows and followers, gopherspace proxy
- http frontend for lynx plus nip-09 delete
- full cli client (read, search, post, feed, pair)
- gemini client identity via client certs and nip-46 signing
- virtual holes, gemini frontend, richer links, hardening, unpublish
- gopher-over-nostr bridge and publisher, kind 31436

### Bug Fixes

- preserve ascii art alignment in menus
- refuse to sign or publish credential-shaped content



## [0.2.0] - 2026-08-03

First published release.

### Features

* interactive terminal browser (`gopherkind` or `gopherkind browse`): numbered
  links, back/up/reload, bookmarks, history, `$PAGER` for long text
* one client for both worlds: npubs, nostr: entities, `gopher://` urls
  and bare hostnames all navigate; type 7 searches prompt for a query
* nostr-aware gophermap parsing: links into a gopherkind bridge (npub
  selectors, `nostr:` urls) are followed natively through your own
  relays, on every surface
* `gopherkind read` and `gopherkind search` accept traditional gopherspace
  targets, including Veronica-2 one-shots
* `feed` as a navigable menu and `post` through a NIP-46 signer inside
  the interactive browser
* intended for npm as a scoped package; in the event no release under the
  old name ever reached the registry, and the package was later renamed to
  the unscoped `gopherkind`

## [0.1.0] - 2026-08-03

Unpublished development version: gopher-over-Nostr bridge and
publisher (kind 31436), virtual holes, Gemini and HTTP frontends,
NIP-46 identity, CLI client, personal `/me` gopher menu, gopherspace
proxy.

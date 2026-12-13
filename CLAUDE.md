# CLAUDE.md

Guidance for Claude Code when working in this repo.

## Project

Mobile-first web app for Taoyuan International Airport flight info, aimed at pilots and cabin crew on BR / CI / JX (including B7 / AE subsidiaries).

- **Live site:** https://tpe-eagle.github.io/tpe-sushi-go-round/
- **Stack:** Vanilla JS (ES module), Bootstrap 5, Vite 8, SCSS, Vitest, Playwright, vite-plugin-pwa (Workbox)
- **CI/CD:** GitHub Actions → GitHub Pages (Node 22 LTS)

## Essential Commands

```bash
npm install
npx playwright install --with-deps    # once, for E2E

npm run dev                # Vite dev server at http://localhost:8080
npm run build              # Production build → dist/ (emits SW + manifest)

npm run test:run           # Unit tests (Vitest, single run)
npm run test:e2e:local     # Local E2E (Playwright, chromium, max workers)
npm run test:e2e:prod      # Production E2E against the live site
```

## Key Files

| File | Purpose |
|------|---------|
| `main.js` | Application logic: data fetching, filtering, rendering, i18n, theme, offline state, events |
| `style.scss` | All styling (CSS variables, responsive breakpoints, animations) |
| `index.html` | SPA entry point (meta tags, CSP, preloads, deferred GTM) |
| `vite.config.js` | Vite build + Vitest config + `vite-plugin-pwa` (Workbox generateSW) + manifest |
| `src/utils/flightUtils.js` | Shared utilities (imported by unit tests; mirrored inline in `main.js`) |
| `src/utils/blockTimes.js` | Hand-maintained TPE block-time table + `findReturnLeg()` return-leg pairing (issue #33; mirrored inline in `main.js`) |
| `src/utils/boardSort.js` | Board sort (issue #182): `effectiveTime()` behind the arrivals arrival-time cell and the time sort key, `gateKey()` / `compareByGate()`, `sortBoardRows()` comparator (copy-only), `Sort` cookie codec — imported directly by `main.js` (post-#141 rule, not mirrored) |
| `e2e/test-helpers.js` | Smart API caching, GA blocking, mock flight generation |

## Data Flow

1. `fetchData()` — POST to Taoyuan Airport API with `OTimeOpen: null, OTimeClose: null` (full day).
2. Sort by airline code then flight number (numeric ascending). This is the **ingest order** and the board's default (`flight asc`); the issue #182 board sort is display-only and runs on a copy inside `displayFlights` — see "Board Sort and the ATA column".
3. Keep BR/CI/JX groups (BR+B7, CI+AE, JX), drop cancelled flights.
4. `filterFlightsByTime()` narrows to the current time window.
5. `renderFilteredView()` applies the airline + plane type pins and renders the airline row, plane type row, flight number row, and table.

## Global State (main.js)

```javascript
let flightData = [];              // Airline-group-filtered, time-windowed flights
let currentFilteredFlights = [];  // After airline + plane type pins
let currentLanguage = 'zh';       // 'zh' | 'en' | 'jp'
let currentACode = null;          // null = all airlines
let currentPlaneType = null;      // null = all families; family strings like 'A330', 'B777'
let currentTheme = 'light';       // 'light' | 'dark'
let currentFlightMode = 'A';      // 'A' (Arrival) | 'D' (Departure)
let currentForwardHours = 2;      // Issue #88: board window reach, cycled +2/+4/+6/+8; in-memory only, reload resets to +2
let sortState = { A: { key: 'flight', dir: 'asc' }, D: { key: 'flight', dir: 'asc' } }; // Issue #182: board sort per flight mode ('flight' | 'gate' | 'time', 'asc' | 'desc'); cookie-persisted (`Sort`); departures never reaches 'time'
let allSupportedFlights = [];     // Issue #88: airline-supported, pre-time-filter copy of the day payload (for window re-filtering)
let returnLegArrivals = null;     // Departures-only (issue #33): null = pairing fetch pending, array = resolved
let returnLegFetchToken = 0;      // Bumped every fetchData() call; guards returnLegArrivals against a stale resolve
let fullDayByState = { A: null, D: null }; // Issue #130 search stores: full-day, group-filtered, cancelled RETAINED, per direction
let searchOpen = false;           // Issue #130: quick-dial search takeover active
let searchDepFetchToken = 0;      // Issue #130: guards the lazy AState=D search-store fetch (arrivals mode + search open)
let searchDepUnavailable = false; // Issue #130: lazy departures fetch failed → status says unavailable, not loading
```

## API Contract

- Endpoint: `https://www.taoyuan-airport.com/api/api/flight/a_flight` (POST)
- Always send `OTimeOpen: null, OTimeClose: null` — fetch full day, filter client-side.
- `language` field: `ch` for Traditional Chinese (not `zh`); `en` and `jp` as-is.
- `Accept-Language` header: `zh-TW`, `ja-JP`, or `en-US` based on current language.
- Response fields consumed: `ACode`, `AName`, `FlightNo`, `Gate`, `ODate`/`OTime`, `RDate`/`RTime`, `CityCode`, `CityEname`, `CityName`, `Memo`, `PlaneNo`, `StopCode`, `BNO`, `flightCode`.

## Time Window

- **Arrival (A):** round current time down to 10-min interval, offset −40 min, then `forwardHours` past the window start (default +2h ⇒ the historical `now−40 → +80` window).
- **Departure (D):** round down to 10-min interval, offset 0, `forwardHours` forward (default +2h ⇒ `now → +120`).
- **Window selector (issue #88, amended by #130 follow-up):** lives in the About-drawer header (the app's settings surface), not the header cluster. Cycles `+2h → +4h → +6h → +8h → +2h`. Forward edge only — the arrivals −40 min backward component never scales with the cycle. `currentForwardHours` is cookie-persisted (`ForwardHours`, owner decision 2026-09-05 superseding #88's in-memory D3) so it survives a reload (a return to the tab no longer is one — issue #190); invalid cookie values fall back to +2. Cycling re-filters the already-fetched day payload (`allSupportedFlights`, the pre-time-filter copy kept in `processFetchedData`) — zero new fetch. `generateFlightNumberButtons()` renders only under an airline pin; with no pin the row is cleared (D2).
- **Midnight crossing (issue #145, revising the #88 truncation):** `windowEnd` is NO longer clamped to `now`'s own UTC+8 calendar day — when `forwardHours` reaches past midnight the window legally extends into tomorrow's early hours, and `getTimeWindow()` reports `crossesMidnight` so callers can react. When the board window crosses, tomorrow's early-hours rows are pulled from the next-day store into the BOARD, chip-marked ("明日"), appended after today's block, filtered by the same window and pins, and never merged into `flightData`/`allSupportedFlights` (the store is memory-only, ingested with an ODate filter and dedupe — #67's marketing-carrier duplicate rows and 2.7% `Gate` population stay contained; `findReturnLeg()`'s same-day pairing still pairs tomorrow departures only against tomorrow arrivals). A today-row whose REVISED time runs past midnight (delay) is today's flight: unchipped, today block. No second-day fetch outside these two gates (search ≥16:00, board window crossing) — #142/#145.
- **A↔D toggle fast path (issue #145):** `toggleFlightMode` passes `allowFreshCacheSkip` — when the other direction's cache is younger than `SWR_TOGGLE_SKIP_MS` (2 min), the board renders from it with zero network requests (no main fetch, no pairing/next-day kicks). Every other trigger (return to the tab — issue #190, in place — `online` event, pull-to-refresh) still forces the network.
- The window math lives twice on purpose: pure + unit-tested in `src/utils/flightUtils.js` (`filterFlightsByTime(flights, mode, now, forwardHours = 2)` — the default keeps the 3-argument canary call at +2) and mirrored inline in `main.js` (reads the `currentForwardHours` global). Keep the two copies in sync.
- A flight is shown when **either** `ODateTime` or `RDateTime` falls in the window.
- All times are UTC+8.

## Departures Return-Leg Gate (issue #33)

Departures mode shows a 5th column: the same-day return leg's TPE arrival gate, for crew on a day-return duty.

- **Pairing rule** (`findReturnLeg()` in `src/utils/blockTimes.js`, mirrored inline in `main.js`): same `ACode`, same `CityCode` (arrival's origin == departure's destination), same `ODate` as the departure's own record, same aircraft **family** (`extractPlaneFamily(PlaneNo)`, e.g. `A321-271N` → `A321` — a same-day return doesn't change equipment, and type ratings are family-level, so a `-9`/`-10` or `-200`/`-271N` variant swap is still a match; an unresolvable family, empty/`-`/no `[AB]\d{3}` prefix, on either leg is never treated as a match — the opposite of `filterByPlaneType()`'s TBD-always-passes rule, because here a wrong gate is worse than a blank), arrival scheduled later than the departure, `|FlightNo(arrival) − FlightNo(departure)| == 1`, and the gap must fall in `[2 × blockTime(city) + 40 min turnaround, 2 × blockTime(city) + 4h]` (lower bound rejects adjacency coincidences that aren't physically the same rotation; upper bound rejects implausibly long implied ground time). Unknown city (not in `BLOCK_TIME_MINUTES`) → abstain, don't guess.
- **`dayReturn(ACode, CityCode)` override**: applied at render time, on top of `findReturnLeg()`'s result — blanks the cell regardless of what the pairing found. Defaults `true`; hand-maintained 7-entry override list (`CTS`/`SIN`/`KUL`/`PEN`/`CGK`/`DPS` for every carrier, `BKK` for `BR` only) encodes crew-pattern night stops that aren't derivable from block time (CTS at 3.9h block is a night stop, BKK at 3.6h is a day return — no threshold separates them). Do not widen this list or compute it without a new pilot ruling.
- **Multi-candidate tie-break**: a departure can have adjacency candidates at both `FlightNo−1` and `FlightNo+1` on dense same-city routes. Every candidate is gated independently; if more than one passes, the smallest gap wins. There is **no** global one-to-one exclusivity across different departures — on rare dense routes the same arrival can be the best match for two different departure rows.
- **Extra fetch**: departures mode triggers a second, non-blocking full-day `AState=A` fetch (`fetchReturnLegArrivals()`) — NOT time-window-filtered, since a return leg's gate may already be published well before the display window reaches it. Cache key is naturally distinct from the departures entry (AState is part of the cached postData). `returnLegFetchToken` guards against a slow resolve clobbering the UI after the user has moved on (mode toggle, language change, another refresh). First paint never blocks on this fetch — the table renders immediately with the 5th column showing the previous cycle's pairing (or blank, on the very first departures fetch), then back-fills via `renderFilteredView()` once the fetch resolves. `fetchData()` deliberately does **not** reset `returnLegArrivals` to `null` on every call (issue #40 item 1) — doing so used to blank the column on every refresh/language-switch/mode-toggle before the new fetch resolved; keeping the previous array avoids that flicker at the cost of briefly showing stale pairing data. `returnLegFetchToken` only guards against a stale *response* overwriting a newer in-flight fetch's result — it says nothing about stale data already sitting in `returnLegArrivals` being rendered against a new day's `flightData`. The actual cross-day backstop is `findReturnLeg()`'s requirement that the arrival's `ODate` equal the departure's own: yesterday's leftover arrivals stop matching and the cell goes blank rather than showing a wrong gate. On a failed or offline-with-no-cache pairing fetch, `fetchReturnLegArrivals()` blanks `returnLegArrivals` explicitly rather than leaving the previous cycle's array in place indefinitely — item 1's flicker trade-off only applies to a *successful* refresh, not to "nothing new is ever coming for this token" (issue #40 PR #56 review). `mainDataReadyForToken` is reset to `-1` at the top of every `fetchData()` call (issue #40 item 2) so a value left over from a previous token can't spuriously satisfy a later token's render-gate check in `fetchReturnLegArrivals()`.
- **Layout / display design**: the return-gate cell always carries a `←` (U+2190) direction glyph, in every viewport — never a `title`-only distinction (touch devices have no hover) and never dependent on comparing against a neighbouring cell (the single-flight filtered view has no neighbour). One line only, both breakpoints: `← C5` at ≤768px, `← BR178 C5` above it. The departure's own gate (column 4) stays bold/primary; the return gate (`.return-gate-cell` in `style.scss`) is regular weight in a secondary colour mixed toward `--background-color` (not `opacity`/alpha — read outdoors in daylight, needs a real 4.5:1 contrast floor in both themes). Column only renders in `AState=D` mode.
- **Primary-fetch staleness guard (issue #39)**: `fetchData()`'s main fetch is guarded by its own `mainFetchToken`, bumped at the top of every `fetchData()` call — mirrors `returnLegFetchToken` but tracks the primary flight-data fetch instead of the return-leg pairing fetch. A resolve whose captured token no longer matches `mainFetchToken` (a mode/language toggle or another refresh started after this fetch was issued) drops silently after still writing to the offline cache (a superseded response is still valid fallback data) but before touching `flightData`, the offline banner, or `mainDataReadyForToken`. Covered end to end by `e2e/fetch-staleness.spec.js`, which holds the initial fetch open, toggles mode before it resolves, and asserts the board still shows the new mode's data once the stale response lands late.

## Board Sort and the ATA column (issue #182)

- **Columns.** Arrivals board: `Flight / Origin / Gate / Carousel / Arrival` (Terminal dropped). "ATA" is only the issue's name for the last column — its header is a translated word (`tableHeaders.ArrivalTime` / `ArrivalTimeShort`: zh `抵達`, en `Arrival`, ja `到着`; the short variant is the same word), on the board and in the search table alike. Departures board: unchanged — `Flight / Destination / Terminal / Gate / Return Gate` (owner decision: no ATD, Terminal stays). The `Terminal` / `TerminalShort` keys stay (departures and the About drawer example read them). The arrivals search table mirrors the board's column set (plain-text Gate and Arrival headers); the departures search table and `buildDrawerExampleTable` are untouched.
- **One helper decides the time** (`src/utils/boardSort.js::effectiveTime`): `revised = RDate && RTime both non-empty after trim` (`??` alone is not enough — an empty string is not nullish); `date = revised ? RDate : ODate`, `time = revised ? RTime : OTime`. The ATA cell shows `time` as `HH:MM` (`formatHHMM`, seconds dropped; a non-clock-time value is shown verbatim, never blanked). **The cell and the sort read the same helper.** A cancelled row in the search table blanks ATA like its gate / carousel cells.
- **Sort state** per mode `{ key, dir }`; `sortState.A` and `sortState.D` remember their own. Default (no cookie / bad cookie) `flight asc` = today's ingest order, so existing users see zero change until they click a header. Click the **Flight** or **Gate** header (both modes) or the **Arrival** header (arrivals only): same key → toggle direction; other key → switch, ascending (`nextSortState`). Departures has no time column, so `D=time-*` is unreachable from the UI and rejected by the cookie parser.
- **Comparator** (`sortBoardRows(todayRows, tomorrowRows, sort)`) runs on a **copy** — `flightData` / `currentFilteredFlights` are shared references and the ingest sort in `processFetchedData` stays as is; no fetch, no re-filter. `flight asc` is the identity (today's block, then the chip-marked tomorrow block, each in the order given — byte-identical to the pre-#182 board); `flight desc` reverses each block in place, blocks stay. `gate` and `time` (either direction) merge today's and tomorrow's rows into ONE list — neighbouring gates sit together, which is the owner's reason for the gate key. **Descending reverses the sort key only**: the tiebreaks — flight order (`compareByFlight`, the ingest comparator), then original index — stay ascending in both directions, so a same-minute / same-gate group reads A→Z whichever way the header points (a reversal that also flipped the tiebreaks turned those groups Z→A). Gate key (`gateKey` / `compareByGate`): letter (A→Z) → numeric part (`C9` < `C10`) → letter suffix (`D5` < `D5R` < `D6`); a Gate that is empty, whitespace, `TBA` or does not match `^[A-Z]\d+[A-Z]*$` is *no gate* and sinks to the end in **both** directions. Time key: `date`+`time` parsed as UTC+8 (the `filterFutureFlights` convention; a single-digit hour is padded first so the key matches `formatHHMM`'s `09:05`), unparseable rows last in both directions and never dropped. **The chip keeps following the operating date** (`ODate === tomorrowStr`), while position follows the effective time: a today row delayed past midnight (`RDate` = tomorrow) sits among chipped tomorrow rows with no chip — intended. Rows are one HTML string per render; do not add row keys.
- **Headers.** Exactly one column is active per mode: its `<th>` carries `aria-sort="ascending|descending"` and a `.sort-indicator` (▲/▼, `aria-hidden`); the control is a `<button type="button" data-sort-key>` inside the `<th>` (click handler delegated on `document`, scoped to `#output th button[data-sort-key]`). A click re-renders through `displayFlights` only — the issue #141 `animate: false` path (only `processFetchedData` ever adds `.table-pop-up`). Focus is put back on the successor button when the activated one had it, so a keyboard user is not dropped to `<body>` after one toggle. Every search-table header — Gate and Arrival included — is plain text: no button, no `aria-sort`, no indicator, so it can never read as overriding the exact-first relevance order.
- **Cookie `Sort`**, 400 days, written through `setCookie` (encode on write / decode on read, #102 — the value contains `;` and `=`), renewed on every load by `renewPins()` and on change. Value is one string for both modes, e.g. `A=gate-asc;D=flight-asc`, parsed **per mode** by `parseSortCookie` (total — never throws at boot): segments in any order, unknown segments ignored, an unknown key or direction or `D=time-*` falls back to that mode's default while the other mode keeps its valid value. `serializeSortCookie` always writes both modes, A first. Restored once in `initApp()` next to the `ForwardHours` restore.
- **Styling.** `style.scss`'s positional emphasis rule (`td:nth-child(4) / (5)`) is mode-aware via the table's `board-arrivals` / `board-departures` class: the arrivals gate (column 3) keeps its bump, ATA (column 5) gets the same one. The return-gate de-emphasis only matches a `.return-gate-cell` span, which arrivals never render, so ATA cannot pick it up. When a column set changes, grep `nth-child|first-child|last-child` over the whole file including `@media` blocks, and re-verify `colspan` / mobile selectors / empty-state rows per mode (the two boards share one template).

## Quick-dial Flight Search (issue #130)

Mobile-first search: 🔍 in the toggle cluster opens a search bar; typing a flight number ("BR178" or "178") renders that flight's gate/carousel **without the 2-hour window** — for today, and from 16:00 UTC+8 also tomorrow (issue #142).

- **Board takeover, no second UI**: results render into `#search-results` (a sibling of `#output` carrying the shared `.flight-board` class) while `#output` and `#planeTypeButtons` are `hidden`; the flight-number and plane-type rows collapse whenever search is OPEN (quick dial replaces them — owner feedback), and the results ignore the window entirely (the window selector lives in the drawer). Seven independent writers of `#output` keep writing the hidden board untouched; closing search only unhides — **never** re-renders (a mode-toggle fetch may still be in flight, and re-rendering then would pair old `flightData` with new headers).
- **Data**: `fullDayByState = { A, D }` holds both directions' full-day, group-filtered stores with cancelled rows RETAINED (searching a cancelled flight answers "cancelled", never "no match"). The current mode's slot is assigned inside `processFetchedData`; departures mode's arrivals slot is fed by `fetchReturnLegArrivals()`; arrivals mode feeds the departures slot via `fetchSearchDepartures()` (lazy `AState=D` fetch, own token, only while search is open — one extra request per refresh, the accepted cost).
- **Next-day store (issue #142 — owner decision 2026-09-13)**: from **16:00 UTC+8** (`shouldFetchNextDay()`, pure + mirrored, unit-tested boundary — +8h just crosses midnight, and the morning flights a night search targets are unreachable in today's payload; the window selector is deliberately IGNORED) a search ALSO lazy-fetches TOMORROW's full-day payload for BOTH directions into `nextDayByState = { date, A, D }` — memory only, never localStorage (the LRU-5 offline cache must not evict today's fallback), refetched every `fetchData()` cycle like the other stores, own token (`nextDayFetchToken`), silent on failure (`nextDayUnavailable` → search stays today-only, next cycle naturally retries). The live API answers future dates (verified 2026-09-13: `ODate=tomorrow` returns 627/632 rows) and the payload carries neighbour-day rows, so ingestion filters `ODate === tomorrow`, keeps the supported groups, and dedupes `(FlightNo, OTime, CityCode)` keeping the first (#67 duplicates). Board invariants hold: next-day rows NEVER enter `flightData`/`allSupportedFlights`.
- **Interleave (issue #142)**: results are `pickSearchHits([searchFlights(todayStore, q, today), searchFlights(tomorrowStore, q, tomorrow, { cutoff: false })])` — today's block first, exact-first sorting inside each store, the 20-row cap applied AFTER the concat (an exact match is never displaced by the other day's rows). The same flight number on both days shows BOTH rows (two separate duties — the crew compares, the app must not guess). Next-day rows carry a `search.tomorrowChip` chip (cancelled rows can carry both chips); tomorrow departures pair their return gate against the tomorrow arrivals pool (`findReturnLeg`'s same-`ODate` rule backstops any mixing). Empty state uses `search.noMatchWithTomorrow` only when the tomorrow store is actually loaded; pending/failed keeps the today-only wording.
- **"Already went" note (issue #189)**: when the cutoff removed every one of today's exact/prefix matches, `searchFlights().flown` names them and `describeFlownFlights` turns them into one line (under an airline pin the rows come from the whole store whenever the pin leaves no direct match — review F2 — so another airline's number that already went still gets the note) — arrived / departed / arrived-or-departed / cancelled (cancelled rows are never "already arrived") in zh / en / ja. It IS the empty-state line when nothing else is on screen; otherwise it leads the results as a `.search-note` (tomorrow's row, the widened rows, or the pin hint). A number that did not operate at all keeps the old copy plus `search.noMatchHint` ("try another form, e.g. digits only"). Two deliberate calls: (1) the copy is prefix-explicit ("Flights starting with 23 …" / "班號 23 開頭的…") because the note can sit above contains-rows such as CI123 that have NOT gone; (2) the widened rows are shown only when no store has a direct match (`pickSearchHits`), so today's and tomorrow's blocks never mix tiers and the #142 today-first interleave is untouched.
- **Matching (digits-only quick dial — owner decision; issue #189)**: `normalizeFlightQuery()` (NFKC, strip everything that is not a digit — "178", "BR178", "br 178" and "BR-178" are one query) + `matchFlights()` (leading zeros stripped; digit PREFIX match, exact first; other-day rows excluded; cancelled retained). **Codeshare (issue #189)**: a row's `sharing` entries match exactly like its own number. Live shape (PR #191's probe, 2026-12-12): an array of objects `{ ACode, AName, FlightNo, flightCode, check }`, populated on about half of the operating-day rows and EMPTY on future-day payloads (which list one row per marketing carrier instead — issue #67). Only well-formed designators are read (`codeshareNumbers`; digits come from `FlightNo`, because a code may end in a digit — B7178 is B7 + 178); anything else is ignored, never guessed at. A row found through a codeshare number rather than its own carries a `.codeshare-note` ("Codeshare TG6254" / "共掛 TG6254" — `codeshareMatchLabel`). The label follows the ranking: the best-tier codeshare number (exact < prefix < contains), named only when it beats the row's own number. **Contains widening (issue #189)**: `searchFlights(store, q, day, { now, cutoff })` returns `{ hits, contains, flown }` — the direct (exact/prefix) matches that survived the #160 cutoff, the numbers that merely CONTAIN the query (computed only when the store has no direct match left and the query has at least two digits — a one-digit query never widens; `matchFlights(..., contains = true)`), and the direct matches the cutoff removed. `pickSearchHits` picks ONE mode per query: the hits, or — only when NO loaded store has a hit — the contains rows. So a prefix hit anywhere (tomorrow's included) keeps the whole result narrow: a short query never suddenly lists every number with those digits in the middle, and "23" with a 23x still ahead behaves exactly as before. Known consequence: today's contains rows are invisible after 16:00 whenever tomorrow has a prefix hit — type more digits. The airline pin does the carrier scoping (the pin-hint re-run goes through the same `searchFlights`). All mirrored in `main.js`; `src/test/main-inline-sync.test.js` fails on drift.
- **Airline pin applies**: scope is the pin's whole GROUP (`searchScopeGroup()` normalizes `currentACode`, which `displayFlights` overwrites with a tapped flight's own code like `B7`). When the pin hides a match, the empty state offers a one-tap "show all airlines".
- **Presentation**: one table per direction mirroring `displayFlights`' column set, rows otherwise board-plain (owner feedback: no time sub-line, no overflow annotations). Return-gate column sourced from `fullDayByState.A` via parameterized `buildReturnGateCellFrom()`, never `returnLegArrivals` (departures-mode-only). 20-row cap per direction, applied silently (exact matches sort first, so a fully typed number is never hidden). Cancelled rows get a chip + muted styling; unpublished gates get a distinct "TBA" placeholder.
- **State**: `{ open, q }` lives in sessionStorage (`tpe_flight_search`) — per-tab, not a cookie — so a manual reload does not wipe a half-typed query (a return to the tab no longer reloads — issue #190 — the in-memory state simply carries on). Restored in `initApp()` between `setupEventListeners()` and `detectLanguage()`: state only, no render; `renderFilteredView`'s hook paints results once data lands.
- **Auto-close on refresh (issue #166)**: a refresh that re-restores a query matching nothing closes the bar itself. One-shot flag `searchAutoCloseArmed` — armed by `restoreSearchSession` and by pull-to-refresh (`fetchData({ forceRefresh: true })` while search is open, which also nulls `fullDayByState.A/D`, `nextDayByState.A/D`, and `searchDepUnavailable` so the settled check waits for the forced cycle's own fetches instead of settling against the previous cycle's rows — PR #167 review finding), disarmed by any typing / `openSearch` / `closeSearch` (digits-only prefix matching makes transient 0-match states normal while typing, so those must never close). The return-to-tab refresh (issue #190, `fetchData({ background: true })`) does **not** arm it and does not null the stores — it is not a refresh in this sense: the bar, the query and the on-screen results stay, and the results re-render when the new data lands. Consumed by the first **settled** `renderSearchResults()`: today's two directions resolved (or the lazy departures store declared `searchDepUnavailable`) AND the tomorrow store resolved or not coming (gate closed / failed / stale date) — then, only in the genuinely-empty branch (`!html`, so the pin-hint state never auto-closes: a flight exists behind the pin), it calls the normal `closeSearch()` and returns. A settled render **with** matches just consumes the flag. The one path that never settles: a D-mode arrivals-store failure carries no unavailable flag (`blankResult` leaves `fullDayByState.A` null) — the bar stays open, same as today.

## PWA and Offline UX

- `vite-plugin-pwa` generates `dist/sw.js` + `dist/manifest.webmanifest` on build. `registerType: 'autoUpdate'` only matters for the plugin's register module; with `injectRegister: 'inline'` the page gets a bare `register()` on load, and the generated worker itself is built **without** `skipWaiting` / `clientsClaim` (workbox's default for `skipWaiting: false` is the `SKIP_WAITING` message listener instead). So a new deploy's worker *installs and parks in `registration.waiting`* — it does not take over on its own. Once anything asks it to skip waiting (issue #193 below, or another tab) it activates and every page the registration controls is switched to it (`controllerchange`; `clientsClaim` would only add never-controlled pages) — but a switched page keeps running the old build until it navigates. Before issue #193 that meant the new build only appeared on a cold load after every tab had closed.
- Precache is limited to the app shell (`**/*.{js,css,html,ico,png,svg,webmanifest}`). External origins (Taoyuan Airport API, Google Fonts, GTM) fall through to the network.
- The airport API is untouched by Workbox: Workbox never caches `POST` requests by default, and the API URL is never added to a runtime caching route.
- `index.html` intentionally carries **no** `Cache-Control: no-store` meta; those headers defeat Workbox precaching of the shell.
- `#offline-banner` is a thin amber strip above the main container. It renders:
  - generic "Offline" when `navigator.onLine === false` with no cache context;
  - "Offline — showing data from N min ago" when a cached response is used as a fallback.
- `fetchData()` is stale-while-revalidate (issue #141): a non-forced fetch first paints the cached board when the entry is ≤ `SWR_MAX_AGE_MS` (30 min, `src/utils/swr.js`) old — on any connection — then revalidates online behind a visible "updating" indicator. An entry older than the window is served only when offline (any age, staleness banner), preserving the old offline-fallback contract. The `online` event automatically re-fetches fresh data. The API POST carries a 15s `AbortController` deadline (`API_FETCH_TIMEOUT_MS`) and still passes `cache: 'no-store'` as a belt-and-braces measure against intermediate HTTP caches.
- Revalidation failure never tears down a cache-painted board: the paint stays and the `#swr-status` strip shows "data from N min ago". The generic error is only rendered when nothing could be painted (cold load, no cache). Pull-to-refresh passes `{ forceRefresh: true }`: it skips the cache paint, always issues the real POST, and never blanks the board. The cache key embeds `ODate`, so the 30-min window cannot leak across the UTC+8 midnight rollover. Cache reads/writes are disabled on localhost except under `?e2e-swr=1`.
- **Return to the tab (issue #190)**: the `visibilitychange` handler no longer reloads — after a 1 s debounce (`VISIBILITY_REFRESH_DEBOUNCE_MS`) it runs `fetchData({ background: true })`; a hidden event inside the debounce drops the pending refresh (nothing is on screen). That path shares the forced contract (never a cache read or paint, never a blank board) and treats the screen as the user's working state: `#swr-status` shows *updating* while the request is in flight, the swap passes `animate: false` and restores the scroll offset, and a failure or the 15 s abort sets `{ kind: 'stale', timestamp: boardDataAt }` (auto-dismissing, #149; plus the offline banner when offline) instead of the error strip. Mode, pins, time range, sort, language and theme are untouched because nothing reboots. `boardDataAt` — set by `processFetchedData` from `fetchedAt` (the cache entry's own timestamp for a cache paint) — is the age of what is on screen, independent of what the cache holds. A fresh open or a manual reload still boots on arrivals (`initApp`). (Issue #193 closed the consequence this left — a long-lived tab no longer picking up a new deploy on return; see the next bullet.) Owner follow-ups on PR #192: after a swap over a board that was already up the same capsule reads *✓ Updated* for 3 s (`SWR_UPDATED_DISMISS_MS`); every finished return-to-tab refresh pushes one `board_refreshed` event to `window.dataLayer` (`refresh_trigger: 'tab_return'`, `refresh_result: ok | stale | error`, `elapsed_ms` from the visible event, `hidden_ms` from the hidden event before it, or from navigation start for a tab that never fired one) — the push only, tracking lives in GTM; a refresh the debounce cancelled, a superseded one, and every non-return path never report.
- **New deploy on tab return (issue #193)**: the same debounce timer, before `fetchData`, runs `checkForAppUpdate()` — `navigator.serviceWorker.getRegistration()` then `registration.update()`, bounded by `SW_UPDATE_CHECK_TIMEOUT_MS` (3 s). "Newer build ready" is `hasNewerWorker()`: `registration.waiting` set; or `registration.active !== navigator.serviceWorker.controller`; or the controller is no longer `bootController` — the worker that controlled the page when `main.js` ran, i.e. the build this code is. That last clause is the multi-tab case: once a worker activates, *every* page the registration controls is switched to it (Activate step 8, `controllerchange`), whichever tab asked it to skip waiting, so a tab that never asked still has to notice it is running the old build. A page with **no controller** (a first visit, a hard reload, a re-registration after iOS evicted the SW) is never served by the worker and would never see any deploy: for it a worker that is waiting or active counts, and it reloads once — onto the build it is already running — and is controlled from then on (cost: one quick reload on the first return of a first-visit tab). The check settles as soon as `update()` resolves with nothing installing (the common case costs one sw.js round trip), as soon as a worker reaches `installed` (via the registration's `updatefound` → the worker's `statechange`; a worker already installing when the check starts is watched directly), on `update()` rejecting (offline), or at the deadline. Ready inside the check → `reloadForAppUpdate()`: loop guard (`sessionStorage` stamp `tpe_app_reload`, no second update-reload within `APP_RELOAD_GUARD_MS` = 30 s), then `ensureWorkerActivated()` — a waiting worker gets `postMessage({ type: 'SKIP_WAITING' })`, a worker that is already activating (a first install, another tab's ask) is only waited for — up to `SW_ACTIVATE_TIMEOUT_MS` (1.5 s; the reload must land on the new worker's precache with its activate handler done, so it is not issued before). The guard is read again after that await: a second return inside the window waits for the same `activated` event, and whichever flow resumes first stamps and reloads while the other backs off (one `app_updated`, one reload per navigation). Then the stamp, `app_updated` + `refresh_trigger: 'tab_return'` pushed to `window.dataLayer` (push only; the entry carries an `eventCallback` and the reload waits for it or `APP_UPDATED_CALLBACK_MAX_MS` = 300 ms, because GTM processes the push off the current task and a reload in the same tick can drop the hit), and `location.reload()`; no `fetchData` follows. Anything else → the #190 refresh exactly, including when the guard or the activation wait said no. **A reload only ever starts inside that check window** — a worker that lands later (slow install past the deadline, another tab's find, the browser's own check while hidden) is never swapped in under the reader: the registration keeps it and the next return finds it without another `update()` call. `board_refreshed.elapsed_ms` therefore includes the check. Precache / workbox config untouched. Not verified against the real `sw.js` in a real browser: the controller switch on activation rests on the spec text and Chromium's source, reproduced against the shipped functions with a fake that behaves that way; a CI check with two real builds behind `vite preview` would settle it.
- `manifest` fields are generated by `vite-plugin-pwa` from `vite.config.js`, including `start_url`, `scope`, `id`, `categories`, and a maskable icon variant. Do not re-add a static `public/site.webmanifest`; it would shadow the generated one.

## Plane Type Filter

Pilots pin their airline first, then optionally pin an aircraft family.

- Family granularity: regex `/^([AB]\d{3})/` on `PlaneNo` (e.g., `A321-271N` → `A321`, `B777-300ER` → `B777`). `-`, empty, or unparseable values are TBD.
- **TBD flights always pass the plane type filter** so a pilot does not miss a flight before the fleet is assigned by the airline.
- The plane type row only renders when an airline is pinned. Its buttons are dynamically generated from the families actually present in the current airline's flights (`getAvailableFamilies`).
- Switching airline always clears the plane type pin (families rarely carry meaningful intent across carriers).
- Every other action (flight mode toggle, language change, pull-to-refresh, cold load from cookie) **preserves** the plane type pin, even when the family has no matching flights in the current fetched list. The app never silently drops a user-set pin: the empty-state block surfaces with a "clear aircraft type" button, and `generatePlaneTypeLinks` keeps the pinned family's button visible so the user can see and remove the pin deliberately.
- Cookies are restored once per page load via the `initialPinsRestored` guard in `processFetchedData`; in-session refetches preserve the in-memory state as-is.
- The one tidy-up on cold load: a `PlaneType` cookie with no corresponding `ACode` cookie is cleared, because plane type is scoped to an airline pin.

## Pull-to-refresh

Mobile gesture implemented with three visual states, all driven by CSS transitions on `#refresh-icon`:

- **Pulling** (below threshold): pill fades in and slides down proportional to pull distance, shows just the 🔄 emoji.
- **Armed** (at or past the 200px threshold): pill locks into the EVA sage colour and swaps copy to the `releaseToRefresh` translation key.
- **Refreshing** (after release): pill pulses while `fetchData` runs; text becomes the existing `refreshing` copy.

`hideRefreshIndicator()` is the shared exit animation, called from `displayFlights` (fetch complete), the cancel path in `touchend` (released without crossing threshold), and the safety `setTimeout` in `triggerRefresh`.

## Cookies

| Name | Scope | Expiry |
|---|---|---|
| `ACode` | Selected airline | 400 days (sliding, renewed each load) |
| `PlaneType` | Selected aircraft family | 400 days (sliding, renewed each load) |
| `theme` | `light` / `dark` (falls back to `prefers-color-scheme`) | 400 days (sliding, renewed each load) |
| `ForwardHours` | `2` / `4` / `6` / `8` — the display-window cycle (issue #88, persisted per #130 follow-up) | 400 days (sliding, renewed on change) |
| `Sort` | `A=gate-asc;D=flight-asc` — the board sort per flight mode (`flight` / `gate` / `time`; `D=time-*` falls back), parsed per mode with per-mode fallback (issue #182) | 400 days (sliding, renewed on change) |

Language is detected from `navigator.language` on each load; not persisted.

## Responsive

- Breakpoint: 768px (`isSmallScreen()`).
- Mobile: abbreviated table headers, city codes instead of names, smaller airline logos.
- `resize` and `orientationchange` trigger re-render.

## i18n

- Languages: `zh` (Traditional Chinese), `en`, `jp`.
- Dynamic Google Font loading: Noto Sans / Noto Sans TC / Noto Sans JP.
- `translations` object in `main.js` is the single source of truth for UI strings, including plane type filter copy (`flightsInWindow`, `currentFilter`, `noMatch`, `clearAircraftType`, `airlineNoFlights`), offline UX copy (`offlineBanner`, `offlineFresh`, `offlineNoCache`), pull-to-refresh state copy (`releaseToRefresh`, plus the existing `refreshing`), the departures return-leg gate header (`tableHeaders.ReturnGate` / `ReturnGateShort`), and the arrivals arrival-time header (`tableHeaders.ArrivalTime` / `ArrivalTimeShort` — zh `抵達`, en `Arrival`, ja `到着`, short = long; "ATA" is only the issue's name for the column, issue #182).
- Airline and city names come from the API (localized by the `language` field); do not hardcode.

## Key Design Decisions

**Never set time range in API requests.** Always send `OTimeOpen: null, OTimeClose: null`; rely on client-side `filterFlightsByTime()`. Historical rationale: a flight with scheduled time outside the window but actual time inside was being dropped at the server. Server-side filtering uses one of the two fields, not both.

**Localhost skips client-side time filtering.** `filterFlightsByTime()` is intentionally bypassed when `window.location.hostname` is `localhost` or `127.0.0.1` (see `processFetchedData` in `main.js`). This keeps mock E2E data visible regardless of wall-clock drift during the test run. `npm run dev` therefore shows the full day; production respects the window. If you change the mock's time generation, revisit whether this skip is still needed.

**E2E smart API caching (`setupSmartApiRoute`, `e2e/smart-api-cache.spec.js` only).** First real request per `AState` makes a real API call and caches that state's response for 30 minutes; subsequent requests for the same state reuse it with language-specific `AName` rewrites. Falls back to generated mock data if the real call fails. Cache is keyed per-state (issue #38) — an arrival and a departure request in the same window each get their own cached blob, never each other's. Every other E2E spec uses `setupMockApiRoute` instead (fully synthetic, no live network dependency), which is why this pattern only has one dedicated spec exercising it.

**Block Google Analytics in E2E.** All setups call `blockGoogleAnalytics()` to avoid tracking noise and CSP flakiness.

**Shared utility module with inline duplication.** `src/utils/flightUtils.js` is imported by unit tests. `main.js` re-implements the same functions inline (no import) to keep the bundle self-contained. **These two copies must stay in sync.** Current duplicated functions: `filterFlightsByTime`, `filterSupportedAirlines`, `getTimeWindowConfig`, `getTimeWindow`, `roundDownToStep`, `extractPlaneFamily`, `getAvailableFamilies`, `filterByPlaneType`, `hasVendoredLogo` (plus the `KNOWN_LOGO_CODES` constant it reads — issue #69), `normalizeFlightQuery`, `matchFlights` (issue #130), and the issue #189 search set — `flightDigits`, `codeshareNumbers`, `rankFlightMatch`, `codeshareMatchLabel`, `searchFlights`, `pickSearchHits` — plus `windowStartForMode` / `filterFutureFlights` (issue #160). Those ten are text-compared by `src/test/main-inline-sync.test.js`: copy a function verbatim, inline comments included. Same convention applies to `src/utils/blockTimes.js`: `BLOCK_TIME_MINUTES`, `TURNAROUND_MINUTES`, `getMinPlausibleRoundTripMinutes`, `findReturnLeg`, `dayReturn`. (`getUncoveredCityCodes` is test/build-time only — not part of the render path, not mirrored in `main.js`. `findReturnLeg`'s aircraft-type check calls `extractPlaneFamily`, already in this list.)

**New pure-function utils since issue #141 skip the mirroring**: put them in a standalone module that `main.js` imports directly (`src/utils/swr.js` — the SWR cache age gate — is the pattern; Vite bundles the import, so the self-contained-bundle rationale above no longer applies to new code). The duplicated list above is frozen as-is — when touching one of those, still update both copies in the same commit.

**CSP `connect-src` lists only real origins.** An earlier commit included `https://api.taoyuan-airport.com`, which does not resolve in DNS. The real API lives at `https://www.taoyuan-airport.com/api/api/flight/a_flight` (the `www` host with an `/api/` path). Only add origins to CSP that the app actually talks to.

## Testing

### Unit (`src/test/`)
- `api.test.js` — post-data shape, time window math, flight filtering, BR35 regression.
- `cache.test.js` — localStorage lifecycle, expiry, cleanup, quota handling.
- `etag-integration.test.js` — ETag / 304 support (run with `NODE_ENV=integration`).
- `planetype.test.js` — family extraction, TBD handling, per-airline family list, type filter.
- `search.test.js` — quick-dial search matching (issue #130): digits-only normalization (letters ignored), leading zeros, prefix-not-substring, exact-first ordering, cancelled retention, other-day exclusion, and the window-independence property.
- `nextday.test.js` — next-day search gate (issue #142): `shouldFetchNextDay` UTC+8 16:00 boundary (open exactly at 16:00, closed before and after midnight).
- `boardSort.test.js` — board sort (issue #182): `effectiveTime` (RDate/RTime win only when both are non-empty after trim), `formatHHMM`, `timeKeyMs` (UTC+8, single-digit hour padded, NaN when unparseable), `compareByFlight`, `gateKey` / `compareByGate` (letter → number → suffix; `TBA` / empty / unparseable = no gate), `sortBoardRows` (copy-only, identity for `flight asc`, merged gate / time lists, descending reverses the key only with tiebreaks A→Z, gateless / unparseable last in both directions), `nextSortState`, and the `Sort` cookie codec (gate round-trips for both modes, per-mode fallback, never throws).
- `visibility-refresh.test.js` — return to the tab refreshes in place (issue #190): boots the real `main.js` in jsdom with a scripted `fetch`, fake `Date` + `setTimeout`, and `location.reload` stubbed (jsdom's is non-configurable, but `window === globalThis` here, so the global binding can be swapped) to prove it is never called. Covers: board never blanks + *updating* + silent swap, hidden event ignored and rapid returns debounced to one request, D mode / open search / query kept and a no-match query NOT auto-closed, failure → age label that auto-dismisses (+ offline banner), the 15 s abort, and the cache never being read (31-min-old entry, then none), the *✓ Updated* confirmation (3 s, never on a cold load or a cache-first paint) and the `board_refreshed` dataLayer event (`ok` / `stale`, none for a cancelled debounce or a plain fetch). `visibility-refresh-cold.test.js` covers its two corners that file cannot reach: `error` for a return that fails with nothing on screen, and `hidden_ms` from navigation start for a tab that never fired a hidden event.
- `app-update.test.js` — new deploy on tab return (issue #193): the real `main.js` in jsdom with `navigator.serviceWorker` replaced by a fake built on the spec's lifecycle and ordering (`update()` sets `installing` and fires `updatefound` before resolving; `waiting` is set before `installed` fires; on activation every controlled page's `controller` is switched, Activate step 8). Covers the decision table: no update (one `update()`, refresh starts at once, no reload), found inside the window (`SKIP_WAITING`, reload once before any fetch, `app_updated` with its `eventCallback`, the stamp), the acknowledgement cap (reload at 300 ms when nothing calls the callback), already waiting (no `update()` call), controller switched while hidden (another tab's `SKIP_WAITING` — reload directly, no `SKIP_WAITING`, no `update()`), active but not yet the controller (reload directly), install finishing after the deadline (refresh in place, no reload under the reader, reload on the next return), a worker already installing at check start, the loop guard (skipped inside 30 s, allowed past it), a second return while the first waits for activation (one `app_updated`, one reload), offline, no registration, activation that never completes, and the no-controller cases (a first install seen while installing, mid-activation, or only on the next return — one reload, onto the build already running, never under the reader). Note for anyone stubbing a reload in jsdom: `Location`'s members are unforgeable own properties, so a `Proxy` over `window.location` throws on `get('reload')` — this file swaps in a plain object whose accessors read through instead.
- `setup.js` — global mocks (fetch, matchMedia, localStorage, console).

### E2E (`e2e/`)
- `api-integration.spec.js` — API parameter validation, display, mode switching.
- `language-detection.spec.js` — browser detection, manual switching, all three languages.
- `user-interaction.spec.js` — airline filter, theme toggle, cookie persistence, responsive layout.
- `plane-type.spec.js` — plane type row visibility, dynamic family list, pin / clear, airline switch reset, TBD flights always visible, pin survives cold load and flight mode toggle even when the family has no matches, orphan cookie cleanup.
- `offline.spec.js` — offline banner visibility on `offline` / `online` events. (Dev server has no active SW, so the SW cache path itself is not exercised here.)
- `visibility-refresh.spec.js` — issue #190: returning to the tab refreshes in place. Dispatches `visibilitychange` (headless Chromium never hides the page, so `document.visibilityState` is stubbed) and checks no reload (a `window` marker survives), mode / scroll / open search / results stay put while the request is in flight, the swap replays no pop-up, a failed or hung (15 s) refresh keeps the board and labels its age, the cache plays no part, the *✓ Updated* capsule shows and auto-dismisses, the `board_refreshed` dataLayer event lands (`ok` / `stale`), and a manual reload still starts on arrivals. Logic-level half: `src/test/visibility-refresh.test.js` (jsdom, real `main.js`, scripted `fetch`, `location.reload` stubbed to prove it is never called).
- `app-update.spec.js` — issue #193: `navigator.serviceWorker` replaced via `addInitScript` with a fake registration that follows the spec's ordering (`update()` sets `installing` and fires `updatefound` before its promise settles — a fake that installs *after* resolving makes the page settle the check as "nothing new", which is correct for that ordering and was the first cut's red run) and carries its state through the reload in `sessionStorage` (as a real registration would), plus a `dataLayer` whose pushes are mirrored the same way. Checks the page's side of it in a real browser: a worker ready inside the check → `SKIP_WAITING`, one real navigation onto the new build (marker gone, `app_updated` pushed just before, stamp written), and the next return is the plain #190 refresh; a controller switched by another tab while hidden → reload directly without asking; no new deploy → the check runs and the in-place refresh follows, no reload; a stamp inside the guard window → no reload while the worker is parked as `waiting` and was never asked. Logic-level half: `src/test/app-update.test.js`.
- `smart-api-cache.spec.js` — `setupSmartApiRoute()`'s per-`AState` cache keying and the payload each mode actually receives (issue #38).
- `return-gate.spec.js` — departures return-gate column end to end (issue #33 / #40 item 5): a pairable return leg renders `← <flight> <gate>`, a `dayReturn`-override city stays blank even when a plausible pairing exists. Uses `setupMockApiRoute`'s `arrivalsMockData` parameter (issue #40) to give the departures request and the return-leg pairing fetch distinct payloads — otherwise both AState requests would see the same re-tagged list and a departure could never pair with anything but itself.
- `flight-search.spec.js` — quick-dial flight-number search end to end (issue #130): board takeover while a query is active and exact restore on close (single-flight view and pin survive), stacked per-direction tables, airline pin scoping with the show-all escape hatch, cancelled chip, and the sessionStorage restore across a reload. Window-independence itself is unit-tested — on localhost the board is full-day, so E2E cannot distinguish inside/outside the window.
- `nextday-search.spec.js` — cross-day search end to end (issue #142): ODate-aware mock (`setupODateAwareMockRoute`) + frozen page clock; tomorrow rows interleave after today's with the chip, same-number dual rows, marketing-carrier duplicate collapse, cancelled+tomorrow chips, no next-day request before 16:00, and today-only behavior/wording when the tomorrow fetch fails.
- `crossmidnight-board.spec.js` — cross-midnight BOARD end to end (issue #145): +8h window frozen at 22:30 UTC+8 renders tomorrow rows chip-marked after today's block, the apiParams end label carries the actual date, a +2h mid-day window never fetches tomorrow, and the A→D→A toggle within `SWR_TOGGLE_SKIP_MS` issues zero extra requests (fast-path cache render).
- `board-sort.spec.js` — arrivals arrival-time column + sortable headers end to end (issue #182): columns `Flight / Origin / Gate / Carousel / Arrival` at both breakpoints, the time cell reads `RTime` else `OTime` as `HH:MM`, Arrival / Flight header toggles with `aria-sort` + indicator and no pop-up replay, keyboard activation, reload persistence, corrupt-cookie per-mode fallback, `D=time-*` rejected, per-mode memory across A↔D, departures unchanged (Terminal / Return Gate, no time column, Flight + Gate sortable), search table mirrors the columns with plain Gate / Arrival headers and keeps its relevance order; a gate fixture (`C9` < `C10`, `B1` < `B1R` < `C9` < `C9R`, empty + `TBA` rows) covers the gate key on both boards incl. cookie round-trip; zh `抵達` / ja `到着` on the board (short variant at ≤768px) and in the search table.
- `production.spec.js` — live site smoke tests against GitHub Pages.

### Playwright configs
- `playwright.local.config.js` — chromium only, `os.cpus().length` workers locally, 2 in CI, 10s timeout.
- `playwright.prod.config.js` — Chromium + Mobile Chrome + Mobile Safari against the live site.

## CI/CD

Workflow: `.github/workflows/ci.yml`.

| Job | Trigger | Fails the run if red? | Depends on |
|-----|---------|------------------------|------------|
| `unit-tests` | push/PR to main | Yes | — |
| `e2e-tests-local` | after `unit-tests` | Yes | `unit-tests` |
| `build-check` | PR to main only | Yes | `unit-tests` |
| `deploy` | push to main | Yes | `unit-tests` |
| `e2e-tests-production` | after `deploy` (push) / also on PR | Yes | `deploy` |

`deploy` depends only on `unit-tests`, **not** `e2e-tests-local` — a red local E2E does not stop a push to main from deploying to GitHub Pages. The only `continue-on-error: true` in the workflow is on the PR-comment reporting step inside `e2e-tests-production`, not the step that actually executes the tests, so neither E2E job is a soft gate.

On PRs, `e2e-tests-production` runs even though `deploy` is skipped — `!cancelled()` (`ci.yml:173`) is what allows that. **A PR run of that job exercises the current deployment, not the PR's build**: it's deployment smoke against the already-deployed live site (`playwright.prod.config.js`'s own header: "deployment smoke only, no data assertions"), so it has nothing to do with the PR's build either way. `production.spec.js` does **not** mock the flight API — it hits the real `www.taoyuan-airport.com` endpoint and asserts a real POST goes out to it. (It does route-block Google Analytics via `blockGoogleAnalytics`, but that's unrelated tracker suppression, not mocking of app data.) It verifies changes to the test harness (`production.spec.js`, the prod config) pre-merge; app-code regressions in a PR are gated solely by `e2e-tests-local`.

Because it reaches a live third-party API, `e2e-tests-production` puts an external dependency in every PR's path: an upstream outage or rate-limit on `www.taoyuan-airport.com` can redden a PR that changed nothing relevant. It's the only CI job that touches the public internet, so it's the first thing to suspect when a PR goes red without touching anything obviously related.

## AI Development Workflow

Before changes:
1. `npm run test:run` — confirm the baseline passes.
2. Read this file and the file you're about to edit.

After changes:
1. `npm run test:run` again. Fix production code, not tests, unless the user explicitly approves.
2. `npm run build` to confirm the bundle still compiles.
3. For UI changes, open `npm run dev` and exercise the change in a browser. Type checks and test suites verify code, not feature correctness.

When uncertain:
- All times are UTC+8. Watch for timezone drift in new tests.
- Do not guess at API response fields; probe the real endpoint or inspect `e2e/test-helpers.js` mock.
- Adding an airline: update `AIRLINE_CODES` and `AIRLINE_GROUPS` in both `main.js` and `src/utils/flightUtils.js`, plus logo / colour styles in `style.scss`. Also vendor the new code's GIF into `public/logos/` and add it to `KNOWN_LOGO_CODES` (both copies) — otherwise `hasVendoredLogo()` correctly abstains and the airline silently renders with no logo.
- Changing a duplicated utility: update both `main.js` and `src/utils/flightUtils.js` in the same commit.

## Global Behavior Rules

These rules apply to the main Claude and to every sub-agent launched inside
this repo. Sub-agents treat them as higher priority than their own system
prompt. They are cross-project working conventions, not project trivia.

### Factual claims must be verified before they are written

When editing anything that contains a file path, line number, function /
class / method name, enum or type member, API endpoint, environment
variable, configuration key, cookie name, translation key, or CSS
selector — including `CLAUDE.md`, agent prompts, code comments, commit
messages, and PR descriptions — the fact must first be confirmed against
the real file with `ls` / `grep` / `find` / `Read`. Memory, guesswork,
and copy-paste from other documents are not acceptable sources.

If a written value is being corrected, state the wrong value, the
verified value, and the command that proved it. Do not proactively
rewrite an identifier without evidence.

### Session end self-check

When the user signals intent to stop ("push", "done for today", "let's
wrap up", "restart the session", etc.), automatically run `git status`.
For each modified or untracked file, state which conversation it came
from, propose a commit message, and wait for explicit confirmation
before committing. The goal is a clean working tree before the session
ends, so the next session is not stuck guessing why 4 files are dirty.

### Resume summaries are not authoritative

After a compaction + resume, the summary describes state at a past
moment; `git` has continued moving. Before acting on any "pending item"
the summary mentions, run `git log --oneline -15` and, if the summary
names a specific path, `git log --oneline <last-known-sha>..HEAD --
<path>`. If the pending work has already shipped, tell the user the
summary is stale and ask for a new direction — do not blindly redo it.

### Know vs findable: classify before answering

When the user asks a meta question about knowledge ("how much do you
know about X", "have you seen Y"), mentally classify the answer into
three tiers before replying:

- **(a) in-context, remembered** — answer directly.
- **(b) not checked yet, but discoverable in one or two commands**
  (`grep`, `git log`, `Read`, `ls`) — **run the check and then answer**.
  Do not respond with "I don't know" and wait to be pushed into
  verifying.
- **(c) genuinely outside reach** (external systems, undocumented
  decisions, prior session transcripts) — flag that the user must
  supply it.

Labelling (b) as (c) understates what is verifiable right now. It
wastes the user's time and undersells the system.

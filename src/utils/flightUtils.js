// Flight data processing utilities
// These functions are extracted from main.js for reuse in tests

export const AIRLINE_CODES = ['BR', 'CI', 'JX'];

// Subsidiary airlines grouped under parent companies
// B7 (UNI Air / 立榮航空) → BR (EVA Air / 長榮航空)
// AE (Mandarin Airlines / 華信航空) → CI (China Airlines / 中華航空)
export const AIRLINE_GROUPS = {
    'BR': ['BR', 'B7'],
    'CI': ['CI', 'AE'],
    'JX': ['JX']
};

// Airline codes with a vendored logo file in public/logos/ (issue #69).
// An ACode outside this set (new route, codeshare, API change) has no
// local file, so hasVendoredLogo() returning false renders with no logo
// image rather than a broken <img src>.
export const KNOWN_LOGO_CODES = ['BR', 'B7', 'CI', 'AE', 'JX'];

/**
 * Whether a vendored logo file exists locally for this airline code.
 */
export function hasVendoredLogo(code) {
    return KNOWN_LOGO_CODES.includes(code);
}

/**
 * Get UTC+8 date string in YYYY/MM/DD format
 */
export function getUTC8Date() {
    const nowUTC = new Date();
    const utc8Time = new Date(nowUTC.getTime() + 8 * 60 * 60 * 1000);
    return utc8Time.toISOString().split('T')[0].replace(/-/g, '/');
}

/**
 * Issue #142 — owner decision: 16:00 UTC+8 opens the next-day search
 * window (+8h just crosses midnight, and the morning flights a night search
 * targets are unreachable in today's payload). Pure so the boundary is
 * unit-testable; mirrored in main.js per the dual-copy rule (keep in sync).
 * @param {Date} now - Current instant.
 * @returns {boolean} True when the UTC+8 wall-clock hour is 16:00 or later.
 */
export function shouldFetchNextDay(now) {
    const utc8Time = new Date(now.getTime() + 8 * 60 * 60 * 1000);
    return utc8Time.getUTCHours() >= 16;
}

/**
 * Format Date object to UTC+8 HH:mm string
 */
export function formatToUTC8_HHMM(dateObj) {
    const utc8EquivalentDate = new Date(dateObj.getTime() + (8 * 60 * 60 * 1000));
    const hours = utc8EquivalentDate.getUTCHours().toString().padStart(2, '0');
    const minutes = utc8EquivalentDate.getUTCMinutes().toString().padStart(2, '0');
    return `${hours}:${minutes}`;
}

/**
 * Get time window configuration based on flight mode.
 * `forwardHours` (issue #88) is how many hours the window reaches forward
 * from its start; it replaces the old fixed `durationMinutes: 120` as the
 * single source of truth for window length (120 minutes == the historical
 * +2h). Default 2 keeps every existing 1-argument call at the old behavior.
 */
export function getTimeWindowConfig(mode, forwardHours = 2) {
    if (mode === 'A') { // Arrival
        return {
            roundingStepMinutes: 10,
            offsetFromRoundedMinutes: -40,
            forwardHours
        };
    } else { // Departure
        return {
            roundingStepMinutes: 10,
            offsetFromRoundedMinutes: 0,
            forwardHours
        };
    }
}

/**
 * Round down time to specified interval in minutes
 */
export function roundDownToStep(date, stepMinutes) {
    const rounded = new Date(date.getTime());
    const minutes = rounded.getMinutes();
    const roundedMinutes = Math.floor(minutes / stepMinutes) * stepMinutes;
    rounded.setMinutes(roundedMinutes, 0, 0);
    return rounded;
}

/**
 * Last millisecond (23:59:59.999) of the UTC+8 calendar day that `now`
 * falls in, as an absolute instant (issue #88). Taipei is a fixed +8
 * offset with no DST, so Taipei midnight is always UTC 16:00.
 */
export function endOfUTC8Day(now = new Date()) {
    const utc8 = new Date(now.getTime() + 8 * 60 * 60 * 1000);
    return new Date(Date.UTC(
        utc8.getUTCFullYear(), utc8.getUTCMonth(), utc8.getUTCDate(),
        15, 59, 59, 999
    ));
}

/**
 * Calculate time window based on configuration and current time.
 * Issue #88: the forward edge is `forwardHours` past the window start.
 * The anchor is the day of `now`, not of `windowStart` — the arrivals
 * −40 min backward component legally places windowStart on the previous
 * day around Taipei midnight.
 *
 * Issue #145 (revising #88's truncation): windowEnd is NO longer clamped
 * to now's own UTC+8 day — when `forwardHours` reaches past midnight the
 * window legally extends into tomorrow's early hours. Callers get
 * `crossesMidnight` instead and must treat tomorrow rows as chip-marked
 * board data pulled from the next-day store (never silently mixed into
 * today's payload).
 */
export function getTimeWindow(config, initialNow = new Date()) {
    const roundedLocalNow = roundDownToStep(initialNow, config.roundingStepMinutes);
    
    const windowStart = new Date(roundedLocalNow.getTime() + (config.offsetFromRoundedMinutes * 60 * 1000));
    const windowEnd = new Date(windowStart.getTime() + (config.forwardHours * 60 * 60 * 1000));
    windowEnd.setSeconds(59, 999);
    const endOfDay = endOfUTC8Day(initialNow);
    const crossesMidnight = windowEnd.getTime() > endOfDay.getTime();
    return { windowStart, windowEnd, crossesMidnight };
}

/**
 * Filter flights by time window
 */
export function filterFlightsByTime(flights, mode = 'A', now = new Date(), forwardHours = 2) {
    const config = getTimeWindowConfig(mode, forwardHours);
    const { windowStart, windowEnd } = getTimeWindow(config, now);

    return flights.filter(flight => {
        const ODateTime = new Date(`${flight.ODate.replace(/\//g, '-')}T${flight.OTime}+08:00`);
        const RDateTime = flight.RDate && flight.RTime
            ? new Date(`${flight.RDate.replace(/\//g, '-')}T${flight.RTime}+08:00`)
            : null;

        const isODateTimeInRange = ODateTime && ODateTime >= windowStart && ODateTime <= windowEnd;
        const isRDateTimeInRange = RDateTime && RDateTime >= windowStart && RDateTime <= windowEnd;

        return isODateTimeInRange || isRDateTimeInRange;
    });
}

/**
 * Filter supported airlines and exclude cancelled flights
 */
export function filterSupportedAirlines(flights) {
    const allCodes = Object.values(AIRLINE_GROUPS).flat();
    return flights.filter(flight =>
        allCodes.includes(flight.ACode) &&
        (!flight.Memo.toLowerCase().includes("取消") && !flight.Memo.toLowerCase().includes("cancelled"))
    );
}

/**
 * Create API request post data
 */
export function createApiPostData(flightMode, language) {
    return {
        "ODate": getUTC8Date(),
        "OTimeOpen": null,  // IMPORTANT: Keep null to fetch full day data
        "OTimeClose": null, // IMPORTANT: Keep null to fetch full day data
        "BNO": null,
        "AState": flightMode,
        "language": language === "zh" ? "ch" : language,
        "keyword": ""
    };
}

/**
 * Extract aircraft family from PlaneNo.
 * Examples: "A321-200" -> "A321", "B777-300ER" -> "B777", "A350-900" -> "A350".
 * Returns null for TBD values ("", "-", null, undefined) or unparseable strings.
 */
export function extractPlaneFamily(planeNo) {
    if (!planeNo) return null;
    const trimmed = String(planeNo).trim();
    if (trimmed === '' || trimmed === '-') return null;
    const match = trimmed.match(/^([AB]\d{3})/);
    return match ? match[1] : null;
}

/**
 * Collect the list of aircraft families present in the given flights,
 * sorted ascending. TBD flights contribute nothing.
 */
export function getAvailableFamilies(flights) {
    const families = new Set();
    for (const flight of flights) {
        const family = extractPlaneFamily(flight.PlaneNo);
        if (family) families.add(family);
    }
    return Array.from(families).sort();
}

/**
 * Filter flights by aircraft family. TBD flights (no resolvable family) always
 * pass so pilots do not miss their assignment before the fleet is confirmed.
 */
export function filterByPlaneType(flights, family) {
    if (!family) return flights;
    return flights.filter(flight => {
        const flightFamily = extractPlaneFamily(flight.PlaneNo);
        if (flightFamily === null) return true;
        return flightFamily === family;
    });
}

// ---------------------------------------------------------------------------
// Issue #130 — quick-dial flight-number search. Mirrored inline in main.js
// (same dual-copy convention as the functions above).

// Normalize user input (issue #130): digits-only quick dial — NFKC folds
// full-width IME forms, then everything that is not a digit is stripped.
// Letters and separators are ignored entirely ("BR178", "br 178" and
// "BR-178" all search "178"; issue #189 keeps this and just says so); the
// airline pin does the carrier scoping.
export function normalizeFlightQuery(query) {
    return String(query ?? '')
        .normalize('NFKC')
        .replace(/[^0-9]/g, '');
}

// Digits of one flight number, leading zeros stripped ("BR0178" -> "178").
export function flightDigits(value) {
    const m = String(value ?? '').match(/\d+/);
    return (m ? m[0] : '').replace(/^0+/, '');
}

// Issue #189 — the codeshare numbers a row carries in the API's `sharing`
// field. Live shape (PR probe, 2026-12-12: an array of objects, populated on
// roughly half of the operating-day rows):
//   [{ ACode: "HX", AName: "香港航空", FlightNo: "1836", flightCode: "HX1836", check: false }]
// Only well-formed designators come back (2-3 alphanumeric airline code,
// 1-4 digits, optional letter suffix), canonical uppercase. Anything else in
// the field is ignored rather than guessed at; a missing or non-array field
// is simply "no codeshare". Future-day payloads carry separate rows per
// marketing carrier and an empty `sharing` (issue #67) — nothing to read.
export function codeshareNumbers(flight) {
    const raw = flight?.sharing;
    if (!Array.isArray(raw)) return [];
    const numbers = [];
    for (const entry of raw) {
        // FlightNo is the digits (an airline code may itself end in a digit
        // — B7178 is B7 + 178 — so they cannot be re-derived from the
        // designator); flightCode is the display form.
        const digits = flightDigits(entry?.FlightNo);
        const designator = String(entry?.flightCode || `${entry?.ACode ?? ''}${entry?.FlightNo ?? ''}`)
            .trim()
            .toUpperCase()
            .replace(/\s+/g, '');
        if (digits.length <= 4 && /^[A-Z0-9]{2,3}\d{1,4}[A-Z]?$/.test(designator) && designator.includes(digits)) {
            numbers.push({ designator, digits });
        }
    }
    return numbers;
}

// Issue #189 — how one row ranks against the query digits. 0 = a number on
// the row equals the query, 1 = starts with it, 2 = merely contains it (only
// when `contains` is on), null = no match. "A number on the row" is its own
// FlightNo or any codeshare number.
function rankFlightMatch(flight, queryDigits, contains) {
    const tierOf = (digits) => (digits === queryDigits ? 0
        : digits.startsWith(queryDigits) ? 1
            : (contains && digits.includes(queryDigits) ? 2 : null));
    const own = tierOf(flightDigits(flight.FlightNo));
    let shared = null;
    for (const { digits } of codeshareNumbers(flight)) {
        const tier = tierOf(digits);
        if (tier !== null && (shared === null || tier < shared)) shared = tier;
    }
    if (own === null) return shared;
    if (shared === null) return own;
    return Math.min(own, shared);
}

// Match the full-day search store against a raw query string.
//
// Rules (issue #130):
// - digit PREFIX match with leading zeros stripped; exact matches sort
//   FIRST, so a fully typed flight number always surfaces above vague hits
//   and the caller's display cap can never hide it;
// - rows from another operating day are excluded (full-day pulls may carry
//   them - see returnleg.test.js);
// - cancelled rows are NOT dropped here - the presentation layer flags them.
//
// Issue #189:
// - codeshare numbers (`sharing`) match exactly like the row's own number;
// - `contains` also admits rows whose number merely CONTAINS the query,
//   ranked after every exact/prefix hit. Off by default — the caller widens
//   only when the narrow match is empty (see searchFlights).
//
// Returns every match sorted; the caller applies the display cap.
export function matchFlights(flights, query, todayStr, contains = false) {
    const queryDigits = flightDigits(normalizeFlightQuery(query));
    if (!queryDigits) return []; // empty or all zeros — nothing usable

    const rankOf = (flight) => rankFlightMatch(flight, queryDigits, contains);

    return flights
        .filter(flight => flight.ODate === todayStr)
        .filter(flight => rankOf(flight) !== null)
        .sort((a, b) => {
            // Exact hits (a number equals the query) float above prefix
            // matches, which float above mere "contains" matches.
            const diff = rankOf(a) - rankOf(b);
            if (diff !== 0) return diff;
            if (a.ACode !== b.ACode) return a.ACode < b.ACode ? -1 : 1;
            return (parseInt(flightDigits(a.FlightNo), 10) || 0) - (parseInt(flightDigits(b.FlightNo), 10) || 0);
        });
}

// Issue #189 — the codeshare number that made `flight` a hit, for the row's
// "codeshare" note. It follows the ranking (exact < prefix < contains, review
// F1): the best-tier codeshare number, named only when it beats the row's own
// number. Null when the own number explains the hit at the same or a better
// tier, or when no codeshare number matches at all.
export function codeshareMatchLabel(flight, query) {
    const queryDigits = flightDigits(normalizeFlightQuery(query));
    if (!queryDigits) return null;
    // The same tiers as rankFlightMatch, contains allowed: the row is on
    // screen through one of these numbers, whichever ranked it.
    const tierOf = (digits) => (digits === queryDigits ? 0
        : digits.startsWith(queryDigits) ? 1
            : (digits.includes(queryDigits) ? 2 : null));
    let best = null;
    for (const { designator, digits } of codeshareNumbers(flight)) {
        const tier = tierOf(digits);
        if (tier !== null && (best === null || tier < best.tier)) best = { tier, designator };
    }
    // The own number explains the hit as well or better: nothing to add.
    const own = tierOf(flightDigits(flight.FlightNo));
    if (own !== null && (best === null || own <= best.tier)) return null;
    return best?.designator ?? null;
}

// Issue #189 — one store's search answer.
//
// hits: the exact/prefix matches that have not passed the cutoff (all of
//   them when `cutoff` is off).
// contains: rows whose number merely CONTAINS the query, cutoff-bound.
//   pickSearchHits shows them only when no store has a direct match left —
//   "narrow wins" keeps a short query from suddenly listing every number
//   with those digits in the middle.
// flown: the exact/prefix matches the cutoff removed — a familiar number
//   that shows nothing is almost always a flight that already went. Reported
//   only when no direct match survived; always empty with `cutoff` off.
export function searchFlights(flights, query, todayStr, { now = new Date(), cutoff = true } = {}) {
    const keep = (rows) => (cutoff ? filterFutureFlights(rows, now) : rows);
    const direct = matchFlights(flights, query, todayStr);
    const visible = keep(direct);
    return {
        // Exact/prefix matches still ahead (all of them when `cutoff` is off).
        hits: visible,
        // Numbers that merely CONTAIN the query — computed only when this
        // store has no direct match left, the one state in which
        // pickSearchHits can ever use them — and never for a single digit
        // (review F3): with no "7xx" left, "7" would list 20 arbitrary rows
        // whose number merely happens to contain a 7. A one-digit query then
        // gets the flown rows or the plain empty state.
        contains: visible.length || flightDigits(normalizeFlightQuery(query)).length < 2
            ? []
            : keep(matchFlights(flights, query, todayStr, true)),
        // What the cutoff removed — reported only when no direct match
        // survived, because only then is it the whole reason today's answer
        // is not the usual one.
        flown: cutoff && !visible.length ? direct : [],
    };
}

// Issue #189 — the rows to show for one query across the loaded stores: the
// exact/prefix matches, or — only when NO store has one left — the numbers
// that merely contain the query. One mode per query: a prefix hit anywhere
// keeps the whole result narrow, so widened rows can neither crowd out nor
// outrank the usual ones. Each store keeps its own block (today, then
// tomorrow) and its own order.
export function pickSearchHits(searches) {
    const widened = searches.every(search => search.hits.length === 0);
    return searches.flatMap(search => (widened ? search.contains : search.hits));
}

// Issue #160 — search cutoff. The board filters by a forward time window
// (filterFlightsByTime in main.js), but the search path consumed the full-day
// store with a date-only check, so a 22:00 query still surfaced the 07:00
// arrival from that same morning. Search intent is "my next flight", but the
// lower bound is the board window's START for the row's mode — NOT `now`
// (owner decision 2026-09-17T14:50Z): a flight that landed or departed minutes
// ago must stay findable for pickup lookups. windowStartForMode mirrors
// getTimeWindow/getTimeWindowConfig in main.js: round now down to the nearest
// 10 minutes, arrivals (A) start 40 minutes BEFORE the rounded time,
// departures (D) AT it. There is deliberately NO upper bound — today's
// not-yet-flown rows must stay visible all day, and tomorrow's matches never
// reach this filter.
//
// Effective time = revised RDate/RTime when BOTH parts exist, else the
// scheduled ODate/OTime (the repo's all-or-nothing R-pair convention, parsed
// as UTC+8 exactly like filterFlightsByTime / boardTomorrowRows). Cancelled
// rows go through the same check — a cancellation from before the window
// start is useless when looking for the next flight (owner decision, issue
// #160). A row whose time is missing or unparseable abstains (kept): the
// cutoff only removes flights it can positively place before the window start.
function windowStartForMode(mode, now) {
    const rounded = new Date(now.getTime());
    rounded.setMinutes(Math.floor(rounded.getMinutes() / 10) * 10, 0, 0);
    return new Date(rounded.getTime() + (mode === 'A' ? -40 : 0) * 60 * 1000);
}

export function filterFutureFlights(flights, now = new Date()) {
    const isBeforeWindowStart = (flight) => {
        const revised = flight.RDate && flight.RTime;
        const dateStr = revised ? flight.RDate : flight.ODate;
        const timeStr = revised ? flight.RTime : flight.OTime;
        if (!dateStr || !timeStr) return false;
        const effective = new Date(`${String(dateStr).replace(/\//g, '-')}T${timeStr}+08:00`);
        if (Number.isNaN(effective.getTime())) return false;
        return effective < windowStartForMode(flight.AState, now);
    };
    return flights.filter(flight => !isBeforeWindowStart(flight));
}

/**
 * Parse API response and apply all filtering logic
 */
export function parseApiResponse(apiData, flightMode = 'A', currentTime = new Date(), forwardHours = 2) {
    // 1. Sort flights
    const sortedFlights = apiData.sort((a, b) => {
        if (a.ACode < b.ACode) return -1;
        if (a.ACode > b.ACode) return 1;
        const flightNumberA = parseInt(a.FlightNo.match(/\d+/), 10);
        const flightNumberB = parseInt(b.FlightNo.match(/\d+/), 10);
        return flightNumberA - flightNumberB;
    });

    // 2. Filter supported airlines
    const supportedFlights = filterSupportedAirlines(sortedFlights);

    // 3. Filter by time
    const timeFilteredFlights = filterFlightsByTime(supportedFlights, flightMode, currentTime, forwardHours);

    return timeFilteredFlights;
}
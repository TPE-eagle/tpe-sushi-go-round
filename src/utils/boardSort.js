// Board sort — issue #182.
//
// Pure helpers behind the arrivals board's ATA column and its sortable
// headers, imported by main.js directly (new utils since issue #141 are not
// mirrored inline — see CLAUDE.md "New pure-function utils since issue
// #141"). Three concerns live here so that the ATA CELL and the SORT read
// the very same effective time (never one source for display and another
// for ordering), and so the Sort cookie's format is pinned by unit tests
// (src/test/boardSort.test.js) rather than only by the code that parses it.

export const SORT_KEYS = ['flight', 'time'];
export const SORT_DIRS = ['asc', 'desc'];
export const SORT_MODES = ['A', 'D'];

// With no cookie (or a bad one) the board is in today's order: the ingest
// sort in processFetchedData (ACode ascending, numeric FlightNo ascending)
// — existing users see zero change until they click a header.
export const DEFAULT_SORT = Object.freeze({ key: 'flight', dir: 'asc' });

export function defaultSortState() {
    return {
        A: { ...DEFAULT_SORT },
        D: { ...DEFAULT_SORT },
    };
}

// Effective time of a row. The API has only ODate/OTime (scheduled) and
// RDate/RTime (revised: actual once Memo=已到, otherwise the estimate).
// `revised` requires BOTH fields non-empty after trim — an empty string is
// not nullish, so `RTime ?? OTime` alone would happily read '' as a value.
export function effectiveTime(flight) {
    const rDate = String(flight?.RDate ?? '').trim();
    const rTime = String(flight?.RTime ?? '').trim();
    const revised = rDate !== '' && rTime !== '';
    return {
        revised,
        date: revised ? rDate : String(flight?.ODate ?? '').trim(),
        time: revised ? rTime : String(flight?.OTime ?? '').trim(),
    };
}

// Cell display: `HH:MM`, seconds dropped. Anything that is not HH:MM(:SS)
// is shown verbatim — a value we don't understand is surfaced, not blanked.
export function formatHHMM(time) {
    const match = /^(\d{1,2}):(\d{2})(?::\d{2})?$/.exec(String(time ?? '').trim());
    return match ? `${match[1].padStart(2, '0')}:${match[2]}` : String(time ?? '');
}

// Sort key for the time column: date+time parsed as UTC+8 (the rule
// filterFutureFlights and boardTomorrowRows already apply — the API dates
// as `YYYY/MM/DD`, so slashes become dashes before Date() sees them).
// NaN when either field is missing or unparseable; the comparator puts
// those rows last and never drops them.
export function timeKeyMs(flight) {
    const { date, time } = effectiveTime(flight);
    if (!date || !time) return NaN;
    const ms = new Date(`${date.replace(/\//g, '-')}T${time}+08:00`).getTime();
    return Number.isNaN(ms) ? NaN : ms;
}

function numericFlightNo(flight) {
    const match = String(flight?.FlightNo ?? '').match(/\d+/);
    return match ? parseInt(match[0], 10) : NaN;
}

// "Flight order" = the ingest comparator (ACode ascending, numeric FlightNo
// ascending). A FlightNo without digits compares equal to everything, which
// is exactly how the ingest sort treats NaN today; the index tiebreak below
// keeps those rows stable.
export function compareByFlight(a, b) {
    if (a.ACode < b.ACode) return -1;
    if (a.ACode > b.ACode) return 1;
    const noA = numericFlightNo(a);
    const noB = numericFlightNo(b);
    if (Number.isNaN(noA) || Number.isNaN(noB) || noA === noB) return 0;
    return noA < noB ? -1 : 1;
}

// Sort a COPY for display. `todayRows` and `tomorrowRows` are the two
// blocks displayFlights already renders (today's window rows, then the
// chip-marked next-day rows); both are shared references (flightData /
// currentFilteredFlights / the next-day store), so nothing here sorts in
// place — the result is a fresh array of { flight, tomorrow } entries.
//
//   flight asc  → identity: today's block then tomorrow's block, each in the
//                 order given (the ingest order) — byte-identical to the
//                 pre-#182 board.
//   flight desc → the same two blocks, each reversed by flight order.
//   time *      → ONE list: today's and tomorrow's rows ordered by the
//                 effective time (time → flight order → original index, so
//                 equal times never jitter between renders). The chip still
//                 follows the operating date (a today row delayed past
//                 midnight sits among chipped tomorrow rows, unchipped).
//                 Unparseable times go last in BOTH directions.
export function sortBoardRows(todayRows, tomorrowRows, sort) {
    const entries = [
        ...todayRows.map((flight, index) => ({ flight, index, tomorrow: false })),
        ...tomorrowRows.map((flight, index) => ({ flight, index: index + todayRows.length, tomorrow: true })),
    ];
    if (!sort || !SORT_KEYS.includes(sort.key) || !SORT_DIRS.includes(sort.dir)) return entries;
    if (sort.key === 'flight' && sort.dir === 'asc') return entries;

    const sign = sort.dir === 'desc' ? -1 : 1;
    const byIndex = (a, b) => (a.index - b.index) * sign;
    const byFlightThenIndex = (a, b) => compareByFlight(a.flight, b.flight) * sign || byIndex(a, b);

    if (sort.key === 'flight') {
        // Blocks stay (today first); only the order inside each block flips.
        const todayEnd = todayRows.length;
        return [
            ...entries.slice(0, todayEnd).sort(byFlightThenIndex),
            ...entries.slice(todayEnd).sort(byFlightThenIndex),
        ];
    }

    return entries.sort((a, b) => {
        const timeA = timeKeyMs(a.flight);
        const timeB = timeKeyMs(b.flight);
        const aUnparseable = Number.isNaN(timeA);
        const bUnparseable = Number.isNaN(timeB);
        if (aUnparseable !== bUnparseable) return aUnparseable ? 1 : -1;
        if (!aUnparseable && timeA !== timeB) return timeA < timeB ? -sign : sign;
        return byFlightThenIndex(a, b);
    });
}

// Click semantics for a sortable header: already sorted by that key → flip
// the direction; otherwise switch to that key, ascending. `key` must be
// valid for the mode (departures has no time column) — an invalid key
// returns the state unchanged rather than writing a value the cookie
// parser would later reject.
export function nextSortState(current, key, mode) {
    if (!SORT_KEYS.includes(key)) return current;
    if (mode === 'D' && key === 'time') return current;
    if (current.key === key) return { key, dir: current.dir === 'asc' ? 'desc' : 'asc' };
    return { key, dir: 'asc' };
}

// Sort cookie codec. One string carries both modes, segments in any order:
//   A=time-desc;D=flight-asc
// Parsed PER MODE: unknown segments are ignored, and an unknown key or
// direction — or D=time-* (departures has no time column) — falls back to
// that mode's default while the other mode keeps its valid value. Total on
// every input (never throws): this runs at boot, after getCookie() has
// already fallen back to the raw value on a malformed %-escape.
export function parseSortCookie(raw) {
    const state = defaultSortState();
    if (typeof raw !== 'string') return state;
    for (const segment of raw.split(';')) {
        const eq = segment.indexOf('=');
        if (eq === -1) continue;
        const mode = segment.slice(0, eq).trim();
        const value = segment.slice(eq + 1).trim();
        if (!SORT_MODES.includes(mode)) continue;
        const dash = value.indexOf('-');
        if (dash === -1) continue;
        const key = value.slice(0, dash);
        const dir = value.slice(dash + 1);
        if (!SORT_KEYS.includes(key) || !SORT_DIRS.includes(dir)) continue;
        if (mode === 'D' && key === 'time') continue;
        state[mode] = { key, dir };
    }
    return state;
}

// Inverse of parseSortCookie: always emits both modes, A first, so a
// cookie written by this app round-trips exactly.
export function serializeSortCookie(state) {
    return SORT_MODES
        .map(mode => `${mode}=${state[mode].key}-${state[mode].dir}`)
        .join(';');
}

import { describe, it, expect } from 'vitest'
import {
    normalizeFlightQuery, matchFlights, filterFutureFlights,
    flightDigits, codeshareNumbers, codeshareMatchLabel, searchFlights, pickSearchHits,
} from '../utils/flightUtils.js'

const TODAY = '2026/09/05'
const YESTERDAY = '2026/09/04'

// Full-day search store fixture (issue #130). Pre-cancelled-drop, so the
// cancelled BR881 row is present exactly as processFetchedData stores it.
const store = [
    { ACode: 'BR', FlightNo: '178', AState: 'D', ODate: TODAY, OTime: '08:30:00', Gate: 'C5', StopCode: '', Terminal: '2', BNO: 2, CityCode: 'KIX', Memo: '' },
    { ACode: 'BR', FlightNo: '881', AState: 'D', ODate: TODAY, OTime: '09:15:00', Gate: '', Memo: '取消' },
    { ACode: 'B7', FlightNo: '681', AState: 'D', ODate: TODAY, OTime: '07:00:00', Gate: 'A2', Memo: null },
    { ACode: 'CI', FlightNo: '810', AState: 'A', ODate: TODAY, OTime: '12:05:00', Gate: 'B3', StopCode: '12', Memo: '' },
    { ACode: 'JX', FlightNo: '810', AState: 'A', ODate: TODAY, OTime: '13:40:00', Gate: 'D4', StopCode: '5', Memo: '' },
    { ACode: 'BR', FlightNo: '350', AState: 'A', ODate: TODAY, OTime: '23:30:00', Gate: '', StopCode: '101', Memo: '' },
    { ACode: 'BR', FlightNo: '35', AState: 'A', ODate: TODAY, OTime: '05:10:00', Gate: 'C3', StopCode: '05', Memo: '' },
    { ACode: 'CI', FlightNo: '150', AState: 'A', ODate: YESTERDAY, OTime: '23:30:00', Gate: 'A1', StopCode: '3', Memo: '' },
]

describe('normalizeFlightQuery (digits-only quick dial)', () => {
    it('strips letters and separators — the digits are the query', () => {
        expect(normalizeFlightQuery('BR178')).toBe('178')
        expect(normalizeFlightQuery('br-178')).toBe('178')
        expect(normalizeFlightQuery(' br 178 ')).toBe('178')
        // Issue #189 — the three forms the acceptance list names.
        expect(normalizeFlightQuery('178')).toBe(normalizeFlightQuery('BR178'))
        expect(normalizeFlightQuery('178')).toBe(normalizeFlightQuery('br 178'))
    })

    it('folds full-width IME digits via NFKC', () => {
        expect(normalizeFlightQuery('１７８')).toBe('178')
        expect(normalizeFlightQuery('ＢＲ１７８')).toBe('178')
    })

    it('returns empty for empty or letter-only input', () => {
        expect(normalizeFlightQuery('')).toBe('')
        expect(normalizeFlightQuery('BR')).toBe('')
        expect(normalizeFlightQuery(null)).toBe('')
    })
})

describe('matchFlights', () => {
    it('finds flights by digit prefix across all airlines', () => {
        const codes = matchFlights(store, '810', TODAY).map(f => `${f.ACode}${f.FlightNo}`)
        expect(codes).toEqual(['CI810', 'JX810'])
    })

    it('matches by PREFIX, not substring', () => {
        // "81" must hit 810 but not 881
        const codes = matchFlights(store, '81', TODAY).map(f => `${f.ACode}${f.FlightNo}`)
        expect(codes).toEqual(['CI810', 'JX810'])
    })

    it('exact flight number sorts before prefix hits', () => {
        // "35" hits 35 (exact) and 350 (prefix) — exact first
        const codes = matchFlights(store, '35', TODAY).map(f => `${f.ACode}${f.FlightNo}`)
        expect(codes[0]).toBe('BR35')
        expect(codes).toContain('BR350')
    })

    it('strips leading zeros from the query', () => {
        const codes = matchFlights(store, '035', TODAY).map(f => `${f.ACode}${f.FlightNo}`)
        expect(codes[0]).toBe('BR35')
    })

    it('letters are ignored entirely — "BR178" searches "178"', () => {
        const codes = matchFlights(store, 'BR178', TODAY).map(f => `${f.ACode}${f.FlightNo}`)
        expect(codes).toEqual(['BR178'])
    })

    it('all-zeros query matches nothing', () => {
        expect(matchFlights(store, '0', TODAY)).toEqual([])
        expect(matchFlights(store, '000', TODAY)).toEqual([])
    })

    it('excludes rows from another operating day', () => {
        const codes = matchFlights(store, '150', TODAY).map(f => `${f.ACode}${f.FlightNo}`)
        expect(codes).toEqual([])
    })

    it('RETAINS cancelled rows — search must answer "cancelled", not "no flight"', () => {
        const codes = matchFlights(store, '881', TODAY).map(f => `${f.ACode}${f.FlightNo}`)
        expect(codes).toEqual(['BR881'])
    })

    it('is window-independent: a flight 11 hours from now is searchable', () => {
        // BR350 departs 23:30 — far outside the 2-hour display window for any
        // daytime query — and must still be found.
        const codes = matchFlights(store, 'BR350', TODAY).map(f => `${f.ACode}${f.FlightNo}`)
        expect(codes).toEqual(['BR350'])
    })

    it('returns empty for empty queries', () => {
        expect(matchFlights(store, '', TODAY)).toEqual([])
        expect(matchFlights(store, '   ', TODAY)).toEqual([])
        expect(matchFlights(store, '今日', TODAY)).toEqual([])
    })
})

// Issue #160 — search cutoff. Fixture times live on TODAY
// (2026/09/05); `now` is frozen at 22:00 UTC+8. The lower bound is the
// board window's START per mode (owner update 14:50Z): departures cut at
// 22:00 (roundDown10(now)), arrivals at 21:20 (roundDown10(now) − 40 min
// grace), no upper bound.
describe('filterFutureFlights (search cutoff at windowStart)', () => {
    const now = new Date('2026-09-05T22:00:00+08:00')
    const mk = (over = {}) => ({ ACode: 'BR', FlightNo: '900', AState: 'D', ODate: TODAY, OTime: '08:30:00', Gate: 'C5', Memo: '', ...over })

    it('cuts today flights whose scheduled time already passed, keeps the ones ahead', () => {
        const kept = filterFutureFlights([mk(), mk({ FlightNo: '901', OTime: '23:30:00' })], now)
        expect(kept.map(f => f.FlightNo)).toEqual(['901'])
    })

    it('keeps a departure exactly at the windowStart (roundDown10(now))', () => {
        expect(filterFutureFlights([mk({ OTime: '22:00:00' })], now)).toHaveLength(1)
        // 21:55 is inside the rounding gap but still before windowStart — cut.
        expect(filterFutureFlights([mk({ FlightNo: '906', OTime: '21:55:00' })], now)).toEqual([])
    })

    it('grace zone: an arrival landed minutes ago stays findable (windowStart = roundDown10(now) − 40 min)', () => {
        // now 22:00 -> arrivals windowStart 21:20. A 21:50 arrival (10 min
        // ago) is the pickup case the lower bound exists for.
        const kept = filterFutureFlights([
            mk({ FlightNo: '903', AState: 'A', OTime: '21:50:00' }),
            mk({ FlightNo: '904', AState: 'A', OTime: '21:10:00' }),
            mk({ FlightNo: '905', AState: 'A', OTime: '21:20:00' }),
        ], now)
        expect(kept.map(f => f.FlightNo)).toEqual(['903', '905'])
    })

    it('prefers the revised RDate/RTime over the scheduled time', () => {
        // Scheduled 08:30 (past) revised to 23:10 (ahead) -> kept.
        expect(filterFutureFlights([mk({ RDate: TODAY, RTime: '23:10:00' })], now)).toHaveLength(1)
        // Scheduled 23:30 (ahead) revised to 09:00 (past) -> cut.
        expect(filterFutureFlights([mk({ FlightNo: '902', OTime: '23:30:00', RDate: TODAY, RTime: '09:00:00' })], now)).toEqual([])
    })

    it('an incomplete R pair falls back to the scheduled time', () => {
        // RDate without RTime is ignored — the 08:30 schedule is still past.
        expect(filterFutureFlights([mk({ RDate: TODAY })], now)).toEqual([])
    })

    it('applies to cancelled rows too — past cancellations are cut, future ones stay', () => {
        const kept = filterFutureFlights([
            mk({ FlightNo: '881', Memo: '取消' }),
            mk({ FlightNo: '882', OTime: '23:00:00', Memo: '取消' }),
        ], now)
        expect(kept.map(f => f.FlightNo)).toEqual(['882'])
    })

    it('a row with a missing or unparseable time abstains (kept)', () => {
        expect(filterFutureFlights([mk({ OTime: '' })], now)).toHaveLength(1)
        expect(filterFutureFlights([mk({ OTime: 'not-a-time' })], now)).toHaveLength(1)
    })

    it('is purely time-based — a stale row from another day is cut too', () => {
        expect(filterFutureFlights([mk({ ODate: YESTERDAY, OTime: '08:00:00' })], now)).toEqual([])
    })

    it('defaults `now` to the real clock (search path calls it without args)', () => {
        const farFuture = new Date(Date.now() + 365 * 86400 * 1000)
        const dateStr = new Date(farFuture.getTime() + 8 * 3600 * 1000).toISOString().slice(0, 10).replace(/-/g, '/')
        expect(filterFutureFlights([mk({ ODate: dateStr, OTime: '23:59:00' })])).toHaveLength(1)
    })
})

// ---------------------------------------------------------------------------
// Issue #189 — looser matching, codeshare numbers, and one store's answer.
// A local fixture: the shared `store` above is load-bearing for the exact
// result lists of the issue #130 tests.
// ---------------------------------------------------------------------------
describe('issue #189 — contains widening, codeshare numbers, searchFlights', () => {
    const wide = [
        { ACode: 'BR', FlightNo: '238', AState: 'A', ODate: TODAY, OTime: '08:00:00' },
        { ACode: 'BR', FlightNo: '231', AState: 'A', ODate: TODAY, OTime: '23:50:00' },
        { ACode: 'CI', FlightNo: '123', AState: 'D', ODate: TODAY, OTime: '23:55:00' },
        { ACode: 'JX', FlightNo: '523', AState: 'D', ODate: TODAY, OTime: '23:40:00' },
    ]
    const codes = (rows) => rows.map(f => `${f.ACode}${f.FlightNo}`)

    // The live `sharing` shape (PR #191's probe run, 2026-12-12): an array of
    // objects on the OPERATING carrier's row.
    const codeshareRow = {
        ACode: 'BR', FlightNo: '28', AState: 'D', ODate: TODAY, OTime: '23:30:00',
        sharing: [
            { ACode: 'TG', AName: '泰國航空', FlightNo: '6254', flightCode: 'TG6254', check: false },
            { ACode: 'AV', AName: '哥倫比亞', FlightNo: '4507', flightCode: 'AV4507', check: false },
        ],
    }

    describe('flightDigits', () => {
        it('takes the first digit run and strips leading zeros', () => {
            expect(flightDigits('178')).toBe('178')
            expect(flightDigits('035')).toBe('35')
            expect(flightDigits('TG6254')).toBe('6254')
            expect(flightDigits('TG')).toBe('')
            expect(flightDigits(null)).toBe('')
        })
    })

    describe('codeshareNumbers', () => {
        it('reads the live object shape from `flightCode`, falling back to ACode + FlightNo', () => {
            const designators = (flight) => codeshareNumbers(flight).map(n => n.designator)
            expect(designators(codeshareRow)).toEqual(['TG6254', 'AV4507'])
            expect(codeshareNumbers(codeshareRow).map(n => n.digits)).toEqual(['6254', '4507'])
            expect(designators({ sharing: [{ ACode: 'QF', FlightNo: '8729', check: false }] })).toEqual(['QF8729'])
            // Canonical form: case and inner whitespace do not matter.
            expect(designators({ sharing: [{ flightCode: 'kl 4990 ' }] })).toEqual(['KL4990'])
            // B7-style code: the digits come from FlightNo, never re-derived from B7178.
            expect(codeshareNumbers({ sharing: [{ ACode: 'B7', FlightNo: '178', flightCode: 'B7178' }] }))
                .toEqual([{ designator: 'B7178', digits: '178' }])
        })

        it('a missing or non-array field is simply "no codeshare"', () => {
            expect(codeshareNumbers({})).toEqual([])
            expect(codeshareNumbers({ sharing: null })).toEqual([])
            expect(codeshareNumbers({ sharing: 'TG6254' })).toEqual([])
            expect(codeshareNumbers(null)).toEqual([])
        })

        it('ignores entries that are not a well-formed flight designator — never guessed at', () => {
            const odd = {
                sharing: [
                    null,
                    'PG4911', // the string form is NOT the live shape — not guessed at
                    42,
                    { flightCode: 'not a flight' },
                    { ACode: 'TG', FlightNo: '12345', flightCode: 'TG12345' }, // 5 digits
                    { ACode: 'TG', FlightNo: '6254', flightCode: 'AV9999' }, // designator disagrees with FlightNo
                    { flightCode: 'TG' }, // no digits
                    { AName: '泰國航空' },
                ],
            }
            expect(codeshareNumbers(odd)).toEqual([])
        })
    })

    describe('matchFlights — contains widening is opt-in and ranked last', () => {
        it('default mode is still prefix-only', () => {
            expect(codes(matchFlights(wide, '23', TODAY))).toEqual(['BR231', 'BR238'])
            // "23" sits inside 123 / 523 — not a prefix, so not a hit.
            expect(codes(matchFlights(wide, '23', TODAY))).not.toContain('CI123')
        })

        it('contains mode appends the numbers that merely contain the query', () => {
            expect(codes(matchFlights(wide, '23', TODAY, true))).toEqual(['BR231', 'BR238', 'CI123', 'JX523'])
        })

        it('ranks exact above prefix above contains', () => {
            // 238 is exact, 23 is its prefix partner, 123 merely contains 38.
            const ranked = codes(matchFlights([...wide, { ACode: 'CI', FlightNo: '38', AState: 'A', ODate: TODAY, OTime: '23:00:00' }], '38', TODAY, true))
            expect(ranked).toEqual(['CI38', 'BR238'])
        })

        it('the other-day exclusion and the cancelled retention are unchanged', () => {
            const cancelledContains = { ACode: 'CI', FlightNo: '777', AState: 'A', ODate: TODAY, OTime: '23:00:00', Memo: '取消' }
            expect(codes(matchFlights([...wide, cancelledContains], '77', TODAY, true))).toEqual(['CI777'])
            const yesterday = { ACode: 'CI', FlightNo: '1234', AState: 'A', ODate: YESTERDAY, OTime: '23:00:00' }
            expect(codes(matchFlights([...wide, yesterday], '23', TODAY, true))).toEqual(['BR231', 'BR238', 'CI123', 'JX523'])
        })
    })

    describe('matchFlights — codeshare numbers', () => {
        it('a full codeshare number finds the operating flight (exact tier)', () => {
            expect(codes(matchFlights([codeshareRow], '6254', TODAY))).toEqual(['BR28'])
            expect(codes(matchFlights([codeshareRow], 'BR6254', TODAY))).toEqual(['BR28'])
        })

        it('a codeshare prefix works too; contains still needs the widening', () => {
            expect(codes(matchFlights([codeshareRow], '450', TODAY))).toEqual(['BR28'])
            expect(codes(matchFlights([codeshareRow], '507', TODAY))).toEqual([])
            expect(codes(matchFlights([codeshareRow], '507', TODAY, true))).toEqual(['BR28'])
        })

        it('a codeshare exact match ranks with own-number exact matches', () => {
            const own = { ACode: 'CI', FlightNo: '6254', AState: 'A', ODate: TODAY, OTime: '23:00:00' }
            const prefixPartner = { ACode: 'JX', FlightNo: '6254' + '0', AState: 'A', ODate: TODAY, OTime: '23:00:00' }
            // Both exact hits tie on tier and sort by airline code; the prefix hit trails.
            expect(codes(matchFlights([prefixPartner, own, codeshareRow], '6254', TODAY))).toEqual(['BR28', 'CI6254', 'JX62540'])
        })
    })

    describe('codeshareMatchLabel', () => {
        it('names the codeshare number when it, not the own number, explains the hit', () => {
            expect(codeshareMatchLabel(codeshareRow, '6254')).toBe('TG6254')
            expect(codeshareMatchLabel(codeshareRow, '4507')).toBe('AV4507')
            expect(codeshareMatchLabel(codeshareRow, 'BR-6254')).toBe('TG6254')
        })

        it('is null when the own number explains the hit, or nothing matches', () => {
            expect(codeshareMatchLabel(codeshareRow, '28')).toBeNull()
            expect(codeshareMatchLabel(codeshareRow, '2')).toBeNull() // "28" contains it
            expect(codeshareMatchLabel(codeshareRow, '999')).toBeNull()
            expect(codeshareMatchLabel({ ACode: 'BR', FlightNo: '28' }, '6254')).toBeNull()
        })

        it('follows the ranking (review F1): best-tier codeshare number, named only when it beats the own number', () => {
            // Repro 1 — admitted through a codeshare PREFIX; the contains-only
            // entry that happens to come first in the array must not be named.
            const repro1 = {
                ACode: 'BR', FlightNo: '99', sharing: [
                    { ACode: 'CI', FlightNo: '1234', flightCode: 'CI1234' },
                    { ACode: 'XX', FlightNo: '238', flightCode: 'XX238' },
                ],
            }
            expect(codeshareMatchLabel(repro1, '23')).toBe('XX238')
            expect(codeshareMatchLabel({ ...repro1, sharing: [...repro1.sharing].reverse() }, '23')).toBe('XX238')

            // Repro 2 — ranked first through a codeshare EXACT match while the
            // own number merely contains the query: that exact match is named.
            const repro2 = { ACode: 'CI', FlightNo: '1234', ODate: TODAY, sharing: [{ ACode: 'TG', FlightNo: '23', flightCode: 'TG23' }] }
            // …and it really is the exact tier that ranks the row (the own
            // number alone would only be a contains hit, i.e. no hit here).
            expect(codes(matchFlights([{ ACode: 'AA', FlightNo: '239', ODate: TODAY }, repro2], '23', TODAY))).toEqual(['CI1234', 'AA239'])
            expect(codeshareMatchLabel(repro2, '23')).toBe('TG23')

            // The own number explains the hit at the same tier: no note.
            expect(codeshareMatchLabel({ ACode: 'BR', FlightNo: '23', sharing: [{ ACode: 'XX', FlightNo: '23', flightCode: 'XX23' }] }, '23')).toBeNull()
            // The own number is the weaker match (prefix vs the codeshare's exact).
            expect(codeshareMatchLabel({ ACode: 'BR', FlightNo: '238', sharing: [{ ACode: 'XX', FlightNo: '23', flightCode: 'XX23' }] }, '23')).toBe('XX23')
            // The own number is the stronger match (prefix vs the codeshare's contains).
            expect(codeshareMatchLabel({ ACode: 'BR', FlightNo: '238', sharing: [{ ACode: 'XX', FlightNo: '123', flightCode: 'XX123' }] }, '23')).toBeNull()
        })
    })

    describe('searchFlights — one store, cutoff applied', () => {
        // Issue #160 cutoff: departures cut at 22:00, arrivals at 21:20.
        const now = new Date('2026-09-05T22:00:00+08:00')
        const today = (rows, query) => searchFlights(rows, query, TODAY, { now })
        const all23xFlown = wide.filter(f => f.FlightNo !== '231')

        it('a visible prefix hit keeps the day narrow: no contains rows, and nothing is "flown"', () => {
            const result = today(wide, '23')
            expect(codes(result.hits)).toEqual(['BR231'])
            expect(result.contains).toEqual([])
            // BR238 was cut too, but a direct match is on screen — the
            // "already went" explanation would only be noise.
            expect(result.flown).toEqual([])
        })

        it('with no prefix hit left: the contains rows are offered AND the cut rows are reported', () => {
            const result = today(all23xFlown, '23')
            expect(result.hits).toEqual([])
            expect(codes(result.contains)).toEqual(['CI123', 'JX523'])
            expect(codes(result.flown)).toEqual(['BR238'])
        })

        it('the contains rows obey the cutoff too', () => {
            const result = today([
                { ACode: 'BR', FlightNo: '238', AState: 'A', ODate: TODAY, OTime: '08:00:00' }, // direct, gone
                { ACode: 'CI', FlightNo: '123', AState: 'D', ODate: TODAY, OTime: '23:55:00' }, // contains, ahead
                { ACode: 'JX', FlightNo: '523', AState: 'A', ODate: TODAY, OTime: '10:00:00' }, // contains, gone
            ], '23')
            expect(codes(result.contains)).toEqual(['CI123'])
        })

        it('a flown exact match is reported, not silently "no match"', () => {
            const result = today(wide, '238')
            expect(result.hits).toEqual([])
            expect(result.contains).toEqual([])
            expect(codes(result.flown)).toEqual(['BR238'])
        })

        it('widens even when nothing numbered like the query existed at all', () => {
            // No 23x in this store at all — not even a flown one.
            const result = today(wide.filter(f => f.ACode !== 'BR'), '23')
            expect(codes(result.hits)).toEqual([])
            expect(codes(result.contains)).toEqual(['CI123', 'JX523'])
            expect(result.flown).toEqual([])
        })

        it('genuinely absent on this day: nothing hit, nothing flown', () => {
            expect(today(wide, '999')).toEqual({ hits: [], contains: [], flown: [] })
        })

        it('a single digit never widens (review F3): it gets the flown rows or nothing', () => {
            // No number in this store starts with 3, but all three contain one
            // (two of them still ahead).
            const three = today(all23xFlown, '3')
            expect(three.hits).toEqual([])
            expect(three.contains).toEqual([])
            // A prefix match that already went is still reported for a single
            // digit — that is the explanation the note needs.
            const two = today(all23xFlown, '2')
            expect(codes(two.flown)).toEqual(['BR238'])
            expect(two.contains).toEqual([])
            // Two digits widen as before.
            expect(codes(today(all23xFlown, '23').contains)).toEqual(['CI123', 'JX523'])
        })

        it('cutoff off (tomorrow): every direct match shows, nothing is "flown", contains rows still offered', () => {
            const tomorrow = wide.map(f => ({ ...f, ODate: '2026/09/06' }))
            const narrow = searchFlights(tomorrow, '23', '2026/09/06', { cutoff: false })
            expect(codes(narrow.hits)).toEqual(['BR231', 'BR238'])
            expect(narrow.contains).toEqual([])
            expect(narrow.flown).toEqual([])
            // No direct match on that day either -> the widened rows are waiting.
            const no23x = tomorrow.filter(f => f.ACode !== 'BR')
            expect(codes(searchFlights(no23x, '23', '2026/09/06', { cutoff: false }).contains)).toEqual(['CI123', 'JX523'])
        })

        it('a cancelled row past the cutoff is reported as flown too — the renderer picks the wording', () => {
            const cancelled = { ACode: 'BR', FlightNo: '881', AState: 'D', ODate: TODAY, OTime: '09:15:00', Memo: '取消' }
            expect(codes(today([cancelled], '881').flown)).toEqual(['BR881'])
        })

        it('is equivalent to the pre-#189 path whenever a prefix hit is visible', () => {
            for (const q of ['23', '231', '238', '123', '5', '2', '9']) {
                expect(today(wide, q).hits).toEqual(filterFutureFlights(matchFlights(wide, q, TODAY), now))
            }
        })
    })

    describe('pickSearchHits — one mode per query', () => {
        const now = new Date('2026-09-05T22:00:00+08:00')
        const today = rows => searchFlights(rows, '23', TODAY, { now })
        const r = (code, number) => ({ ACode: code, FlightNo: String(number), AState: 'A', ODate: TODAY, OTime: '23:00:00' })
        const empty = { hits: [], contains: [], flown: [] }

        it('stays narrow when ANY store still has a direct match — the other store\u2019s contains rows stay out', () => {
            const todaySearch = today([r('BR', 238)]) // 238 gone -> contains offered
            expect(codes(todaySearch.contains)).toEqual([])
            const withContains = today([...wide.filter(f => f.FlightNo !== '231'), r('CI', 123)])
            const tomorrowNarrow = { hits: [r('BR', 238)], contains: [r('CI', 123)], flown: [] }
            // tomorrowNarrow.has a direct match -> narrow everywhere
            expect(codes(pickSearchHits([withContains, tomorrowNarrow]))).toEqual(['BR238'])
        })

        it('widens every store only when none has a direct match left; today\u2019s block first', () => {
            const todayWide = searchFlights(wide.filter(f => f.FlightNo !== '231'), '23', TODAY, { now })
            const tomorrowWide = { hits: [], contains: [r('JX', 523)], flown: [] }
            expect(codes(pickSearchHits([todayWide, tomorrowWide]))).toEqual(['CI123', 'JX523', 'JX523'])
        })

        it('an unloaded store (empty result) never tips a query either way', () => {
            expect(codes(pickSearchHits([empty, { hits: [r('BR', 238)], contains: [], flown: [] }]))).toEqual(['BR238'])
            expect(codes(pickSearchHits([{ hits: [], contains: [r('CI', 123)], flown: [] }, empty]))).toEqual(['CI123'])
            expect(pickSearchHits([empty, empty])).toEqual([])
        })

        it('narrow mode is exactly the pre-#189 interleave: today\u2019s matches, then tomorrow\u2019s', () => {
            const todayNarrow = searchFlights(wide, '23', TODAY, { now }) // [BR231]
            const tomorrowNarrow = searchFlights(wide.map(f => ({ ...f, ODate: '2026/09/06' })), '23', '2026/09/06', { cutoff: false })
            expect(codes(pickSearchHits([todayNarrow, tomorrowNarrow]))).toEqual(['BR231', 'BR231', 'BR238'])
        })
    })
})

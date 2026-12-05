// Unit tests for the board sort helpers (issue #182): the effective-time
// helper behind the arrivals ATA column, the time/gate/flight comparator the
// sortable headers drive, and the Sort cookie codec. Pure module, no DOM —
// the cell/sort/header behaviour end to end lives in
// e2e/board-sort.spec.js.

import { describe, test, expect } from 'vitest'
import {
    DEFAULT_SORT,
    defaultSortState,
    effectiveTime,
    formatHHMM,
    timeKeyMs,
    compareByFlight,
    gateKey,
    compareByGate,
    sortBoardRows,
    nextSortState,
    parseSortCookie,
    serializeSortCookie,
} from '../utils/boardSort.js'

const TODAY = '2026/12/05'
const TOMORROW = '2026/12/06'

function row(ACode, FlightNo, extra = {}) {
    return { ACode, FlightNo, ODate: TODAY, OTime: '10:55:00', RDate: TODAY, RTime: '10:55:00', ...extra }
}

const names = (entries) => entries.map(e => `${e.tomorrow ? '+' : ''}${e.flight.ACode}${e.flight.FlightNo}`)

describe('effectiveTime — RDate/RTime win only when BOTH are non-empty after trim', () => {
    test('the owner\'s sample: OTime 10:55, RTime 10:24 → 10:24', () => {
        expect(effectiveTime(row('BR', '113', { RTime: '10:24:00' }))).toEqual({ revised: true, date: TODAY, time: '10:24:00' })
    })

    test('an empty RTime is not a value (?? alone would read it as one) → OTime', () => {
        expect(effectiveTime(row('BR', '1', { RTime: '' }))).toEqual({ revised: false, date: TODAY, time: '10:55:00' })
    })

    test('an empty RDate alone also disqualifies the pair → ODate/OTime', () => {
        expect(effectiveTime(row('BR', '1', { RDate: '', RTime: '10:24:00' }))).toEqual({ revised: false, date: TODAY, time: '10:55:00' })
    })

    test('whitespace-only fields are empty', () => {
        expect(effectiveTime(row('BR', '1', { RDate: ' ', RTime: '\t' })).revised).toBe(false)
    })

    test('missing fields (undefined / null) are empty, never a throw', () => {
        expect(effectiveTime({ ODate: TODAY, OTime: '10:55:00' })).toEqual({ revised: false, date: TODAY, time: '10:55:00' })
        expect(effectiveTime({ ODate: TODAY, OTime: '10:55:00', RDate: null, RTime: null }).revised).toBe(false)
        expect(effectiveTime(undefined)).toEqual({ revised: false, date: '', time: '' })
    })

    test('a revised DATE rolls over too (the delayed-past-midnight row)', () => {
        const { date, time } = effectiveTime(row('BR', '1', { RDate: TOMORROW, RTime: '00:20:00' }))
        expect(date).toBe(TOMORROW)
        expect(time).toBe('00:20:00')
    })
})

describe('formatHHMM — seconds dropped, unknown shapes surfaced verbatim', () => {
    test.each([
        ['23:38:47', '23:38'],
        ['10:24:00', '10:24'],
        ['10:24', '10:24'],
        ['9:05:00', '09:05'],
        ['', ''],
    ])('%s → %s', (input, expected) => {
        expect(formatHHMM(input)).toBe(expected)
    })

    test('a value that is not a clock time is shown as-is, not blanked', () => {
        expect(formatHHMM('TBA')).toBe('TBA')
    })
})

describe('timeKeyMs — date+time as UTC+8, NaN when unparseable', () => {
    test('a revised time keys on RDate/RTime, not on the schedule', () => {
        const revised = timeKeyMs(row('BR', '1', { RTime: '10:24:00' }))
        const scheduled = timeKeyMs(row('BR', '1', { RTime: '' }))
        expect(revised).toBe(Date.UTC(2026, 11, 5, 2, 24)) // 10:24 UTC+8
        expect(scheduled).toBe(Date.UTC(2026, 11, 5, 2, 55)) // 10:55 UTC+8
    })

    test('a today row delayed past midnight keys on tomorrow, where it will sit in the list', () => {
        expect(timeKeyMs(row('BR', '1', { RDate: TOMORROW, RTime: '00:20:00' }))).toBe(Date.UTC(2026, 11, 5, 16, 20))
    })

    test.each([
        ['both times empty', { RDate: '', RTime: '', OTime: '' }],
        ['a nonsense time', { RDate: '', RTime: '', OTime: 'banana' }],
        ['a nonsense date', { RDate: '', RTime: '', ODate: 'soon' }],
        ['an hour out of range', { RDate: '', RTime: '', ODate: TODAY, OTime: '25:00:00' }],
    ])('%s → NaN (sorted last, never dropped)', (_label, extra) => {
        expect(Number.isNaN(timeKeyMs(row('BR', '1', extra)))).toBe(true)
    })

    test('a single-digit hour is padded before Date() sees it — in step with formatHHMM, which shows 9:05 as 09:05 (#183 review F3)', () => {
        expect(timeKeyMs(row('BR', '1', { RTime: '9:05:00' }))).toBe(Date.UTC(2026, 11, 5, 1, 5)) // 09:05 UTC+8
        expect(timeKeyMs(row('BR', '1', { RTime: '9:05:00' }))).toBe(timeKeyMs(row('BR', '1', { RTime: '09:05:00' })))
        expect(timeKeyMs(row('BR', '1', { RTime: '0:05:00' }))).toBe(Date.UTC(2026, 11, 4, 16, 5)) // 00:05 UTC+8
        // Only the hour is padded: a single-digit minute is not a clock time formatHHMM would accept either.
        expect(Number.isNaN(timeKeyMs(row('BR', '1', { RTime: '9:5:00' })))).toBe(true)
    })
})

describe('compareByFlight — the ingest order (ACode, numeric FlightNo)', () => {
    test('airline code first, then numeric — not lexical — flight number', () => {
        const sorted = [row('JX', '456'), row('BR', '113'), row('BR', '100'), row('B7', '99'), row('BR', '1001')]
            .sort(compareByFlight)
            .map(f => `${f.ACode}${f.FlightNo}`)
        expect(sorted).toEqual(['B799', 'BR100', 'BR113', 'BR1001', 'JX456'])
    })

    test('a FlightNo without digits compares equal to everything (same as the ingest sort)', () => {
        expect(compareByFlight(row('BR', 'ABC'), row('BR', '100'))).toBe(0)
        expect(compareByFlight(row('BR', '100'), row('BR', 'ABC'))).toBe(0)
    })
})

describe('gateKey / compareByGate — letter → number → suffix; no gate = last', () => {
    test.each([
        ['C5', { letter: 'C', number: 5, suffix: '' }],
        ['D10', { letter: 'D', number: 10, suffix: '' }],
        ['B1R', { letter: 'B', number: 1, suffix: 'R' }],
    ])('%s parses', (gate, expected) => {
        expect(gateKey(row('BR', '1', { Gate: gate }))).toEqual(expected)
    })

    test('normalisation: case and surrounding whitespace are ignored', () => {
        expect(gateKey(row('BR', '1', { Gate: 'd2' }))).toEqual({ letter: 'D', number: 2, suffix: '' })
        expect(gateKey(row('BR', '1', { Gate: ' C5 ' }))).toEqual({ letter: 'C', number: 5, suffix: '' })
    })

    test.each([
        ['empty', ''],
        ['whitespace', '   '],
        ['the TBA placeholder', 'TBA'],
        ['tba in lower case', 'tba'],
        ['missing / null', undefined],
        ['unparseable — no number', 'C'],
        ['unparseable — number first', '5C'],
        ['unparseable — digits in the suffix', 'C5R2'],
    ])('%s → null (no gate; sorted last, never dropped)', (_label, gate) => {
        expect(gateKey(row('BR', '1', { Gate: gate }))).toBeNull()
    })

    test('letter first, then numeric (C9 < C10), then suffix (D5 < D5R < D6; B1 < B1R < B2)', () => {
        const sorted = ['D6', 'B2', 'D10', 'C10', 'B1', 'D5R', 'D2', 'D5', 'B1R', 'C9', 'A1']
            .map(Gate => row('BR', '1', { Gate }))
            .sort(compareByGate)
            .map(f => f.Gate)
        expect(sorted).toEqual(['A1', 'B1', 'B1R', 'B2', 'C9', 'C10', 'D2', 'D5', 'D5R', 'D6', 'D10'])
    })

    test('rows without a gate compare after every real gate, in both argument orders', () => {
        const real = row('BR', '1', { Gate: 'Z99' })
        for (const blank of ['', 'TBA', 'banana']) {
            const none = row('CI', '2', { Gate: blank })
            expect(compareByGate(none, real)).toBe(1)
            expect(compareByGate(real, none)).toBe(-1)
            expect(compareByGate(none, row('JX', '3', { Gate: '' }))).toBe(0)
        }
    })
})

describe('sortBoardRows — works on a copy, today\'s block then tomorrow\'s unless sorted by time', () => {
    const today = [
        row('BR', '100', { OTime: '09:00:00', RTime: '09:00:00' }),
        row('BR', '200', { OTime: '11:00:00', RTime: '11:00:00' }),
        row('CI', '300', { OTime: '10:00:00', RTime: '10:00:00' }),
    ]
    const tomorrow = [
        row('BR', '100', { ODate: TOMORROW, RDate: TOMORROW, OTime: '09:00:00', RTime: '09:00:00' }),
        row('JX', '400', { ODate: TOMORROW, RDate: TOMORROW, OTime: '10:30:00', RTime: '10:30:00' }),
    ]

    test('flight asc is the identity (byte-identical to the pre-#182 board)', () => {
        const result = sortBoardRows(today, tomorrow, { key: 'flight', dir: 'asc' })
        expect(names(result)).toEqual(['BR100', 'BR200', 'CI300', '+BR100', '+JX400'])
        expect(result.map(e => e.tomorrow)).toEqual([false, false, false, true, true])
    })

    test('never sorts in place — the inputs are untouched and the output is a new array', () => {
        const todayCopy = [...today]
        sortBoardRows(today, tomorrow, { key: 'time', dir: 'desc' })
        sortBoardRows(today, tomorrow, { key: 'flight', dir: 'desc' })
        expect(today).toEqual(todayCopy)
        expect(today.map(f => f.FlightNo)).toEqual(['100', '200', '300'])
        expect(sortBoardRows(today, tomorrow, DEFAULT_SORT)).not.toBe(today)
    })

    test('flight desc flips the order inside each block; today\'s block still comes first', () => {
        expect(names(sortBoardRows(today, tomorrow, { key: 'flight', dir: 'desc' })))
            .toEqual(['CI300', 'BR200', 'BR100', '+JX400', '+BR100'])
    })

    test('time asc merges both blocks into one list keyed on the full effective date+time', () => {
        // Dec 5 09:00, Dec 5 10:00, Dec 5 11:00, then Dec 6 09:00, Dec 6 10:30.
        expect(names(sortBoardRows(today, tomorrow, { key: 'time', dir: 'asc' })))
            .toEqual(['BR100', 'CI300', 'BR200', '+BR100', '+JX400'])
    })

    test('time desc is the exact reverse of time asc', () => {
        const asc = sortBoardRows(today, tomorrow, { key: 'time', dir: 'asc' })
        const desc = sortBoardRows(today, tomorrow, { key: 'time', dir: 'desc' })
        expect(names(desc)).toEqual([...names(asc)].reverse())
    })

    test('equal times: flight order, then original index — so they never jitter between renders', () => {
        const same = [
            row('CI', '300', { OTime: '10:00:00', RTime: '10:00:00' }),
            row('BR', '200', { OTime: '10:00:00', RTime: '10:00:00' }),
            row('BR', '100', { OTime: '10:00:00', RTime: '10:00:00' }),
            row('BR', '100', { OTime: '10:00:00', RTime: '10:00:00', Gate: 'C9' }), // same flight, same time: index decides
        ]
        const asc = sortBoardRows(same, [], { key: 'time', dir: 'asc' })
        // BR100 (index 2) precedes BR100 (index 3); the C9 copy is the later one.
        expect(asc.map(e => e.flight.Gate ?? '')).toEqual(['', 'C9', '', ''])
        expect(names(asc)).toEqual(['BR100', 'BR100', 'BR200', 'CI300'])
    })

    test('#183 review F4 — descending reverses the sort key ONLY; tiebreaks (flight order → index) stay A→Z in both directions', () => {
        const same = [
            row('CI', '300', { OTime: '10:00:00', RTime: '10:00:00' }),
            row('BR', '200', { OTime: '10:00:00', RTime: '10:00:00' }),
            row('BR', '100', { OTime: '10:00:00', RTime: '10:00:00' }),
            row('BR', '100', { OTime: '10:00:00', RTime: '10:00:00', Gate: 'C9' }), // same flight, same time: index decides
            row('JX', '500', { OTime: '12:00:00', RTime: '12:00:00' }), // the only other time — proves the key itself does reverse
        ]
        const tie = ['BR100', 'BR100', 'BR200', 'CI300'] // flight asc, then index, inside the 10:00 tie
        expect(names(sortBoardRows(same, [], { key: 'time', dir: 'asc' }))).toEqual([...tie, 'JX500'])
        // Key reversed (JX500 first); the 10:00 group still reads BR100, BR100, BR200, CI300 — not Z→A.
        expect(names(sortBoardRows(same, [], { key: 'time', dir: 'desc' }))).toEqual(['JX500', ...tie])
        expect(sortBoardRows(same, [], { key: 'time', dir: 'desc' }).map(e => e.flight.Gate ?? ''))
            .toEqual(['', '', 'C9', '', '']) // the two BR100s keep index order too

        // Same rule for flight desc: two rows with the same flight keep index order.
        const twins = [row('BR', '100', { Gate: 'C1' }), row('BR', '100', { Gate: 'C2' })]
        expect(sortBoardRows(twins, [], { key: 'flight', dir: 'desc' }).map(e => e.flight.Gate)).toEqual(['C1', 'C2'])
    })

    test('a today row delayed past midnight sits among the chipped tomorrow rows, unchipped', () => {
        const delayed = [row('BR', '100', { RDate: TOMORROW, RTime: '00:20:00' })]
        const early = [row('CI', '300', { ODate: TOMORROW, RDate: TOMORROW, OTime: '00:10:00', RTime: '00:10:00' })]
        const result = sortBoardRows(delayed, early, { key: 'time', dir: 'asc' })
        expect(names(result)).toEqual(['+CI300', 'BR100'])
    })

    test('unparseable times go last in BOTH directions and are never dropped', () => {
        const good = [row('BR', '1', { OTime: '23:00:00', RTime: '23:00:00' })]
        const bad = [row('CI', '2', { RDate: '', RTime: '', OTime: 'banana' }), row('JX', '3', { RDate: '', RTime: '', OTime: '' })]
        // The unparseable rows tie with each other → flight order, asc, in both directions.
        expect(names(sortBoardRows(good, bad, { key: 'time', dir: 'asc' }))).toEqual(['BR1', '+CI2', '+JX3'])
        expect(names(sortBoardRows(good, bad, { key: 'time', dir: 'desc' }))).toEqual(['BR1', '+CI2', '+JX3'])
    })

    test('an unknown key or direction is treated as the default rather than throwing', () => {
        expect(names(sortBoardRows(today, tomorrow, { key: 'city', dir: 'asc' }))).toEqual(names(sortBoardRows(today, tomorrow, DEFAULT_SORT)))
        expect(names(sortBoardRows(today, tomorrow, { key: 'time', dir: 'up' }))).toEqual(names(sortBoardRows(today, tomorrow, DEFAULT_SORT)))
        expect(names(sortBoardRows(today, tomorrow, undefined))).toEqual(names(sortBoardRows(today, tomorrow, DEFAULT_SORT)))
    })

    test('empty inputs → empty output', () => {
        expect(sortBoardRows([], [], { key: 'time', dir: 'asc' })).toEqual([])
    })
})

describe('sortBoardRows by gate — one flat list, letter → number → suffix, gateless last in both directions', () => {
    // Today (ingest order) and tomorrow rows deliberately interleave on the
    // gate key: the owner's reason for the key is that neighbouring gates sit
    // next to each other, and a today flight and a tomorrow flight at C5 are
    // at the same physical gate. The chip (entry.tomorrow) still follows the
    // operating date.
    const today = [
        row('BR', '100', { Gate: 'C10' }),
        row('BR', '200', { Gate: 'C9' }),
        row('CI', '100', { Gate: 'D2' }),
        row('CI', '200', { Gate: 'B1R' }),
        row('JX', '200', { Gate: '' }),
        row('JX', '300', { Gate: 'TBA' }),
    ]
    const tomorrow = [
        row('BR', '100', { ODate: TOMORROW, RDate: TOMORROW, Gate: 'C9R' }),
        row('JX', '100', { ODate: TOMORROW, RDate: TOMORROW, Gate: 'B1' }),
    ]
    const GATE_ASC = ['+JX100', 'CI200', 'BR200', '+BR100', 'BR100', 'CI100', 'JX200', 'JX300']
    const GATE_DESC = ['CI100', 'BR100', '+BR100', 'BR200', 'CI200', '+JX100', 'JX200', 'JX300']

    test('asc: B1 < B1R < C9 < C9R < C10 < D2, then the gateless rows; today and tomorrow merged', () => {
        const result = sortBoardRows(today, tomorrow, { key: 'gate', dir: 'asc' })
        expect(names(result)).toEqual(GATE_ASC)
        // Chips follow the operating date, not the position.
        expect(result.map(e => e.tomorrow)).toEqual([true, false, false, true, false, false, false, false])
    })

    test('desc: the gate key reversed, gateless rows STILL last and STILL in flight order', () => {
        expect(names(sortBoardRows(today, tomorrow, { key: 'gate', dir: 'desc' }))).toEqual(GATE_DESC)
    })

    test('ties on the same gate → flight order → original index, ascending in both directions', () => {
        const sameGate = [
            row('CI', '300', { Gate: 'C5' }),
            row('BR', '200', { Gate: 'C5' }),
            row('BR', '100', { Gate: 'C5' }),
            row('BR', '100', { Gate: 'C5', StopCode: '07' }), // same flight, same gate: index decides
            row('JX', '900', { Gate: 'A1' }), // a different gate, to prove the key reverses
        ]
        const tie = ['BR100', 'BR100', 'BR200', 'CI300']
        const asc = sortBoardRows(sameGate, [], { key: 'gate', dir: 'asc' })
        expect(names(asc)).toEqual(['JX900', ...tie]) // A1 before the C5 group
        expect(asc.slice(1, 3).map(e => e.flight.StopCode ?? '')).toEqual(['', '07'])
        expect(names(sortBoardRows(sameGate, [], { key: 'gate', dir: 'desc' }))).toEqual([...tie, 'JX900']) // C5 group first, still A→Z inside
    })

    test('gate sort never sorts in place', () => {
        const todayCopy = [...today]
        sortBoardRows(today, tomorrow, { key: 'gate', dir: 'desc' })
        expect(today).toEqual(todayCopy)
    })
})

describe('nextSortState — header click semantics', () => {
    test('already sorted by that key → flip the direction', () => {
        expect(nextSortState({ key: 'time', dir: 'asc' }, 'time', 'A')).toEqual({ key: 'time', dir: 'desc' })
        expect(nextSortState({ key: 'time', dir: 'desc' }, 'time', 'A')).toEqual({ key: 'time', dir: 'asc' })
        expect(nextSortState({ key: 'flight', dir: 'desc' }, 'flight', 'D')).toEqual({ key: 'flight', dir: 'asc' })
        expect(nextSortState({ key: 'gate', dir: 'asc' }, 'gate', 'D')).toEqual({ key: 'gate', dir: 'desc' })
    })

    test('another key → switch to it, ascending', () => {
        expect(nextSortState({ key: 'flight', dir: 'desc' }, 'time', 'A')).toEqual({ key: 'time', dir: 'asc' })
        expect(nextSortState({ key: 'time', dir: 'desc' }, 'flight', 'A')).toEqual({ key: 'flight', dir: 'asc' })
        expect(nextSortState({ key: 'time', dir: 'desc' }, 'gate', 'A')).toEqual({ key: 'gate', dir: 'asc' })
        expect(nextSortState({ key: 'flight', dir: 'desc' }, 'gate', 'D')).toEqual({ key: 'gate', dir: 'asc' })
        expect(nextSortState({ key: 'gate', dir: 'desc' }, 'time', 'A')).toEqual({ key: 'time', dir: 'asc' })
    })

    test('departures has no time column: a time click there changes nothing', () => {
        const current = { key: 'flight', dir: 'desc' }
        expect(nextSortState(current, 'time', 'D')).toBe(current)
    })

    test('the gate key is valid on both boards (owner addition 02:15Z)', () => {
        expect(nextSortState({ key: 'flight', dir: 'asc' }, 'gate', 'D')).toEqual({ key: 'gate', dir: 'asc' })
        expect(nextSortState({ key: 'flight', dir: 'asc' }, 'gate', 'A')).toEqual({ key: 'gate', dir: 'asc' })
    })

    test('an unknown key changes nothing', () => {
        const current = { key: 'flight', dir: 'asc' }
        expect(nextSortState(current, 'city', 'A')).toBe(current)
        expect(nextSortState(current, '', 'D')).toBe(current)
    })
})

describe('Sort cookie codec', () => {
    test('round-trips both modes, A first', () => {
        const state = { A: { key: 'time', dir: 'desc' }, D: { key: 'flight', dir: 'desc' } }
        expect(serializeSortCookie(state)).toBe('A=time-desc;D=flight-desc')
        expect(parseSortCookie('A=time-desc;D=flight-desc')).toEqual(state)
    })

    test('the gate key round-trips for both modes — the owner\'s example cookie', () => {
        expect(parseSortCookie('A=gate-asc;D=flight-asc')).toEqual({ A: { key: 'gate', dir: 'asc' }, D: { key: 'flight', dir: 'asc' } })
        expect(parseSortCookie('A=flight-desc;D=gate-desc')).toEqual({ A: { key: 'flight', dir: 'desc' }, D: { key: 'gate', dir: 'desc' } })
        expect(serializeSortCookie({ A: { key: 'gate', dir: 'desc' }, D: { key: 'gate', dir: 'asc' } })).toBe('A=gate-desc;D=gate-asc')
    })

    test('segments may come in any order', () => {
        expect(parseSortCookie('D=flight-desc;A=time-asc')).toEqual({ A: { key: 'time', dir: 'asc' }, D: { key: 'flight', dir: 'desc' } })
    })

    test('a missing mode falls back to that mode\'s default', () => {
        expect(parseSortCookie('A=time-desc')).toEqual({ A: { key: 'time', dir: 'desc' }, D: { ...DEFAULT_SORT } })
        expect(parseSortCookie('D=flight-desc')).toEqual({ A: { ...DEFAULT_SORT }, D: { key: 'flight', dir: 'desc' } })
    })

    test('unknown segments are ignored; a bad segment only resets ITS mode', () => {
        expect(parseSortCookie('A=time-desc;X=flight-asc;D=city-asc')).toEqual({ A: { key: 'time', dir: 'desc' }, D: { ...DEFAULT_SORT } })
        expect(parseSortCookie('A=time-sideways;D=flight-asc')).toEqual({ A: { ...DEFAULT_SORT }, D: { key: 'flight', dir: 'asc' } })
        expect(parseSortCookie('A=time-desc;D=time-asc')).toEqual({ A: { key: 'time', dir: 'desc' }, D: { ...DEFAULT_SORT } })
        // Only `time` is departures-forbidden; gate is not.
        expect(parseSortCookie('A=time-desc;D=gate-asc')).toEqual({ A: { key: 'time', dir: 'desc' }, D: { key: 'gate', dir: 'asc' } })
    })

    test.each([
        ['no cookie', undefined],
        ['null', null],
        ['empty', ''],
        ['garbage', 'garbage'],
        ['separators only', ';;;'],
        ['bare mode', 'A'],
        ['empty value', 'A='],
        ['value without direction', 'A=time'],
        ['percent-escape soup', 'A=%E0%A4%A;D='],
        ['non-string', 42],
    ])('%s → both defaults, never a throw', (_label, raw) => {
        expect(() => parseSortCookie(raw)).not.toThrow()
        expect(parseSortCookie(raw)).toEqual(defaultSortState())
    })

    test('the default state is fresh each time (callers can mutate their own copy)', () => {
        const a = defaultSortState()
        a.A.key = 'time'
        expect(defaultSortState().A.key).toBe('flight')
    })
})

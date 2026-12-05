// Unit tests for the board sort helpers (issue #182): the effective-time
// helper behind the arrivals ATA column, the time/flight comparator the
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
    ])('%s → NaN (sorted last, never dropped)', (_label, extra) => {
        expect(Number.isNaN(timeKeyMs(row('BR', '1', extra)))).toBe(true)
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

    test('a today row delayed past midnight sits among the chipped tomorrow rows, unchipped', () => {
        const delayed = [row('BR', '100', { RDate: TOMORROW, RTime: '00:20:00' })]
        const early = [row('CI', '300', { ODate: TOMORROW, RDate: TOMORROW, OTime: '00:10:00', RTime: '00:10:00' })]
        const result = sortBoardRows(delayed, early, { key: 'time', dir: 'asc' })
        expect(names(result)).toEqual(['+CI300', 'BR100'])
    })

    test('unparseable times go last in BOTH directions and are never dropped', () => {
        const good = [row('BR', '1', { OTime: '23:00:00', RTime: '23:00:00' })]
        const bad = [row('CI', '2', { RDate: '', RTime: '', OTime: 'banana' }), row('JX', '3', { RDate: '', RTime: '', OTime: '' })]
        expect(names(sortBoardRows(good, bad, { key: 'time', dir: 'asc' }))).toEqual(['BR1', '+CI2', '+JX3'])
        expect(names(sortBoardRows(good, bad, { key: 'time', dir: 'desc' }))).toEqual(['BR1', '+JX3', '+CI2'])
    })

    test('an unknown key or direction is treated as the default rather than throwing', () => {
        expect(names(sortBoardRows(today, tomorrow, { key: 'gate', dir: 'asc' }))).toEqual(names(sortBoardRows(today, tomorrow, DEFAULT_SORT)))
        expect(names(sortBoardRows(today, tomorrow, { key: 'time', dir: 'up' }))).toEqual(names(sortBoardRows(today, tomorrow, DEFAULT_SORT)))
        expect(names(sortBoardRows(today, tomorrow, undefined))).toEqual(names(sortBoardRows(today, tomorrow, DEFAULT_SORT)))
    })

    test('empty inputs → empty output', () => {
        expect(sortBoardRows([], [], { key: 'time', dir: 'asc' })).toEqual([])
    })
})

describe('nextSortState — header click semantics', () => {
    test('already sorted by that key → flip the direction', () => {
        expect(nextSortState({ key: 'time', dir: 'asc' }, 'time', 'A')).toEqual({ key: 'time', dir: 'desc' })
        expect(nextSortState({ key: 'time', dir: 'desc' }, 'time', 'A')).toEqual({ key: 'time', dir: 'asc' })
        expect(nextSortState({ key: 'flight', dir: 'desc' }, 'flight', 'D')).toEqual({ key: 'flight', dir: 'asc' })
    })

    test('another key → switch to it, ascending', () => {
        expect(nextSortState({ key: 'flight', dir: 'desc' }, 'time', 'A')).toEqual({ key: 'time', dir: 'asc' })
        expect(nextSortState({ key: 'time', dir: 'desc' }, 'flight', 'A')).toEqual({ key: 'flight', dir: 'asc' })
    })

    test('departures has no time column: a time click there changes nothing', () => {
        const current = { key: 'flight', dir: 'desc' }
        expect(nextSortState(current, 'time', 'D')).toBe(current)
    })

    test('an unknown key changes nothing', () => {
        const current = { key: 'flight', dir: 'asc' }
        expect(nextSortState(current, 'gate', 'A')).toBe(current)
    })
})

describe('Sort cookie codec', () => {
    test('round-trips both modes, A first', () => {
        const state = { A: { key: 'time', dir: 'desc' }, D: { key: 'flight', dir: 'desc' } }
        expect(serializeSortCookie(state)).toBe('A=time-desc;D=flight-desc')
        expect(parseSortCookie('A=time-desc;D=flight-desc')).toEqual(state)
    })

    test('segments may come in any order', () => {
        expect(parseSortCookie('D=flight-desc;A=time-asc')).toEqual({ A: { key: 'time', dir: 'asc' }, D: { key: 'flight', dir: 'desc' } })
    })

    test('a missing mode falls back to that mode\'s default', () => {
        expect(parseSortCookie('A=time-desc')).toEqual({ A: { key: 'time', dir: 'desc' }, D: { ...DEFAULT_SORT } })
        expect(parseSortCookie('D=flight-desc')).toEqual({ A: { ...DEFAULT_SORT }, D: { key: 'flight', dir: 'desc' } })
    })

    test('unknown segments are ignored; a bad segment only resets ITS mode', () => {
        expect(parseSortCookie('A=time-desc;X=flight-asc;D=gate-asc')).toEqual({ A: { key: 'time', dir: 'desc' }, D: { ...DEFAULT_SORT } })
        expect(parseSortCookie('A=time-sideways;D=flight-asc')).toEqual({ A: { ...DEFAULT_SORT }, D: { key: 'flight', dir: 'asc' } })
        expect(parseSortCookie('A=time-desc;D=time-asc')).toEqual({ A: { key: 'time', dir: 'desc' }, D: { ...DEFAULT_SORT } })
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

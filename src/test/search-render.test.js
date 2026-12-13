// @vitest-environment jsdom
//
// Issue #189 — the quick-dial search's RENDER path, driven through the real
// main.js in jsdom. The pure matching rules are unit-tested from
// src/utils/flightUtils.js (search.test.js); this file boots the app with the
// airport API stubbed and types into #search-input, so the parts that only
// exist in main.js are covered where they can actually run locally: where the
// "already arrived / departed" note lands, what leads the tables, the
// codeshare note on a row, the "no such number" copy, and how all of that
// interacts with the airline pin. (Playwright repeats the same scenarios in a
// real browser — e2e/flight-search-loose.spec.js — but only in CI.)

import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest'

// Frozen at 22:00 UTC+8: the issue #160 cutoff is 22:00 for departures and
// 21:20 for arrivals, and it is past 16:00, so opening the search also pulls
// tomorrow's store (issue #142).
const NOW = '2026-09-05T22:00:00+08:00'
const TODAY = '2026/09/05'
const TOMORROW = '2026/09/06'
const API = 'https://www.taoyuan-airport.com/api/api/flight/a_flight'

function row(over) {
    const flight = {
        ACode: 'BR', AName: '長榮航空', FlightNo: '100', AState: 'A',
        ODate: TODAY, OTime: '12:00:00', Gate: 'C1', StopCode: '01', BNO: 2,
        CityCode: 'NRT', CityEname: 'Tokyo', CityName: '東京', Memo: '',
        PlaneNo: 'B777-300ER', sharing: [],
        ...over,
    }
    return { ...flight, id: `${flight.ODate.replace(/\//g, '')}_${flight.AState}_${flight.ACode}${flight.FlightNo}` }
}

const FIXTURE = [
    // today — arrivals
    row({ FlightNo: '100', OTime: '23:30:00' }),                 // still ahead: keeps the board non-empty
    row({ FlightNo: '227', OTime: '09:00:00' }),                 // arrived
    row({ FlightNo: '238', OTime: '08:00:00' }),                 // both 23x arrivals already went
    row({ FlightNo: '231', OTime: '10:00:00' }),
    row({ FlightNo: '777', OTime: '09:30:00', Memo: '取消' }),    // cancelled, past the cutoff
    // today — departures
    row({ FlightNo: '190', AState: 'D', OTime: '07:00:00' }),    // departed
    row({
        FlightNo: '28', AState: 'D', OTime: '23:30:00',
        // The live `sharing` shape (PR #191's probe, 2026-12-12).
        sharing: [
            { ACode: 'TG', AName: '泰國航空', FlightNo: '6254', flightCode: 'TG6254', check: false },
            { ACode: 'AV', AName: '哥倫比亞', FlightNo: '4507', flightCode: 'AV4507', check: false },
        ],
    }),
    row({ ACode: 'CI', AName: '中華航空', FlightNo: '123', AState: 'D', OTime: '23:55:00' }),
    row({ ACode: 'JX', AName: '星宇航空', FlightNo: '523', AState: 'D', OTime: '23:40:00' }),
    row({ ACode: 'CI', AName: '中華航空', FlightNo: '119', AState: 'D', OTime: '23:50:00' }), // contains 19 / 11
    // another airline's number that already went (review F2)
    row({ ACode: 'CI', AName: '中華航空', FlightNo: '178', OTime: '08:30:00' }),
    // tomorrow
    row({ FlightNo: '227', ODate: TOMORROW, OTime: '09:30:00' }),
    row({ FlightNo: '190', AState: 'D', ODate: TOMORROW, OTime: '07:30:00' }),
]

describe('quick-dial search render path (issue #189)', () => {
    const fetchMock = vi.fn(async (url, init) => {
        const body = JSON.parse(init.body)
        const rows = FIXTURE.filter(f => f.ODate === body.ODate && f.AState === body.AState)
        return { ok: true, status: 200, json: async () => rows }
    })
    const results = () => document.getElementById('search-results')
    const note = () => results().querySelector('.search-note')?.textContent ?? null
    // The pin hint is a .search-empty too (issue #130); the no-match line is the one without the reveal button.
    const empty = () => [...results().querySelectorAll('.search-empty')].find(el => !el.querySelector('#search-show-all'))?.textContent ?? null
    const rowsText = () => [...results().querySelectorAll('table tbody tr')].map(tr => tr.textContent.replace(/\s+/g, ' ').trim())
    const type = query => {
        const input = document.getElementById('search-input')
        input.value = query
        input.dispatchEvent(new window.Event('input', { bubbles: true }))
    }

    beforeAll(async () => {
        vi.stubGlobal('fetch', fetchMock)
        Object.defineProperty(window.navigator, 'language', { value: 'en-US', configurable: true })
        vi.useFakeTimers({ now: new Date(NOW), toFake: ['Date'] })
        document.body.innerHTML = '<div id="app"></div>'
        await import('../../main.js')
        await vi.waitFor(() => expect(document.querySelector('#output table tbody tr')).not.toBeNull(), { timeout: 8000 })

        document.getElementById('search-toggle').click()
        // Today's departures store + tomorrow's two legs ride along with the
        // open (arrivals, today's departures, tomorrow A, tomorrow D).
        await vi.waitFor(() => expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(4), { timeout: 8000 })
        await new Promise(resolve => setTimeout(resolve, 100))
        expect(fetchMock.mock.calls.every(([url]) => url === API)).toBe(true)
    })

    afterAll(() => {
        vi.useRealTimers()
        vi.unstubAllGlobals()
    })

    it('an arrived number says so and lists tomorrow\u2019s flight directly', () => {
        type('227')
        expect(note()).toBe('Flights starting with 227 have already arrived today.')
        expect(empty()).toBeNull()
        expect(rowsText()).toHaveLength(1)
        expect(rowsText()[0]).toMatch(/^BR227Tomorrow/)
        // The note leads the results, not trails them.
        expect(results().firstElementChild.className).toBe('search-note')
        expect(document.getElementById('search-status').textContent).toBe('1 flight(s) found')
    })

    it('a departed number gets the departure wording', () => {
        type('190')
        expect(note()).toBe('Flights starting with 190 have already departed today.')
        expect(rowsText()).toHaveLength(1)
        expect(rowsText()[0]).toMatch(/^BR190Tomorrow/)
    })

    it('letters and separators do not matter: "br 190", "BR-190" and "190" are the same search', () => {
        for (const query of ['190', 'br 190', 'BR-190']) {
            type(query)
            expect(note(), query).toBe('Flights starting with 190 have already departed today.')
            expect(rowsText(), query).toHaveLength(1)
            expect(rowsText()[0], query).toMatch(/^BR190Tomorrow/)
        }
    })

    it('with no 23x left today, numbers CONTAINING 23 are listed under the note — which is not printed twice', () => {
        type('23')
        expect(note()).toBe('Flights starting with 23 have already arrived today.')
        expect(results().querySelectorAll('.search-note, .search-empty')).toHaveLength(1)
        expect(rowsText().map(text => text.slice(0, 6))).toEqual(['CI123 ', 'JX523 '])
    })

    it('one mode per query: a prefix hit in tomorrow’s store keeps today’s contains rows out', () => {
        // "19": today's BR190 departed and tomorrow's BR190 is a direct match,
        // so CI119 (which merely contains 19) stays out.
        type('19')
        expect(note()).toBe('Flights starting with 19 have already departed today.')
        expect(rowsText()).toHaveLength(1)
        expect(rowsText()[0]).toMatch(/^BR190Tomorrow/)
        expect(results().textContent).not.toContain('CI119')
    })

    it('with no direct match in either store, the contains rows come from both days', () => {
        type('11')
        expect(note()).toBeNull()
        expect(rowsText()).toHaveLength(1)
        expect(rowsText()[0]).toMatch(/^CI119 /)
    })

    it('a cancelled number past the cutoff is "cancelled", not "already arrived"', () => {
        type('777')
        expect(empty()).toBe('Flights starting with 777 are cancelled today.')
        expect(note()).toBeNull()
    })

    it('a number that did not operate today keeps the no-match copy plus the "try another form" nudge', () => {
        type('999')
        expect(empty()).toBe('No match today or tomorrow. Try another form, e.g. digits only.')
        expect(note()).toBeNull()
        expect(results().querySelectorAll('table')).toHaveLength(0)
    })

    it('a codeshare number finds the operating flight and the row says which number matched', () => {
        type('6254')
        expect(note()).toBeNull()
        expect(results().querySelector('.codeshare-note').textContent).toBe('Codeshare TG6254')
        expect(rowsText()[0].startsWith('BR28')).toBe(true)
        type('4507')
        expect(results().querySelector('.codeshare-note').textContent).toBe('Codeshare AV4507')
        type('507') // only inside AV4507 — needs the widening
        expect(results().querySelector('.codeshare-note').textContent).toBe('Codeshare AV4507')
    })

    it('no codeshare note when the row\u2019s own number is the hit', () => {
        type('28')
        expect(rowsText()[0].startsWith('BR28')).toBe(true)
        expect(results().querySelector('.codeshare-note')).toBeNull()
    })

    it('typing through a 0-match state never closes the bar (issue #166 rule untouched)', () => {
        type('22')
        expect(document.getElementById('search-bar').hidden).toBe(false)
        type('999')
        expect(document.getElementById('search-bar').hidden).toBe(false)
        expect(document.getElementById('search-input').value).toBe('999')
    })

    it('with an airline pin: the note stays, other airlines\u2019 hits become the pin hint, no table leaks', () => {
        document.querySelector('a[data-airline="BR"]').click()
        try {
            type('23')
            // BR's two 23x arrivals already went; CI123 / JX523 exist but are
            // another airline — the pin hint offers the reveal.
            expect(note()).toBe('Flights starting with 23 have already arrived today.')
            expect(document.getElementById('search-show-all')).not.toBeNull()
            expect(results().querySelectorAll('table')).toHaveLength(0)
            expect(empty()).toBeNull()

            // Lifting the pin shows the contains rows again.
            document.getElementById('search-show-all').click()
            expect(document.getElementById('search-show-all')).toBeNull()
            expect(rowsText().map(text => text.slice(0, 6))).toEqual(['CI123 ', 'JX523 '])
        } finally {
            document.querySelector('a[data-airline="BR"]')?.click()
        }
    })

    it('review F2 — under an airline pin, another airline’s number that already went still gets the note', () => {
        document.querySelector('a[data-airline="BR"]').click()
        try {
            type('178') // CI178 arrived this morning; BR has no 178 at all
            // Before: "No 178 today … Try another form" — for a flight that
            // plainly existed. The note is the empty state, and since no
            // airline has a 178 ahead there is no pin hint either.
            expect(empty()).toBe('Flights starting with 178 have already arrived today.')
            expect(note()).toBeNull()
            expect(document.getElementById('search-show-all')).toBeNull()
            expect(results().querySelectorAll('table')).toHaveLength(0)
        } finally {
            document.querySelector('a[data-airline="BR"]')?.click()
        }
        // Without the pin, the same data reads the same.
        type('178')
        expect(empty()).toBe('Flights starting with 178 have already arrived today.')
    })
})

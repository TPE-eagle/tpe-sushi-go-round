// @vitest-environment jsdom
//
// Issue #190 — returning to the tab refreshes IN PLACE (it used to be
// window.location.reload()). This suite boots the real main.js in jsdom with
// a scripted fetch and drives document.visibilitychange the way a tab switch
// does, asserting the contract fetchData({ background: true }) promises:
// no reload, the board never blanks, "updating" shows while the request is
// in flight, the swap is silent (no pop-up animation), a failure or the 15s
// abort keeps the board and labels its age, and the mode / open search
// survive. The end-to-end half (scroll offset, a real reload still starting
// on arrivals) lives in e2e/visibility-refresh.spec.js — jsdom does no layout.

import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest'

// Mid-morning UTC+8: before the 16:00 next-day gate and far from midnight,
// so only the legs under test are ever issued.
const BOOT_INSTANT = '2026-12-12T11:00:00+08:00'
const DEBOUNCE_MS = 1000
const UPDATING = '🔄 Updating...'
const UPDATED = '✓ Updated'
const UPDATED_DISMISS_MS = 3000
const FLIGHT_API = 'https://www.taoyuan-airport.com/api/api/flight/a_flight'

function todayUTC8(now) {
    return new Date(new Date(now).getTime() + 8 * 3600 * 1000).toISOString().slice(0, 10).replace(/-/g, '/')
}

function flight(ACode, FlightNo, extra = {}) {
    const date = todayUTC8(Date.now())
    return {
        id: `${date.replace(/\//g, '')}_A_${ACode}${FlightNo}`,
        BNO: 2,
        AState: 'A',
        ACode,
        AName: `${ACode} Air`,
        FlightNo,
        Gate: 'C1',
        ODate: date,
        OTime: '18:00:00',
        RDate: date,
        RTime: '18:00:00',
        CityCode: 'NRT',
        CityEname: 'Tokyo',
        CityName: '東京',
        Memo: '已到',
        PlaneNo: 'A321-200',
        StopCode: '03',
        flightCode: `${ACode}${FlightNo}`,
        sharing: [],
        check: false,
        ...extra,
    }
}

// Every request the app issues (main board fetch, pairing leg, lazy search
// store) is one call here; the test settles each by hand.
const calls = []
const fetchStub = vi.fn((url, init = {}) => {
    expect(url).toBe(FLIGHT_API)
    const body = JSON.parse(init.body)
    return new Promise((resolve, reject) => {
        const call = { body, settled: false }
        call.resolve = (rows) => {
            call.settled = true
            resolve({ ok: true, status: 200, json: async () => rows })
        }
        call.fail = () => {
            call.settled = true
            reject(new Error('flight API HTTP 500'))
        }
        // The 15s deadline is an AbortController: honour the signal like a
        // real fetch does, so the timeout path is the app's own code path.
        init.signal?.addEventListener('abort', () => call.fail())
        calls.push(call)
    })
})

const pending = () => calls.filter(call => !call.settled)

// Let the fetch promise chain (json() hop, .then/.catch) run to completion.
async function flush() {
    for (let i = 0; i < 12; i++) await Promise.resolve()
}

async function settleAll(rowsFor) {
    for (const call of pending()) call.resolve(rowsFor(call))
    await flush()
    expect(pending()).toHaveLength(0)
    // A forced / toggle paint replays the pop-up animation and its class
    // comes off on a 500ms timer: let that run so snapshots taken after a
    // settle only differ by real content.
    await vi.advanceTimersByTimeAsync(600)
}

function setVisibility(state) {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state })
}

// What a tab switch looks like to the page: a hidden event, then a visible
// one, then the debounce elapsing.
async function returnToTab() {
    setVisibility('hidden')
    document.dispatchEvent(new Event('visibilitychange'))
    setVisibility('visible')
    document.dispatchEvent(new Event('visibilitychange'))
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS)
}

const output = () => document.getElementById('output')
const boardTable = () => document.querySelector('#output table')
const swrStatus = () => document.getElementById('swr-status')
const statusText = () => (swrStatus().hidden ? null : swrStatus().innerText)
const searchResults = () => document.getElementById('search-results')

function typeQuery(query) {
    const input = document.getElementById('search-input')
    input.value = query
    input.dispatchEvent(new Event('input', { bubbles: true }))
}

describe('returning to the tab refreshes in place (issue #190)', () => {
    let reload

    beforeAll(async () => {
        // Date + timers: the debounce, the 8s stale auto-dismiss and the 15s
        // abort deadline are all advanced by hand; promises run for real.
        vi.useFakeTimers({ now: new Date(BOOT_INSTANT), toFake: ['Date', 'setTimeout', 'clearTimeout'] })
        vi.stubGlobal('fetch', fetchStub)
        document.body.innerHTML = '<div id="app"></div>'
        await import('../../main.js')

        // A reload is the one thing this issue removes, so make it observable:
        // jsdom's location.reload is non-configurable, but in this environment
        // window === globalThis and the global binding can be swapped.
        reload = vi.fn()
        const realLocation = window.location
        vi.stubGlobal('location', new Proxy(realLocation, {
            get(target, prop) {
                if (prop === 'reload') return reload
                const value = Reflect.get(target, prop)
                return typeof value === 'function' ? value.bind(target) : value
            },
        }))

        // Boot: a fresh open still starts on arrivals and loads over the network.
        expect(calls).toHaveLength(1)
        expect(calls[0].body.AState).toBe('A')
        expect(boardTable()).toBeNull()
        await settleAll(() => [flight('BR', '100', { Gate: 'C1' })])
        expect(boardTable().classList.contains('board-arrivals')).toBe(true)
        expect(output().textContent).toContain('BR100')
        // A cold load is not a return: no confirmation capsule, no event.
        expect(statusText()).toBeNull()
        expect(window.dataLayer).toBeUndefined()
    })

    afterAll(() => {
        vi.useRealTimers()
        vi.unstubAllGlobals()
    })

    it('refreshes in place: no reload, the board never blanks, "updating" shows, the swap is silent', async () => {
        const before = output().innerHTML
        const fetchesSoFar = fetchStub.mock.calls.length

        await returnToTab()
        expect(reload).not.toHaveBeenCalled()

        // One real POST for the mode still on screen — never a cache paint.
        expect(fetchStub.mock.calls.length).toBe(fetchesSoFar + 1)
        const [refresh] = pending()
        expect(refresh.body.AState).toBe('A')

        // In flight: the old board is exactly as it was (no loading state)
        // and the indicator says it is being replaced.
        expect(output().innerHTML).toBe(before)
        expect(output().querySelector('.blinking-text')).toBeNull()
        expect(statusText()).toBe(UPDATING)

        // Land: new data swapped in, indicator cleared, no pop-up replay
        // (the class would still be on the table — its removal is a 500ms
        // timer that has not run).
        refresh.resolve([flight('BR', '100', { Gate: 'C9' })])
        await flush()
        expect(reload).not.toHaveBeenCalled()
        expect(output().textContent).toContain('C9')
        expect(output().textContent).not.toContain('C1')
        expect(boardTable().classList.contains('table-pop-up')).toBe(false)

        // Owner request on PR #192 — the swap is confirmed on the same capsule
        // for 3 s, then it clears by itself.
        expect(statusText()).toBe(UPDATED)
        await vi.advanceTimersByTimeAsync(UPDATED_DISMISS_MS - 1)
        expect(statusText()).toBe(UPDATED)
        await vi.advanceTimersByTimeAsync(1)
        expect(statusText()).toBeNull()
    })

    it('ignores a hidden event, and collapses rapid returns into one request', async () => {
        const fetchesSoFar = fetchStub.mock.calls.length
        const before = output().innerHTML

        setVisibility('hidden')
        document.dispatchEvent(new Event('visibilitychange'))
        await vi.advanceTimersByTimeAsync(DEBOUNCE_MS * 2)
        expect(fetchStub.mock.calls.length).toBe(fetchesSoFar)

        // Back inside the debounce and gone again: nothing is on screen, so
        // the pending refresh is dropped rather than fired into a hidden page.
        setVisibility('visible')
        document.dispatchEvent(new Event('visibilitychange'))
        await vi.advanceTimersByTimeAsync(400)
        setVisibility('hidden')
        document.dispatchEvent(new Event('visibilitychange'))
        await vi.advanceTimersByTimeAsync(DEBOUNCE_MS * 2)
        expect(fetchStub.mock.calls.length).toBe(fetchesSoFar)
        setVisibility('visible')
        for (let i = 0; i < 3; i++) {
            document.dispatchEvent(new Event('visibilitychange'))
            await vi.advanceTimersByTimeAsync(300)
        }
        // 900ms after the first visible event: still inside the debounce
        // that the last one re-armed.
        expect(fetchStub.mock.calls.length).toBe(fetchesSoFar)
        await vi.advanceTimersByTimeAsync(DEBOUNCE_MS - 1)
        expect(fetchStub.mock.calls.length).toBe(fetchesSoFar + 1)

        // The board stood untouched throughout; settle the one request.
        expect(output().innerHTML).toBe(before)
        await settleAll(() => [flight('BR', '100', { Gate: 'C9' })])
        expect(statusText()).toBe(UPDATED)
        await vi.advanceTimersByTimeAsync(UPDATED_DISMISS_MS)
        expect(statusText()).toBeNull()
    })

    it('keeps the departures mode, the open search and its query — and is not a #166 "refresh"', async () => {
        // Switch to departures: main D fetch + the return-leg pairing fetch.
        document.getElementById('flight-mode-toggle').click()
        expect(pending().map(call => call.body.AState).sort()).toEqual(['A', 'D'])
        const departures = [flight('BR', '123', { AState: 'D', Gate: 'D1' }), flight('BR', '200', { AState: 'D', Gate: 'D2' })]
        const arrivals = [flight('CI', '123', { Gate: 'E1' })]
        await settleAll(call => (call.body.AState === 'D' ? departures : arrivals))
        expect(boardTable().classList.contains('board-departures')).toBe(true)

        // Open the quick-dial search and look a flight up.
        document.getElementById('search-toggle').click()
        typeQuery('123')
        expect(document.getElementById('search-bar').hidden).toBe(false)
        expect(searchResults().querySelectorAll('table')).toHaveLength(2)
        expect(searchResults().textContent).toContain('D1')

        // Leave and come back.
        await returnToTab()
        expect(pending().map(call => call.body.AState).sort()).toEqual(['A', 'D'])

        // In flight the results are still the ones the user was reading —
        // not the "loading departures" line a pull-to-refresh shows.
        expect(document.getElementById('search-bar').hidden).toBe(false)
        expect(document.getElementById('search-input').value).toBe('123')
        expect(searchResults().querySelectorAll('table')).toHaveLength(2)
        expect(statusText()).toBe(UPDATING)

        // Landed: same mode, same bar, same query, results re-rendered from
        // the new data.
        await settleAll(call => (call.body.AState === 'D'
            ? [flight('BR', '123', { AState: 'D', Gate: 'D9' }), flight('BR', '200', { AState: 'D', Gate: 'D2' })]
            : arrivals))
        expect(reload).not.toHaveBeenCalled()
        expect(boardTable().classList.contains('board-departures')).toBe(true)
        expect(document.getElementById('search-bar').hidden).toBe(false)
        expect(document.getElementById('search-input').value).toBe('123')
        expect(searchResults().querySelectorAll('table')).toHaveLength(2)
        expect(searchResults().textContent).toContain('D9')
        expect(searchResults().textContent).not.toContain('D1')
        // The confirmation shows under the open search too.
        expect(statusText()).toBe(UPDATED)

        // A query that matches nothing is NOT closed by the return: #166's
        // auto-close is armed by a reload-restore or a pull-to-refresh, and
        // this is neither.
        typeQuery('999')
        expect(searchResults().querySelector('.search-empty')).not.toBeNull()
        await returnToTab()
        await settleAll(call => (call.body.AState === 'D' ? departures : arrivals))
        expect(document.getElementById('search-bar').hidden).toBe(false)
        expect(document.getElementById('search-input').value).toBe('999')
        expect(searchResults().querySelector('.search-empty')).not.toBeNull()

        // Leave the suite in the plain state the next tests assume: search
        // closed, back on arrivals (one main fetch, no pairing leg).
        document.getElementById('search-toggle').click()
        expect(document.getElementById('search-bar').hidden).toBe(true)
        document.getElementById('flight-mode-toggle').click()
        await settleAll(() => [flight('BR', '100', { Gate: 'C9' })])
        expect(boardTable().classList.contains('board-arrivals')).toBe(true)
    })

    it('a failed refresh keeps the board and labels its age; the label auto-dismisses', async () => {
        const before = output().innerHTML
        // Five minutes pass while the user is away.
        vi.setSystemTime(new Date(Date.now() + 5 * 60 * 1000))

        await returnToTab()
        expect(statusText()).toBe(UPDATING)
        pending()[0].fail()
        await flush()

        expect(reload).not.toHaveBeenCalled()
        // Old data still up, no error panel, age on the capsule.
        expect(output().innerHTML).toBe(before)
        expect(output().querySelector('.empty-state')).toBeNull()
        expect(statusText()).toBe('Showing data from 5 min ago')

        // Issue #149 — the label explains the moment, it is not a permanent fixture.
        await vi.advanceTimersByTimeAsync(7999)
        expect(statusText()).toBe('Showing data from 5 min ago')
        await vi.advanceTimersByTimeAsync(1)
        expect(statusText()).toBeNull()
        expect(output().innerHTML).toBe(before)

        // Offline, the same failure also raises the offline banner (as a
        // failed revalidation does) and still clears nothing.
        Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => false })
        try {
            await returnToTab()
            pending()[0].fail()
            await flush()
            expect(output().innerHTML).toBe(before)
            expect(statusText()).toBe('Showing data from 5 min ago')
            expect(document.getElementById('offline-banner').hidden).toBe(false)
        } finally {
            delete navigator.onLine
        }
        // Back online the banner self-hides on the next successful cycle.
        await returnToTab()
        await settleAll(() => [flight('BR', '123', { AState: 'D', Gate: 'D9' })])
        expect(document.getElementById('offline-banner').hidden).toBe(true)
    })

    it('a request that hangs is abandoned at the 15s deadline; the board stays', async () => {
        const before = output().innerHTML
        // Seven more minutes pass.
        vi.setSystemTime(new Date(Date.now() + 7 * 60 * 1000))
        await returnToTab()
        expect(statusText()).toBe(UPDATING)

        await vi.advanceTimersByTimeAsync(14999)
        expect(pending()).toHaveLength(1)
        expect(statusText()).toBe(UPDATING)
        expect(output().innerHTML).toBe(before)

        await vi.advanceTimersByTimeAsync(1)
        await flush()
        expect(pending()).toHaveLength(0)
        expect(reload).not.toHaveBeenCalled()
        expect(output().innerHTML).toBe(before)
        expect(output().querySelector('.empty-state')).toBeNull()
        // The board on screen landed at +5 min; it is now +12.
        expect(statusText()).toBe('Showing data from 7 min ago')
        await vi.advanceTimersByTimeAsync(8000)
        expect(statusText()).toBeNull()
    })

    it('never consults the cache: a stale entry (31 min, or rolled over at midnight) changes nothing', async () => {
        // Opt the test host into the SWR cache and plant an entry under the
        // exact key the app builds for this board, 31 minutes old — past
        // SWR_MAX_AGE_MS, the state a non-forced load would blank the board
        // for (and what a key that rolled over at midnight looks like: absent).
        window.history.replaceState(null, '', '/?e2e-swr=1')
        const entries = {}
        vi.mocked(localStorage.getItem).mockImplementation(key => entries[key] ?? null)
        vi.mocked(localStorage.setItem).mockImplementation((key, value) => { entries[key] = value })

        const lastMain = calls[calls.length - 1]
        const cacheKey = `flight_data_${JSON.stringify(lastMain.body)}`
        entries[cacheKey] = JSON.stringify({
            data: [flight('CI', '999', { AState: 'D', Gate: 'Z9' })],
            timestamp: Date.now() - 31 * 60 * 1000,
        })

        try {
            const readsBefore = vi.mocked(localStorage.getItem).mock.calls.length
            const fetchesSoFar = fetchStub.mock.calls.length
            const before = output().innerHTML

            await returnToTab()
            expect(fetchStub.mock.calls.length).toBe(fetchesSoFar + 1)
            // The cache was never even read, let alone painted.
            const readsAfter = vi.mocked(localStorage.getItem).mock.calls.slice(readsBefore)
            expect(readsAfter.filter(([key]) => String(key).startsWith('flight_data_'))).toHaveLength(0)
            expect(output().innerHTML).toBe(before)
            expect(output().textContent).not.toContain('Z9')
            expect(statusText()).toBe(UPDATING)

            // Same again with NO entry at all (the midnight case).
            delete entries[cacheKey]
            await settleAll(() => [flight('BR', '100', { Gate: 'C9' })])
            expect(statusText()).toBe(UPDATED)
            await vi.advanceTimersByTimeAsync(UPDATED_DISMISS_MS)
            expect(statusText()).toBeNull()
            const beforeSecond = output().innerHTML
            await returnToTab()
            expect(fetchStub.mock.calls.length).toBe(fetchesSoFar + 2)
            expect(output().innerHTML).toBe(beforeSecond)
            expect(output().querySelector('.blinking-text')).toBeNull()
            await settleAll(() => [flight('BR', '100', { Gate: 'C9' })])
            expect(statusText()).toBe(UPDATED)
            await vi.advanceTimersByTimeAsync(UPDATED_DISMISS_MS)
            expect(statusText()).toBeNull()

            // The cache-first paint path is not a return: the online event
            // repaints from the entry the return just wrote and revalidates —
            // no confirmation capsule when that lands.
            window.dispatchEvent(new Event('online'))
            expect(statusText()).toBe(UPDATING)
            await settleAll(() => [flight('BR', '100', { Gate: 'C9' })])
            expect(statusText()).toBeNull()
        } finally {
            window.history.replaceState(null, '', '/')
        }
    })

    it('reports one board_refreshed event per finished return — ok and stale — and none for a cancelled debounce', async () => {
        const events = () => (window.dataLayer ?? []).filter(entry => entry?.event === 'board_refreshed')
        const seenSoFar = events().length
        const fetchesSoFar = fetchStub.mock.calls.length

        // Away for 5 s; back; the request lands 300 ms past the debounce.
        setVisibility('hidden')
        document.dispatchEvent(new Event('visibilitychange'))
        await vi.advanceTimersByTimeAsync(5000)
        setVisibility('visible')
        document.dispatchEvent(new Event('visibilitychange'))
        await vi.advanceTimersByTimeAsync(DEBOUNCE_MS + 300)
        pending()[0].resolve([flight('BR', '100', { Gate: 'C9' })])
        await flush()
        expect(events().slice(seenSoFar)).toEqual([{
            event: 'board_refreshed',
            refresh_trigger: 'tab_return',
            refresh_result: 'ok',
            elapsed_ms: DEBOUNCE_MS + 300,
            hidden_ms: 5000,
        }])

        // A failure that keeps the old board is `stale` — reported once too.
        const seenAfterOk = events().length
        await returnToTab()
        pending()[0].fail()
        await flush()
        expect(events().slice(seenAfterOk)).toEqual([{
            event: 'board_refreshed',
            refresh_trigger: 'tab_return',
            refresh_result: 'stale',
            elapsed_ms: DEBOUNCE_MS,
            hidden_ms: 0,
        }])

        // A hidden event inside the debounce cancels the refresh: no
        // request, no event.
        const seenAfterStale = events().length
        setVisibility('visible')
        document.dispatchEvent(new Event('visibilitychange'))
        await vi.advanceTimersByTimeAsync(400)
        setVisibility('hidden')
        document.dispatchEvent(new Event('visibilitychange'))
        await vi.advanceTimersByTimeAsync(DEBOUNCE_MS * 2)
        expect(fetchStub.mock.calls.length).toBe(fetchesSoFar + 2)
        expect(events()).toHaveLength(seenAfterStale)

        // Not a return, not an event: a plain fetchData() never reports.
        window.dispatchEvent(new Event('online'))
        await settleAll(() => [flight('BR', '100', { Gate: 'C9' })])
        expect(events()).toHaveLength(seenAfterStale)
        expect(statusText()).toBeNull()
    })
})

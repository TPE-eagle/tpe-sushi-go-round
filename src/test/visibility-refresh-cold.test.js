// @vitest-environment jsdom
//
// Issue #190 (owner request on PR #192) — two corners of the board_refreshed
// event that visibility-refresh.test.js cannot reach once its board is up:
// a return refresh that fails with NO board to keep reports `error` (there
// the board is always on screen, so its failures are `stale`), and a tab that
// never fired a hidden event (opened in the background) measures hidden_ms
// from navigation start. Same harness: the real main.js, fake Date +
// setTimeout, a scripted fetch.

import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest'

const BOOT_INSTANT = '2026-12-12T11:00:00+08:00'
const DEBOUNCE_MS = 1000
const FLIGHT_API = 'https://www.taoyuan-airport.com/api/api/flight/a_flight'

describe('board_refreshed: the cold board and the never-hidden tab (issue #190 follow-up)', () => {
    beforeAll(async () => {
        vi.useFakeTimers({ now: new Date(BOOT_INSTANT), toFake: ['Date', 'setTimeout', 'clearTimeout'] })
        vi.stubGlobal('fetch', vi.fn((url) => {
            expect(url).toBe(FLIGHT_API)
            return Promise.reject(new Error('flight API HTTP 500'))
        }))
        // The page started 20 s before the boot instant.
        vi.spyOn(performance, 'timeOrigin', 'get').mockReturnValue(new Date(BOOT_INSTANT).getTime() - 20000)
        document.body.innerHTML = '<div id="app"></div>'
        await import('../../main.js')
    })

    afterAll(() => {
        vi.useRealTimers()
        vi.unstubAllGlobals()
    })

    it('a return refresh that fails with nothing on screen reports `error`; hidden_ms counts from navigation start', async () => {
        // Cold load failed: the error panel is up, no board — and no event.
        for (let i = 0; i < 12; i++) await Promise.resolve()
        expect(document.querySelector('#output .empty-state')).not.toBeNull()
        expect(window.dataLayer).toBeUndefined()

        // This page's first visibility event is `visible`: no hidden before it.
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' })
        document.dispatchEvent(new Event('visibilitychange'))
        await vi.advanceTimersByTimeAsync(DEBOUNCE_MS)
        for (let i = 0; i < 12; i++) await Promise.resolve()

        expect(document.querySelector('#output .empty-state')).not.toBeNull()
        expect(window.dataLayer).toEqual([{
            event: 'board_refreshed',
            refresh_trigger: 'tab_return',
            refresh_result: 'error',
            elapsed_ms: DEBOUNCE_MS,
            hidden_ms: 20000,
        }])
    })
})

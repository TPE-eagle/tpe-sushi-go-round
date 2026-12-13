// @vitest-environment jsdom
//
// Issue #193 — a tab left open picks up a new deploy when the user returns
// to it. Issue #190 replaced the return-to-tab reload with an in-place
// refresh, which also stopped a long-lived tab from ever getting the new
// build. This suite boots the real main.js in jsdom with a scripted fetch and
// a fake navigator.serviceWorker that follows workbox's real lifecycle
// (update() → updatefound → installing → installed, i.e. `waiting` →
// postMessage({ type: 'SKIP_WAITING' }) → activated) and drives
// document.visibilitychange like a tab switch. It asserts the decision table:
// a newer worker ready inside the return window reloads once before any
// refresh; nothing else ever reloads; the loop guard; and the #190 refresh
// is untouched whenever there is nothing to reload onto. The real navigation
// half lives in e2e/app-update.spec.js.

import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest'

// Mid-morning UTC+8: before the 16:00 next-day gate and far from midnight,
// so only the main board leg is ever issued.
const BOOT_INSTANT = '2026-12-12T11:00:00+08:00'
const DEBOUNCE_MS = 1000
const CHECK_TIMEOUT_MS = 3000
const ACTIVATE_TIMEOUT_MS = 1500
const RELOAD_GUARD_MS = 30 * 1000
const RELOAD_SESSION_KEY = 'tpe_app_reload'
const UPDATING = '🔄 Updating...'
const FLIGHT_API = 'https://www.taoyuan-airport.com/api/api/flight/a_flight'

function todayUTC8(now) {
    return new Date(new Date(now).getTime() + 8 * 3600 * 1000).toISOString().slice(0, 10).replace(/-/g, '/')
}

function flight(gate) {
    const date = todayUTC8(Date.now())
    return {
        id: `${date.replace(/\//g, '')}_A_BR100`,
        BNO: 2,
        AState: 'A',
        ACode: 'BR',
        AName: 'EVA Air',
        FlightNo: '100',
        Gate: gate,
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
        flightCode: 'BR100',
        sharing: [],
        check: false,
    }
}

// Every request the app issues is one call here; the test settles each by hand.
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
        init.signal?.addEventListener('abort', () => call.fail())
        calls.push(call)
    })
})

const pending = () => calls.filter(call => !call.settled)

// Let the promise chains (getRegistration, json() hop, .then/.catch) run to
// completion.
async function flush() {
    for (let i = 0; i < 12; i++) await Promise.resolve()
}

// A fake service worker world that follows the real lifecycle ordering:
// `registration.waiting` is set before the worker's statechange to
// `installed` fires, `registration.active` before `activating`/`activated`.
class FakeWorker {
    constructor(state) {
        this.state = state
        this.listeners = new Map()
        this.messages = []
    }
    addEventListener(type, fn) {
        if (!this.listeners.has(type)) this.listeners.set(type, [])
        this.listeners.get(type).push(fn)
    }
    set(state) {
        this.state = state
        for (const fn of this.listeners.get('statechange') ?? []) fn({ target: this })
    }
    postMessage(message) {
        this.messages.push(message)
    }
}

class FakeRegistration {
    constructor({ active = null, waiting = null, installing = null } = {}) {
        this.active = active
        this.waiting = waiting
        this.installing = installing
        this.found = []
        // When true, update() finds a new sw.js: the install starts (and
        // updatefound reaches the page) BEFORE the promise settles, as in a
        // browser. The test then finishes the install when it chooses.
        this.installOnUpdate = false
        this.update = vi.fn(() => {
            if (this.installOnUpdate) this.startInstall()
            return Promise.resolve(this)
        })
    }
    addEventListener(type, fn) {
        if (type === 'updatefound') this.found.push(fn)
    }
    // What the browser does when update() finds a new sw.js: a worker starts
    // installing and every page holding the registration hears updatefound.
    startInstall() {
        this.installing = new FakeWorker('installing')
        for (const fn of this.found) fn({ target: this })
        return this.installing
    }
    // Install finished (the precache is downloaded): with an active worker in
    // place the newcomer parks as `waiting`.
    finishInstall() {
        const worker = this.installing
        this.waiting = worker
        this.installing = null
        worker.set('installed')
        return worker
    }
    // skipWaiting(): the waiting worker becomes active and the registration
    // reports it before the state events reach the page.
    activate() {
        const worker = this.waiting
        this.active = worker
        this.waiting = null
        worker.set('activating')
        worker.set('activated')
        return worker
    }
}

const oldWorker = new FakeWorker('activated')
const registration = new FakeRegistration({ active: oldWorker })
const container = {
    controller: oldWorker,
    getRegistration: vi.fn(async () => registration),
}

// Make the reload observable. jsdom's location.reload cannot be wrapped: a
// Location's members are unforgeable own properties, so a Proxy over the real
// object throws on a `get` that answers "reload" with something else — and
// the real one throws "Not implemented". So the global is swapped for a plain
// object whose accessors read through to the real location.
function stubLocationReload(reload) {
    const real = window.location
    const stub = {}
    for (const key of ['href', 'protocol', 'host', 'hostname', 'port', 'pathname', 'search', 'hash', 'origin']) {
        Object.defineProperty(stub, key, { enumerable: true, get: () => real[key] })
    }
    Object.defineProperty(stub, 'reload', { enumerable: true, value: reload })
    Object.defineProperty(stub, 'assign', { enumerable: true, value: vi.fn() })
    Object.defineProperty(stub, 'replace', { enumerable: true, value: vi.fn() })
    Object.defineProperty(stub, 'toString', { value: () => real.href })
    vi.stubGlobal('location', stub)
}

function setVisibility(state) {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state })
}

// What a tab switch looks like to the page, through the end of the debounce
// and the update check's own promise hops.
async function returnToTab() {
    setVisibility('hidden')
    document.dispatchEvent(new Event('visibilitychange'))
    setVisibility('visible')
    document.dispatchEvent(new Event('visibilitychange'))
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS)
    await flush()
}

const output = () => document.getElementById('output')
const boardTable = () => document.querySelector('#output table')
const statusText = () => {
    const el = document.getElementById('swr-status')
    return el.hidden ? null : el.innerText
}
const appUpdatedEvents = () => (window.dataLayer ?? []).filter(entry => entry?.event === 'app_updated')
const reloadStamp = () => Number(sessionStorage.getItem(RELOAD_SESSION_KEY))
const stamped = () => sessionStorage.getItem(RELOAD_SESSION_KEY) !== null

describe('a new deploy on tab return (issue #193)', () => {
    let reload

    beforeAll(async () => {
        vi.useFakeTimers({ now: new Date(BOOT_INSTANT), toFake: ['Date', 'setTimeout', 'clearTimeout'] })
        vi.stubGlobal('fetch', fetchStub)
        // jsdom has no service worker API at all; this is what a controlled
        // page sees. Installed before main.js wires its listeners.
        Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: container })
        document.body.innerHTML = '<div id="app"></div>'
        await import('../../main.js')

        reload = vi.fn()
        stubLocationReload(reload)

        // Boot: a fresh open still loads over the network and starts on arrivals.
        expect(calls).toHaveLength(1)
        expect(calls[0].body.AState).toBe('A')
        calls[0].resolve([flight('C1')])
        await flush()
        expect(boardTable()).not.toBeNull()
        expect(output().textContent).toContain('C1')
    })

    beforeEach(async () => {
        // Land any request a previous test left open and let the pop-up
        // animation class come off, so snapshots only differ by content.
        for (const call of pending()) call.resolve([flight('C1')])
        await flush()
        await vi.advanceTimersByTimeAsync(600)
        // Back to "one active worker, which controls this page, nothing new".
        registration.active = oldWorker
        registration.waiting = null
        registration.installing = null
        registration.update.mockReset()
        registration.installOnUpdate = false
        registration.update.mockImplementation(() => {
            if (registration.installOnUpdate) registration.startInstall()
            return Promise.resolve(registration)
        })
        container.controller = oldWorker
        container.getRegistration.mockReset()
        container.getRegistration.mockImplementation(async () => registration)
        sessionStorage.clear()
        delete window.dataLayer
        reload.mockClear()
    })

    afterAll(() => {
        vi.useRealTimers()
        vi.unstubAllGlobals()
    })

    it('no new deploy: one bounded check, then exactly the #190 refresh — no reload', async () => {
        const fetchesBefore = fetchStub.mock.calls.length

        await returnToTab()
        expect(reload).not.toHaveBeenCalled()
        // The check ran and found nothing; the refresh is under way behind
        // the "updating" capsule, over the old board.
        expect(registration.update).toHaveBeenCalledTimes(1)
        expect(fetchStub.mock.calls.length).toBe(fetchesBefore + 1)
        expect(statusText()).toBe(UPDATING)

        pending()[0].resolve([flight('C9')])
        await flush()
        await vi.advanceTimersByTimeAsync(600)
        expect(reload).not.toHaveBeenCalled()
        expect(output().textContent).toContain('C9')
        expect(appUpdatedEvents()).toHaveLength(0)
        expect(stamped()).toBe(false)
    })

    it('a worker found inside the window: SKIP_WAITING, then one reload before any refresh — app_updated and the stamp', async () => {
        const fetchesBefore = fetchStub.mock.calls.length

        registration.installOnUpdate = true
        await returnToTab()
        expect(registration.update).toHaveBeenCalledTimes(1)

        // Install under way (the whole precache is downloading): still
        // nothing on screen changes and no request goes out — the reload, if
        // it comes, is what loads the new build.
        expect(registration.installing.state).toBe('installing')
        expect(fetchStub.mock.calls.length).toBe(fetchesBefore)

        registration.finishInstall()
        await flush()
        // Parked as waiting → the page asks it to skip waiting, and holds the
        // reload until it is actually active (a reload now would be served by
        // the previous worker's precache).
        expect(registration.waiting.messages).toEqual([{ type: 'SKIP_WAITING' }])
        expect(reload).not.toHaveBeenCalled()
        expect(fetchStub.mock.calls.length).toBe(fetchesBefore)

        registration.activate()
        await flush()
        expect(reload).toHaveBeenCalledTimes(1)
        expect(fetchStub.mock.calls.length).toBe(fetchesBefore)
        expect(appUpdatedEvents()).toEqual([{ event: 'app_updated', refresh_trigger: 'tab_return' }])
        expect(reloadStamp()).toBe(Date.now())
        // Not a finished refresh: no board_refreshed alongside it.
        expect((window.dataLayer ?? []).filter(entry => entry?.event === 'board_refreshed')).toHaveLength(0)
    })

    it('already waiting before the check (the browser checked while the tab was hidden): no update() call, straight to SKIP_WAITING and reload', async () => {
        const parked = new FakeWorker('installed')
        registration.waiting = parked
        const fetchesBefore = fetchStub.mock.calls.length

        await returnToTab()
        expect(registration.update).not.toHaveBeenCalled()
        expect(parked.messages).toEqual([{ type: 'SKIP_WAITING' }])
        registration.activate()
        await flush()
        expect(reload).toHaveBeenCalledTimes(1)
        expect(fetchStub.mock.calls.length).toBe(fetchesBefore)
    })

    it('already active but not yet this page\'s controller (another tab asked): reload directly, no SKIP_WAITING', async () => {
        const newer = new FakeWorker('activated')
        registration.active = newer

        await returnToTab()
        expect(registration.update).not.toHaveBeenCalled()
        expect(newer.messages).toHaveLength(0)
        expect(reload).toHaveBeenCalledTimes(1)
        expect(pending()).toHaveLength(0)
    })

    it('an install that finishes after the deadline: the refresh runs in place, nothing reloads under the reader; the next return reloads', async () => {
        const fetchesBefore = fetchStub.mock.calls.length

        registration.installOnUpdate = true
        await returnToTab()
        expect(registration.installing.state).toBe('installing')
        // Past the deadline with the precache still downloading.
        await vi.advanceTimersByTimeAsync(CHECK_TIMEOUT_MS)
        expect(fetchStub.mock.calls.length).toBe(fetchesBefore + 1)
        expect(statusText()).toBe(UPDATING)

        // The worker lands while the user is reading: remembered by the
        // registration, not acted on.
        registration.finishInstall()
        await flush()
        expect(registration.waiting.messages).toHaveLength(0)
        pending()[0].resolve([flight('C9')])
        await flush()
        await vi.advanceTimersByTimeAsync(600)
        expect(reload).not.toHaveBeenCalled()
        expect(output().textContent).toContain('C9')
        expect(appUpdatedEvents()).toHaveLength(0)

        // Next return: found parked, activated, one reload — and no second
        // update() round trip for a worker that is already there.
        await returnToTab()
        // (the one call is the first return's check)
        expect(registration.update).toHaveBeenCalledTimes(1)
        expect(registration.waiting.messages).toEqual([{ type: 'SKIP_WAITING' }])
        registration.activate()
        await flush()
        expect(reload).toHaveBeenCalledTimes(1)
        expect(fetchStub.mock.calls.length).toBe(fetchesBefore + 1)
    })

    it('a worker already installing when the check starts (another tab\'s find) is watched and reloads inside the window', async () => {
        // updatefound for this install fired before this page's check, so
        // only the worker's own statechange can report it.
        registration.installing = new FakeWorker('installing')
        const fetchesBefore = fetchStub.mock.calls.length

        await returnToTab()
        expect(registration.update).toHaveBeenCalledTimes(1)
        registration.finishInstall()
        await flush()
        expect(registration.waiting.messages).toEqual([{ type: 'SKIP_WAITING' }])
        registration.activate()
        await flush()
        expect(reload).toHaveBeenCalledTimes(1)
        expect(fetchStub.mock.calls.length).toBe(fetchesBefore)
    })

    it('loop guard: within the guard window the reload is skipped and the refresh runs; past it the same worker reloads', async () => {
        sessionStorage.setItem(RELOAD_SESSION_KEY, String(Date.now() - 10_000))
        registration.active = new FakeWorker('activated')
        const fetchesBefore = fetchStub.mock.calls.length

        await returnToTab()
        expect(reload).not.toHaveBeenCalled()
        expect(appUpdatedEvents()).toHaveLength(0)
        // Exactly the #190 refresh instead, over the old board.
        expect(fetchStub.mock.calls.length).toBe(fetchesBefore + 1)
        expect(statusText()).toBe(UPDATING)
        pending()[0].resolve([flight('C9')])
        await flush()
        await vi.advanceTimersByTimeAsync(600)

        // Still inside the window: skipped again.
        await returnToTab()
        expect(reload).not.toHaveBeenCalled()
        pending()[0].resolve([flight('C1')])
        await flush()
        await vi.advanceTimersByTimeAsync(600)

        // 30 s after the stamp (plus the debounce): the guard no longer holds.
        await vi.advanceTimersByTimeAsync(RELOAD_GUARD_MS)
        await returnToTab()
        expect(reload).toHaveBeenCalledTimes(1)
        expect(reloadStamp()).toBe(Date.now())
    })

    it('offline (update() rejects): the refresh starts at once, not after the deadline', async () => {
        registration.update.mockRejectedValueOnce(new Error('network'))
        const fetchesBefore = fetchStub.mock.calls.length

        await returnToTab()
        expect(fetchStub.mock.calls.length).toBe(fetchesBefore + 1)
        expect(reload).not.toHaveBeenCalled()
    })

    it('no registration at all (dev server, SW cleared): the refresh starts at once', async () => {
        container.getRegistration.mockResolvedValueOnce(undefined)
        const fetchesBefore = fetchStub.mock.calls.length

        await returnToTab()
        expect(registration.update).not.toHaveBeenCalled()
        expect(fetchStub.mock.calls.length).toBe(fetchesBefore + 1)
        expect(reload).not.toHaveBeenCalled()
    })

    it('activation that never completes: no reload, the refresh runs; the next return finds the worker still waiting and tries again', async () => {
        registration.waiting = new FakeWorker('installed')
        const fetchesBefore = fetchStub.mock.calls.length

        await returnToTab()
        expect(registration.waiting.messages).toEqual([{ type: 'SKIP_WAITING' }])
        await vi.advanceTimersByTimeAsync(ACTIVATE_TIMEOUT_MS)
        expect(reload).not.toHaveBeenCalled()
        expect(fetchStub.mock.calls.length).toBe(fetchesBefore + 1)
        pending()[0].resolve([flight('C9')])
        await flush()
        await vi.advanceTimersByTimeAsync(600)

        // Even if it activates while the user is reading: no reload now.
        registration.activate()
        await flush()
        expect(reload).not.toHaveBeenCalled()

        const messagesBefore = registration.active.messages.length
        await returnToTab()
        // active !== controller: no activation step needed, straight to the reload.
        expect(registration.active.messages).toHaveLength(messagesBefore)
        expect(reload).toHaveBeenCalledTimes(1)
    })

    it('first visit (no controller yet): the first install is not an update — the refresh is not held for the deadline', async () => {
        container.controller = null
        registration.active = null
        const fetchesBefore = fetchStub.mock.calls.length

        registration.installOnUpdate = true
        await returnToTab()
        expect(registration.update).toHaveBeenCalledTimes(1)
        registration.finishInstall()
        await flush()
        // Settled as "nothing" on the installed event, not 3 s later.
        expect(fetchStub.mock.calls.length).toBe(fetchesBefore + 1)
        registration.activate()
        await flush()
        await vi.advanceTimersByTimeAsync(CHECK_TIMEOUT_MS)
        expect(reload).not.toHaveBeenCalled()
        expect(appUpdatedEvents()).toHaveLength(0)
    })
})

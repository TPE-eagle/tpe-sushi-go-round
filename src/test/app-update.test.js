// @vitest-environment jsdom
//
// Issue #193 — a tab left open picks up a new deploy when the user returns
// to it. Issue #190 replaced the return-to-tab reload with an in-place
// refresh, which also stopped a long-lived tab from ever getting the new
// build. This suite boots the real main.js in jsdom with a scripted fetch and
// a fake navigator.serviceWorker that follows the service worker spec's
// lifecycle (update() → updatefound → installing → installed, i.e. `waiting`
// → postMessage({ type: 'SKIP_WAITING' }) → activating → activated; on
// activation every page the registration controls is switched to the new
// worker, Activate step 8) and drives document.visibilitychange like a tab
// switch. It asserts the decision table: a newer worker ready inside the
// return window reloads once before any refresh; nothing else ever reloads;
// the loop guard; and the #190 refresh is untouched whenever there is nothing
// to reload onto. The real navigation half lives in e2e/app-update.spec.js.

import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest'

// Mid-morning UTC+8: before the 16:00 next-day gate and far from midnight,
// so only the main board leg is ever issued.
const BOOT_INSTANT = '2026-12-12T11:00:00+08:00'
const DEBOUNCE_MS = 1000
const CHECK_TIMEOUT_MS = 3000
const ACTIVATE_TIMEOUT_MS = 1500
const RELOAD_GUARD_MS = 30 * 1000
const RELOAD_SESSION_KEY = 'tpe_app_reload'
const UPDATED_CALLBACK_MAX_MS = 300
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

// A fake service worker world that follows the spec's ordering: a worker is
// set as `registration.installing` and `updatefound` fires before `update()`
// resolves (Install: "Update Registration State" → "Resolve Job Promise");
// `registration.waiting` is set before the worker's statechange to
// `installed` fires, `registration.active` before `activating`/`activated`;
// and when a worker activates, every page controlled by the registration is
// switched to it (Activate step 8 — `controllerchange`), whichever page
// asked it to skip waiting. The switch is made before the worker reports
// `activated` here; the page's decision holds under either order, since
// `active !== controller` is true until the switch lands.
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

const container = {
    controller: null,
    getRegistration: vi.fn(async () => registration),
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
    // skipWaiting() (or, with no active worker, the install itself): the
    // waiting worker becomes active and the registration reports it before
    // the state events reach the page.
    startActivate() {
        const worker = this.waiting
        this.active = worker
        this.waiting = null
        worker.set('activating')
        return worker
    }
    // Activation complete: every controlled page — this one included — is
    // now controlled by the new worker.
    finishActivate(worker = this.active) {
        container.controller = worker
        worker.set('activated')
        return worker
    }
    activate() {
        return this.finishActivate(this.startActivate())
    }
}

const oldWorker = new FakeWorker('activated')
const registration = new FakeRegistration({ active: oldWorker })
container.controller = oldWorker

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

// The app_updated push is acknowledged (or its cap passes) and the reload
// follows.
async function settleReload() {
    await vi.advanceTimersByTimeAsync(UPDATED_CALLBACK_MAX_MS)
    await flush()
}

const output = () => document.getElementById('output')
const boardTable = () => document.querySelector('#output table')
const statusText = () => {
    const el = document.getElementById('swr-status')
    return el.hidden ? null : el.innerText
}
const appUpdatedPushes = () => (window.dataLayer ?? []).filter(entry => entry?.event === 'app_updated')
// eventCallback is a function (GTM's acknowledgement hook); compare the rest.
const pushFields = (entries) => entries.map(({ eventCallback, ...fields }) => fields)
const APP_UPDATED = { event: 'app_updated', refresh_trigger: 'tab_return' }
const reloadStamp = () => Number(sessionStorage.getItem(RELOAD_SESSION_KEY))
const stamped = () => sessionStorage.getItem(RELOAD_SESSION_KEY) !== null

describe('a new deploy on tab return (issue #193)', () => {
    let reload

    beforeAll(async () => {
        vi.useFakeTimers({ now: new Date(BOOT_INSTANT), toFake: ['Date', 'setTimeout', 'clearTimeout'] })
        vi.stubGlobal('fetch', fetchStub)
        // jsdom has no service worker API at all; this is what a controlled
        // page sees. Installed before main.js wires its listeners — and
        // before it records its boot controller.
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
        expect(appUpdatedPushes()).toHaveLength(0)
        expect(stamped()).toBe(false)
    })

    it('a worker found inside the window: SKIP_WAITING, then one reload before any refresh — app_updated (acknowledged), then the reload', async () => {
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
        // Active: the push is in (the stamp already written) and the reload
        // waits only for its acknowledgement.
        expect(reload).not.toHaveBeenCalled()
        expect(pushFields(appUpdatedPushes())).toEqual([APP_UPDATED])
        expect(typeof appUpdatedPushes()[0].eventCallback).toBe('function')
        expect(reloadStamp()).toBe(Date.now())
        expect(fetchStub.mock.calls.length).toBe(fetchesBefore)

        // GTM has processed the event: the reload goes right now.
        appUpdatedPushes()[0].eventCallback()
        await flush()
        expect(reload).toHaveBeenCalledTimes(1)
        expect(reloadStamp()).toBe(Date.now())
        expect(fetchStub.mock.calls.length).toBe(fetchesBefore)
        // Not a finished refresh: no board_refreshed alongside it.
        expect((window.dataLayer ?? []).filter(entry => entry?.event === 'board_refreshed')).toHaveLength(0)
    })

    it('the push is never acknowledged (no GTM): the reload follows at the cap, not sooner and not later', async () => {
        registration.waiting = new FakeWorker('installed')

        await returnToTab()
        registration.activate()
        await flush()
        expect(pushFields(appUpdatedPushes())).toEqual([APP_UPDATED])
        expect(reload).not.toHaveBeenCalled()

        await vi.advanceTimersByTimeAsync(UPDATED_CALLBACK_MAX_MS - 1)
        expect(reload).not.toHaveBeenCalled()
        await vi.advanceTimersByTimeAsync(1)
        await flush()
        expect(reload).toHaveBeenCalledTimes(1)
    })

    it('a dataLayer that cannot take the push does not hold the reload', async () => {
        registration.waiting = new FakeWorker('installed')
        window.dataLayer = {
            push() { throw new Error('dataLayer is not an array'); },
        }

        await returnToTab()
        registration.activate()
        await flush()
        expect(reload).toHaveBeenCalledTimes(1)
    })

    it('already waiting before the check (the browser checked while the tab was hidden): no update() call, straight to SKIP_WAITING and reload', async () => {
        const parked = new FakeWorker('installed')
        registration.waiting = parked
        const fetchesBefore = fetchStub.mock.calls.length

        await returnToTab()
        expect(registration.update).not.toHaveBeenCalled()
        expect(parked.messages).toEqual([{ type: 'SKIP_WAITING' }])
        registration.activate()
        await settleReload()
        expect(reload).toHaveBeenCalledTimes(1)
        expect(fetchStub.mock.calls.length).toBe(fetchesBefore)
    })

    it('controller switched while the tab was hidden (another tab asked it to skip waiting; Activate step 8): reload directly — no SKIP_WAITING, no update()', async () => {
        // This page booted on oldWorker and is still running that build; the
        // registration, and now this page's controller, moved on without it.
        const newer = new FakeWorker('activated')
        registration.active = newer
        container.controller = newer
        const fetchesBefore = fetchStub.mock.calls.length

        await returnToTab()
        expect(registration.update).not.toHaveBeenCalled()
        expect(newer.messages).toHaveLength(0)
        await settleReload()
        expect(reload).toHaveBeenCalledTimes(1)
        expect(pushFields(appUpdatedPushes())).toEqual([APP_UPDATED])
        expect(pending()).toHaveLength(0)
        expect(fetchStub.mock.calls.length).toBe(fetchesBefore)
    })

    it('active but not (yet) this page\'s controller (the switch has not landed): reload directly, no SKIP_WAITING', async () => {
        const newer = new FakeWorker('activated')
        registration.active = newer

        await returnToTab()
        expect(registration.update).not.toHaveBeenCalled()
        expect(newer.messages).toHaveLength(0)
        await settleReload()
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

        // The worker lands and is activated while the user is reading (some
        // other tab asked): this page is switched to it but keeps the old
        // build on screen — nothing reloads now.
        registration.finishInstall()
        await flush()
        expect(registration.waiting.messages).toHaveLength(0)
        registration.activate()
        await flush()
        expect(reload).not.toHaveBeenCalled()
        pending()[0].resolve([flight('C9')])
        await flush()
        await vi.advanceTimersByTimeAsync(600)
        expect(reload).not.toHaveBeenCalled()
        expect(output().textContent).toContain('C9')
        expect(appUpdatedPushes()).toHaveLength(0)

        // Next return: the controller is no longer the one this page booted
        // on — reload, with no SKIP_WAITING and no second update() round
        // trip for a worker that is already there.
        await returnToTab()
        expect(registration.update).toHaveBeenCalledTimes(1)
        expect(registration.active.messages).toHaveLength(0)
        await settleReload()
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
        await settleReload()
        expect(reload).toHaveBeenCalledTimes(1)
        expect(fetchStub.mock.calls.length).toBe(fetchesBefore)
    })

    it('loop guard: within the guard window the reload is skipped and the refresh runs; past it the same worker reloads', async () => {
        sessionStorage.setItem(RELOAD_SESSION_KEY, String(Date.now() - 10_000))
        registration.active = new FakeWorker('activated')
        const fetchesBefore = fetchStub.mock.calls.length

        await returnToTab()
        expect(reload).not.toHaveBeenCalled()
        expect(appUpdatedPushes()).toHaveLength(0)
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
        await settleReload()
        expect(reload).toHaveBeenCalledTimes(1)
        expect(reloadStamp()).toBe(Date.now() - UPDATED_CALLBACK_MAX_MS)
    })

    it('a second return while the first is still waiting for activation: both resume on the same event — one app_updated, one reload', async () => {
        registration.waiting = new FakeWorker('installed')
        const fetchesBefore = fetchStub.mock.calls.length

        // First return: the worker is asked, and is activating (the
        // registration reports it active, `activated` not yet delivered —
        // the first flow is parked on that event).
        await returnToTab()
        expect(registration.waiting.messages).toEqual([{ type: 'SKIP_WAITING' }])
        registration.startActivate()
        await flush()
        expect(reload).not.toHaveBeenCalled()

        // Second return inside that window: the check sees a newer active
        // worker (active, not yet the controller) and, it still activating,
        // waits for the same event.
        await returnToTab()
        expect(registration.update).not.toHaveBeenCalled()
        expect(reload).not.toHaveBeenCalled()
        expect(appUpdatedPushes()).toHaveLength(0)

        // `activated`: whichever flow resumes first stamps, pushes and
        // reloads; the other reads the fresh stamp and backs off — instead
        // of a second app_updated and a second reload().
        registration.finishActivate()
        await settleReload()
        expect(pushFields(appUpdatedPushes())).toEqual([APP_UPDATED])
        expect(reload).toHaveBeenCalledTimes(1)
        // The flow that backed off fell through to the in-place refresh,
        // which the navigation under way takes away; no fetch before it.
        expect(fetchStub.mock.calls.length).toBe(fetchesBefore + 1)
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

    it('activation that never completes: no reload, the refresh runs; the next return finds the worker active and reloads without asking again', async () => {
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
        await vi.advanceTimersByTimeAsync(UPDATED_CALLBACK_MAX_MS)
        expect(reload).not.toHaveBeenCalled()

        // Next return: the page's controller is no longer its boot worker —
        // no activation step needed, straight to the reload.
        await returnToTab()
        expect(registration.active.messages).toHaveLength(1)
        await settleReload()
        expect(reload).toHaveBeenCalledTimes(1)
    })

    it('no controller (first visit, SW still installing at the check): the install finishing inside the window activates on its own and the page reloads once onto it', async () => {
        // Nothing ever served this page; the worker is a first install.
        container.controller = null
        registration.active = null
        const fetchesBefore = fetchStub.mock.calls.length

        registration.installOnUpdate = true
        await returnToTab()
        expect(registration.update).toHaveBeenCalledTimes(1)
        registration.finishInstall()
        await flush()
        // A worker is ready for a page that has none: the page waits for it
        // to be active (with no active worker the browser activates it
        // itself; the SKIP_WAITING it also gets is a no-op), then reloads
        // once — onto the build it is already running, now controlled.
        expect(registration.waiting.messages).toEqual([{ type: 'SKIP_WAITING' }])
        expect(fetchStub.mock.calls.length).toBe(fetchesBefore)
        registration.activate()
        await settleReload()
        expect(reload).toHaveBeenCalledTimes(1)
        expect(pushFields(appUpdatedPushes())).toEqual([APP_UPDATED])
        expect(container.controller).toBe(registration.active)
    })

    it('a worker already activating at check time (a first install seen mid-activation, no controller): the reload waits for `activated`, with no SKIP_WAITING', async () => {
        container.controller = null
        registration.active = null
        const fetchesBefore = fetchStub.mock.calls.length

        registration.installing = new FakeWorker('installing')
        registration.finishInstall()
        const worker = registration.startActivate()
        await flush()

        await returnToTab()
        expect(registration.update).not.toHaveBeenCalled()
        expect(reload).not.toHaveBeenCalled()
        expect(fetchStub.mock.calls.length).toBe(fetchesBefore)
        // A reload now could be served by a worker still in its activate
        // handler; the page waits for the event instead.
        await vi.advanceTimersByTimeAsync(UPDATED_CALLBACK_MAX_MS)
        expect(reload).not.toHaveBeenCalled()

        registration.finishActivate()
        await settleReload()
        expect(reload).toHaveBeenCalledTimes(1)
        expect(worker.messages).toHaveLength(0)
        expect(pushFields(appUpdatedPushes())).toEqual([APP_UPDATED])
    })

    it('no controller, install finishing after the check: the refresh runs, nothing reloads under the reader even once the worker is active; the next return reloads once, without asking', async () => {
        container.controller = null
        registration.active = null
        const fetchesBefore = fetchStub.mock.calls.length

        registration.installOnUpdate = true
        await returnToTab()
        // Nothing is active yet, so the check does not hold the refresh.
        await vi.advanceTimersByTimeAsync(CHECK_TIMEOUT_MS)
        expect(fetchStub.mock.calls.length).toBe(fetchesBefore + 1)

        // The first install completes and activates on its own (no active
        // worker to wait for) while the user is reading: no reload now.
        registration.finishInstall()
        registration.activate()
        await flush()
        await vi.advanceTimersByTimeAsync(UPDATED_CALLBACK_MAX_MS)
        expect(reload).not.toHaveBeenCalled()
        pending()[0].resolve([flight('C9')])
        await flush()
        expect(output().textContent).toContain('C9')

        // Next return: a worker is active for a page that has none — reload
        // directly, no SKIP_WAITING, no second update() round trip.
        await returnToTab()
        expect(registration.update).toHaveBeenCalledTimes(1)
        expect(registration.active.messages).toHaveLength(0)
        await settleReload()
        expect(reload).toHaveBeenCalledTimes(1)
        expect(pushFields(appUpdatedPushes())).toEqual([APP_UPDATED])
    })
})

// Issue #193 — a tab (or an installed PWA) left open picks up a new deploy
// when the user returns to it.
//
// Before: issue #190 made the return-to-tab refresh in place, so the reload
// that used to load the new build never happened; a tab open for days ran
// the old code for days. Now the return first asks the service worker
// registration to check for an update, and a worker that is ready inside
// that check's window reloads the page — once, right then — onto the new
// build; otherwise the #190 refresh runs exactly as before.
//
// vite dev serves no service worker, so navigator.serviceWorker is replaced
// before any page script runs with a fake that follows the service worker
// spec's lifecycle and ordering: update() sets `installing` and fires
// `updatefound` before its promise settles; the install finishes into
// `waiting`; postMessage({ type: 'SKIP_WAITING' }) activates it, and on
// activation every page the registration controls is switched to it
// (Activate step 8 — controllerchange), whichever page asked. What these
// specs assert is the page's side of that contract in a real browser: the
// reload is a real navigation that happens once and lands on the new build
// (the fake's state rides through it in sessionStorage, as a real
// registration's would), a page whose controller was switched by another tab
// reloads too, the #190 in-place refresh is what runs when there is nothing
// to reload onto, and the loop guard keeps a second reload from following.
// The decision logic itself (deadlines, late installs, first install,
// offline, overlapping checks) is in src/test/app-update.test.js.
import { test, expect } from '@playwright/test'
import { blockGoogleAnalytics, fixedAtUtc8, setupMockApiRoute, waitForApiAndTable } from './test-helpers.js'

// Scenario of the fake registration, kept in sessionStorage so it rides
// through the reload like a real registration's state would: the fake sets
// it to 'current' when it activates a worker, and the reloaded page — like a
// real one — boots controlled by the new build and has nothing to update to.
const SCENARIO_KEY = 'e2e_sw_scenario'
const RELOAD_SESSION_KEY = 'tpe_app_reload'
// The fake's update() and SKIP_WAITING counters, kept in sessionStorage:
// they must survive the reload, which a window variable would not (so
// none is kept on window — a counter nobody bumps reads as 0 forever).
const UPDATE_COUNT_KEY = 'e2e_sw_update'
const SKIP_WAITING_KEY = 'e2e_sw_skipWaiting'

// The fake, installed before main.js. `initialScenario` is 'update'
// (update() finds a new worker, which parks as waiting until asked to skip
// waiting) or 'current' (nothing new); it only applies when sessionStorage
// has no scenario yet, i.e. on the first load.
async function installFakeServiceWorker(page, initialScenario) {
  await page.addInitScript(([scenarioKey, initialScenario, updateKey, skipWaitingKey]) => {
    class Emitter {
      constructor() { this.listeners = {} }
      addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn) }
      emit(type) { for (const fn of this.listeners[type] || []) fn({ target: this }) }
    }
    const bump = (key) => sessionStorage.setItem(key, String(Number(sessionStorage.getItem(key) || 0) + 1))
    const container = {
      controller: null,
      getRegistration: async () => registration,
    }
    class FakeWorker extends Emitter {
      constructor(state, registration) {
        super()
        this.state = state
        this.registration = registration
      }
      // What the generated worker's SKIP_WAITING listener does: skip
      // waiting. No clientsClaim needed — the switch below is what
      // activation does to every page the registration controls.
      postMessage(message) {
        if (message?.type !== 'SKIP_WAITING') return
        bump(skipWaitingKey)
        setTimeout(() => this.registration.activate(this), 20)
      }
    }
    class FakeRegistration extends Emitter {
      constructor(pending) {
        super()
        this.current = new FakeWorker('activated', this)
        this.active = this.current
        this.waiting = null
        this.installing = null
        this.pending = pending
      }
      // As a browser does when update() finds a new sw.js: the worker is
      // `installing` and updatefound has reached the page BEFORE the promise
      // settles (Install: "Update Registration State" → "Resolve Job
      // Promise"). The page therefore sees the install under way when
      // update() resolves. The install itself finishes a little later; with
      // an active worker in place the newcomer parks as waiting.
      update() {
        bump(updateKey)
        if (this.pending) {
          this.pending = false
          this.installing = new FakeWorker('installing', this)
          this.emit('updatefound')
          setTimeout(() => {
            this.waiting = this.installing
            this.installing = null
            this.waiting.state = 'installed'
            this.waiting.emit('statechange')
          }, 50)
        }
        return Promise.resolve(this)
      }
      // skipWaiting(): the worker becomes active and the registration
      // reports it before the state events reach the page; and every page
      // the registration controls — this one included — is switched to it
      // (Activate step 8, `controllerchange`). A switched page goes on
      // running the old build until it navigates.
      activate(worker = this.waiting) {
        this.active = worker
        this.waiting = null
        worker.state = 'activating'
        worker.emit('statechange')
        container.controller = worker
        sessionStorage.setItem('e2e_sw_scenario', 'current')
        worker.state = 'activated'
        worker.emit('statechange')
      }
      // Another tab's SKIP_WAITING to the same waiting worker: the same
      // activation, from elsewhere — this page is switched, not asked.
      activatedElsewhere() { this.activate() }
    }
    const registration = new FakeRegistration((sessionStorage.getItem(scenarioKey) ?? initialScenario) === 'update')
    container.controller = registration.current
    window.__e2e_sw = { registration }
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: container,
    })
    // window.dataLayer survives the GTM snippet (it reuses an existing
    // array); mirror every push into sessionStorage so the entries pushed
    // just before a reload can be read from the reloaded page.
    const dataLayer = []
    dataLayer.push = function (...entries) {
      const soFar = JSON.parse(sessionStorage.getItem('e2e_dataLayer') || '[]')
      sessionStorage.setItem('e2e_dataLayer', JSON.stringify([...soFar, ...entries]))
      return Array.prototype.push.apply(this, entries)
    }
    window.dataLayer = dataLayer
  }, [SCENARIO_KEY, initialScenario, UPDATE_COUNT_KEY, SKIP_WAITING_KEY])
}

async function fireVisibility(page, state) {
  await page.evaluate((next) => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => next })
    document.dispatchEvent(new Event('visibilitychange'))
  }, state)
}

async function returnToTab(page) {
  await fireVisibility(page, 'hidden')
  await fireVisibility(page, 'visible')
}

const marker = (page) => page.evaluate(() => window.__appUpdateMarker ?? null)
const dataLayerEntries = (page) => page.evaluate(() => JSON.parse(sessionStorage.getItem('e2e_dataLayer') || '[]'))
const appUpdatedEvents = async (page) => (await dataLayerEntries(page)).filter((entry) => entry?.event === 'app_updated')
const sessionCount = (page, key) => page.evaluate((k) => Number(sessionStorage.getItem(k) || 0), key)

test.describe('A tab returning after a deploy runs the new build (issue #193)', () => {
  test.beforeEach(async ({ page }) => {
    await blockGoogleAnalytics(page)
    // Daytime pin like the other specs (see test-helpers: away from the
    // 22:40 UTC+8 next-day window), SET rather than fixed so the return's
    // timers and Date.now() deltas are real.
    await page.clock.setSystemTime(fixedAtUtc8(11, 0))
    await setupMockApiRoute(page)
  })

  test('a worker ready inside the check: SKIP_WAITING, one real reload onto the new build, then an ordinary in-place refresh', async ({ page }) => {
    await installFakeServiceWorker(page, 'update')
    await page.goto('')
    await waitForApiAndTable(page)
    await page.evaluate(() => { window.__appUpdateMarker = 'old build' })

    const navigation = page.waitForNavigation()
    await returnToTab(page)
    await navigation
    // A real navigation: the marker is gone and the app booted again.
    expect(await marker(page)).toBeNull()
    await waitForApiAndTable(page)

    // What happened just before the reload: one check, one SKIP_WAITING
    // (the page asked), the stamp, and the event — its eventCallback is a
    // function, which the sessionStorage mirror drops.
    expect(await sessionCount(page, UPDATE_COUNT_KEY)).toBe(1)
    expect(await sessionCount(page, SKIP_WAITING_KEY)).toBe(1)
    expect(await page.evaluate((key) => sessionStorage.getItem(key), SCENARIO_KEY)).toBe('current')
    expect(await appUpdatedEvents(page)).toEqual([
      { event: 'app_updated', refresh_trigger: 'tab_return' },
    ])
    const stamp = await page.evaluate((key) => Number(sessionStorage.getItem(key)), RELOAD_SESSION_KEY)
    expect(Number.isFinite(stamp) && stamp > 0).toBe(true)

    // The reloaded page is on the new build, controlled by the new worker:
    // the next return is the plain issue #190 refresh — check runs, nothing
    // to reload onto, marker kept.
    await page.evaluate(() => { window.__appUpdateMarker = 'new build' })
    await returnToTab(page)
    await expect(page.locator('#swr-status')).toHaveText('✓ Updated', { timeout: 15000 })
    expect(await marker(page)).toBe('new build')
    expect(await sessionCount(page, UPDATE_COUNT_KEY)).toBe(2)
    expect(await sessionCount(page, SKIP_WAITING_KEY)).toBe(1)
    expect(await appUpdatedEvents(page)).toHaveLength(1)
  })

  test('switched by another tab while hidden: the controller is no longer the one this page booted on — reload directly, no SKIP_WAITING, no update()', async ({ page }) => {
    await installFakeServiceWorker(page, 'update')
    await page.goto('')
    await waitForApiAndTable(page)
    await page.evaluate(() => { window.__appUpdateMarker = 'old build' })

    // Away from the tab; another tab finds the worker and asks it to skip
    // waiting. Its activation switches this page's controller too.
    await fireVisibility(page, 'hidden')
    await page.evaluate(() => { window.__e2e_sw.registration.update() })
    await page.waitForFunction(() => window.__e2e_sw.registration.waiting?.state === 'installed')
    await page.evaluate(() => { window.__e2e_sw.registration.activate() })
    expect(await page.evaluate(() => navigator.serviceWorker.controller === window.__e2e_sw.registration.active)).toBe(true)

    const navigation = page.waitForNavigation()
    await fireVisibility(page, 'visible')
    await navigation
    expect(await marker(page)).toBeNull()
    await waitForApiAndTable(page)

    // This page never asked and never ran a check of its own: it read its
    // controller, stamped, pushed, and reloaded once.
    expect(await sessionCount(page, SKIP_WAITING_KEY)).toBe(0)
    // (the one update() is the other tab's)
    expect(await sessionCount(page, UPDATE_COUNT_KEY)).toBe(1)
    expect(await appUpdatedEvents(page)).toEqual([
      { event: 'app_updated', refresh_trigger: 'tab_return' },
    ])

    // Reloaded onto the new build and controlled by it: the next return is
    // the plain issue #190 refresh.
    await page.evaluate(() => { window.__appUpdateMarker = 'new build' })
    await returnToTab(page)
    await expect(page.locator('#swr-status')).toHaveText('✓ Updated', { timeout: 15000 })
    expect(await marker(page)).toBe('new build')
    expect(await sessionCount(page, SKIP_WAITING_KEY)).toBe(0)
    expect(await appUpdatedEvents(page)).toHaveLength(1)
  })

  test('no new deploy: the check runs, then the issue #190 in-place refresh — no reload', async ({ page }) => {
    await installFakeServiceWorker(page, 'current')
    await page.goto('')
    await waitForApiAndTable(page)
    await page.evaluate(() => { window.__appUpdateMarker = 'kept' })

    await returnToTab(page)
    await expect(page.locator('#swr-status')).toHaveText('✓ Updated', { timeout: 15000 })
    expect(await marker(page)).toBe('kept')
    expect(await sessionCount(page, UPDATE_COUNT_KEY)).toBe(1)
    expect(await sessionCount(page, SKIP_WAITING_KEY)).toBe(0)
    expect(await appUpdatedEvents(page)).toHaveLength(0)
  })

  test('loop guard: a reload within the guard window is skipped — the worker is not even asked — and the refresh runs', async ({ page }) => {
    await installFakeServiceWorker(page, 'update')
    await page.goto('')
    await waitForApiAndTable(page)
    await page.evaluate(() => { window.__appUpdateMarker = 'kept' })
    // A reload for an update happened moments ago: the guard still holds.
    await page.evaluate((key) => sessionStorage.setItem(key, String(Date.now())), RELOAD_SESSION_KEY)

    await returnToTab(page)
    await expect(page.locator('#swr-status')).toHaveText('✓ Updated', { timeout: 15000 })
    expect(await marker(page)).toBe('kept')
    // The check did find the worker (installed, parked as waiting) — the
    // guard, not a missed install, is what kept the reload from happening.
    expect(await sessionCount(page, UPDATE_COUNT_KEY)).toBe(1)
    expect(await page.evaluate(() => window.__e2e_sw.registration.waiting?.state ?? null)).toBe('installed')
    expect(await sessionCount(page, SKIP_WAITING_KEY)).toBe(0)
    expect(await appUpdatedEvents(page)).toHaveLength(0)
  })
})

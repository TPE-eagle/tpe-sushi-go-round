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
// before any page script runs with a fake built on workbox's real lifecycle:
// update() → updatefound → installing → installed (waiting) →
// postMessage({ type: 'SKIP_WAITING' }) → activated. What these specs assert
// is the page's side of that contract in a real browser: the reload is a real
// navigation that happens once and lands on the new build (the fake's state
// rides through it in sessionStorage, as a real registration would), the
// #190 in-place refresh is what runs when there is nothing to reload onto,
// and the loop guard keeps a second reload from following. The decision
// logic itself (deadlines, late installs, first install, offline) is in
// src/test/app-update.test.js.
import { test, expect } from '@playwright/test'
import { blockGoogleAnalytics, fixedAtUtc8, setupMockApiRoute, waitForApiAndTable } from './test-helpers.js'

// Scenario of the fake registration, kept in sessionStorage so it rides
// through the reload like a real registration's state would: the fake sets
// it to 'current' when it activates a worker, and the reloaded page — like a
// real one — is controlled by the new build and has nothing to update to.
const SCENARIO_KEY = 'e2e_sw_scenario'
const RELOAD_SESSION_KEY = 'tpe_app_reload'

// The fake, installed before main.js. `initialScenario` is 'update'
// (update() finds a new worker, which parks as waiting until asked to skip
// waiting) or 'current' (nothing new); it only applies when sessionStorage
// has no scenario yet, i.e. on the first load.
async function installFakeServiceWorker(page, initialScenario) {
  await page.addInitScript(([scenarioKey, initialScenario]) => {
    class Emitter {
      constructor() { this.listeners = {} }
      addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn) }
      emit(type) { for (const fn of this.listeners[type] || []) fn({ target: this }) }
    }
    class FakeWorker extends Emitter {
      constructor(state, registration) {
        super()
        this.state = state
        this.registration = registration
      }
      // What the generated worker's SKIP_WAITING listener does: skip
      // waiting, i.e. become the active worker. No clientsClaim, so the
      // current page stays on its old controller until it navigates.
      postMessage(message) {
        if (message?.type !== 'SKIP_WAITING') return
        sessionStorage.setItem('e2e_sw_skipWaiting', String(Number(sessionStorage.getItem('e2e_sw_skipWaiting') || 0) + 1))
        setTimeout(() => {
          this.registration.active = this
          this.registration.waiting = null
          sessionStorage.setItem('e2e_sw_scenario', 'current')
          this.state = 'activating'
          this.emit('statechange')
          this.state = 'activated'
          this.emit('statechange')
        }, 20)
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
      update() {
        window.__e2e_sw.update += 1
        if (!this.pending) return Promise.resolve(this)
        this.pending = false
        setTimeout(() => {
          this.installing = new FakeWorker('installing', this)
          this.emit('updatefound')
          setTimeout(() => {
            this.waiting = this.installing
            this.installing = null
            this.waiting.state = 'installed'
            this.waiting.emit('statechange')
          }, 50)
        }, 50)
        return Promise.resolve(this)
      }
    }
    const registration = new FakeRegistration((sessionStorage.getItem(scenarioKey) ?? initialScenario) === 'update')
    window.__e2e_sw = { update: 0 }
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: { controller: registration.current, getRegistration: async () => registration },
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
  }, [SCENARIO_KEY, initialScenario])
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

    // What happened just before the reload.
    expect(await page.evaluate(() => sessionStorage.getItem('e2e_sw_skipWaiting'))).toBe('1')
    expect(await page.evaluate(() => sessionStorage.getItem(SCENARIO_KEY))).toBe('current')
    const events = await dataLayerEntries(page)
    expect(events.filter((entry) => entry?.event === 'app_updated')).toEqual([
      { event: 'app_updated', refresh_trigger: 'tab_return' },
    ])
    const stamp = await page.evaluate((key) => Number(sessionStorage.getItem(key)), RELOAD_SESSION_KEY)
    expect(Number.isFinite(stamp) && stamp > 0).toBe(true)

    // The reloaded page is on the new build: the next return is the plain
    // issue #190 refresh — check runs, nothing to reload onto, marker kept.
    await page.evaluate(() => { window.__appUpdateMarker = 'new build' })
    await returnToTab(page)
    await expect(page.locator('#swr-status')).toHaveText('✓ Updated', { timeout: 15000 })
    expect(await marker(page)).toBe('new build')
    expect(await page.evaluate(() => window.__e2e_sw.update)).toBe(1)
    expect(await page.evaluate(() => sessionStorage.getItem('e2e_sw_skipWaiting'))).toBe('1')
  })

  test('no new deploy: the check runs, then the issue #190 in-place refresh — no reload', async ({ page }) => {
    await installFakeServiceWorker(page, 'current')
    await page.goto('')
    await waitForApiAndTable(page)
    await page.evaluate(() => { window.__appUpdateMarker = 'kept' })

    await returnToTab(page)
    await expect(page.locator('#swr-status')).toHaveText('✓ Updated', { timeout: 15000 })
    expect(await marker(page)).toBe('kept')
    expect(await page.evaluate(() => window.__e2e_sw.update)).toBe(1)
    expect(await page.evaluate(() => sessionStorage.getItem('e2e_sw_skipWaiting'))).toBeNull()
    expect((await dataLayerEntries(page)).filter((entry) => entry?.event === 'app_updated')).toHaveLength(0)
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
    expect(await page.evaluate(() => window.__e2e_sw.update)).toBe(1)
    expect(await page.evaluate(() => sessionStorage.getItem('e2e_sw_skipWaiting'))).toBeNull()
    expect((await dataLayerEntries(page)).filter((entry) => entry?.event === 'app_updated')).toHaveLength(0)
  })
})

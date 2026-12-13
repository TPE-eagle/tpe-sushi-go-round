// Issue #190 — returning to the tab refreshes IN PLACE.
//
// Before this the visibilitychange handler called window.location.reload():
// the whole app rebooted on every return, so the A/D mode and the scroll
// position were lost and the loading state flashed over the board. These
// specs dispatch the event a real tab switch fires (document.visibilityState
// is stubbed because headless Chromium never hides the page) and check the
// contract from the user's side: no reload (a marker on window survives),
// the board and the open search stay put while the request is in flight,
// "updating" shows, the swap is silent, a failure or the 15s deadline keeps
// the old data with its age, the cache plays no part, and a manual reload
// still boots on arrivals. The logic-level half (debounce, mode/search
// state, offline banner) is in src/test/visibility-refresh.test.js.
import { test, expect } from '@playwright/test'
import { blockGoogleAnalytics, fixedAtUtc8, getCurrentUTC8Date, requestAState } from './test-helpers.js'

const FLIGHT_API = 'https://www.taoyuan-airport.com/api/api/flight/a_flight'

// A tall board, so the page really scrolls. Times are fixed late-afternoon
// instants; with the page clock starting at 11:00 (it then runs for a few
// seconds) they are always "still ahead" of the search's now-cutoff (issue
// #160).
function boardRows(count, gate) {
  const date = getCurrentUTC8Date()
  return Array.from({ length: count }, (_, i) => ({
    id: `${date.replace(/\//g, '')}_D_BR${100 + i}`,
    BNO: 2,
    ACode: 'BR',
    AName: 'EVA Air',
    FlightNo: String(100 + i),
    Gate: gate,
    ODate: date,
    OTime: '18:00:00',
    RDate: date,
    RTime: '20:00:00',
    CityCode: 'NRT',
    CityEname: 'Tokyo',
    CityName: '東京',
    Memo: '',
    PlaneNo: 'A321-200',
    StopCode: '',
    flightCode: `BR${100 + i}`,
    sharing: [],
    check: false,
    AState: 'D',
  }))
}

// Reply shapes a scripted route step can take.
const serve = (rows) => ({ rows })
const fail = () => ({ abort: true })
const hang = () => ({ hang: true })
// A reply that is held open until release() so the in-flight state is
// observable.
function held(rows) {
  let release
  const gate = new Promise((resolve) => { release = resolve })
  return { rows, gate, release }
}

// Scripted API route: the FIRST request per direction gets `first(state)`,
// every later one gets `next(state)`. Returns the recorded requests
// ([{ state, nth }]) so specs can assert exactly what the app sent.
async function setupApi(page, { first, next }) {
  const seen = { A: 0, D: 0 }
  const requests = []
  await page.route(FLIGHT_API, async (route) => {
    const state = requestAState(route.request())
    seen[state] += 1
    requests.push({ state, nth: seen[state] })
    const reply = (seen[state] === 1 ? first : next)(state)
    if (reply.gate) await reply.gate
    if (reply.hang) {
      await new Promise(() => {}) // never answers — the app's 15s deadline must fire
      return
    }
    if (reply.abort) {
      await route.abort()
      return
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(reply.rows.map((row) => ({ ...row, AState: state }))),
    })
  })
  return requests
}

// What a tab switch looks like to the page. The property is stubbed because
// headless Chromium reports the page visible throughout.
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

// The return-to-tab analytics event (owner request on PR #192) is pushed to
// window.dataLayer, which the GTM snippet in index.html creates even with
// gtag itself blocked.
const tabReturnEvents = (page) => page.evaluate(() => (window.dataLayer ?? []).filter((entry) => entry?.event === 'board_refreshed'))

test.describe('Returning to the tab refreshes in place (issue #190)', () => {
  test.beforeEach(async ({ page }) => {
    await blockGoogleAnalytics(page)
    // Same daytime pin as the other specs: out of the 22:10-24:00 UTC+8
    // window in which the board adds a next-day request (issue #145), so
    // request counts mean what they say. Unlike them the clock is SET, not
    // FIXED: Date.now() starts at 11:00 and then runs. board_refreshed
    // measures the return with Date.now() deltas, and a frozen clock makes
    // every one of them 0 — the main scenario asserts the 1s debounce is
    // inside elapsed_ms. A few seconds of drift around 11:00 touch none of
    // the other pins: far from the 22:10 window, far from midnight, and the
    // 31-minute-old cache entry is aged against the page's own clock.
    await page.clock.setSystemTime(fixedAtUtc8(11, 0))
  })

  test('no reload: mode, scroll, the open search and its results stay; the swap is silent; a manual reload still starts on arrivals', async ({ page }) => {
    test.slow()

    // Non-default settings from the start — the cookies a reboot used to
    // restore them from.
    await page.addInitScript(() => {
      document.cookie = 'ForwardHours=4; path=/'
      document.cookie = 'theme=dark; path=/'
    })
    const refresh = held(boardRows(40, 'G9'))
    const requests = await setupApi(page, {
      first: () => serve(boardRows(40, 'C1')),
      next: (state) => (state === 'D' ? refresh : serve(boardRows(40, 'G9'))),
    })
    await page.goto('')
    await expect(page.locator('#output table.board-arrivals')).toBeVisible()

    // Settings a reboot used to restore from cookies (and the mode, which it
    // did not): time range and theme (seeded above), then the airline and
    // plane-type pins and the sort — every one in a non-default state.
    await expect(page.locator('#time-window-toggle')).toHaveText('+4h')
    await expect(page.locator('html')).toHaveAttribute('data-bs-theme', 'dark')
    await page.click('a[data-airline="BR"]')
    await page.click('#planeTypeButtons [data-planetype="A321"]')
    await expect(page.locator('[data-planetype="A321"]')).toHaveClass(/active/)

    // Departures mode, sorted the other way, scrolled mid-board, search open
    // on a query with results in both directions — the state the issue
    // describes.
    await page.click('#flight-mode-toggle')
    await expect(page.locator('#output table.board-departures tbody tr')).toHaveCount(40)
    await page.locator('#output thead th:has(button[data-sort-key="flight"]) button').click()
    await expect(page.locator('#output thead th[aria-sort="descending"]')).toHaveCount(1)
    await page.click('#search-toggle')
    await page.fill('#search-input', '1')
    await expect(page.locator('#search-results table')).toHaveCount(2)
    const departuresResults = page.locator('#search-results table').last()
    await expect(departuresResults).toContainText('C1')
    const rangeBefore = await page.locator('#apiParams').textContent()
    const scrollY = await page.evaluate(() => {
      window.__tabMarker = 'kept'
      // Bootstrap sets `scroll-behavior: smooth` on :root, so a plain
      // scrollTo animates: go straight to the offset and read it settled.
      window.scrollTo({ top: 500, behavior: 'instant' })
      return window.scrollY
    })
    expect(scrollY).toBe(500)
    // Watch for the pop-up animation a forced paint replays (class added,
    // removed again 500ms later).
    await page.evaluate(() => {
      window.__popUps = 0
      new MutationObserver((records) => {
        for (const record of records) {
          if (record.type === 'attributes' && record.target.classList?.contains('table-pop-up')) {
            window.__popUps += 1
          }
        }
      }).observe(document.documentElement, { subtree: true, attributes: true, attributeFilter: ['class'] })
    })

    await returnToTab(page)

    // In flight: nothing moved. Same page, same mode, same scroll offset,
    // same bar and query, the results the user was reading are still there
    // (not a loading line), and the indicator says a refresh is running.
    await expect(page.locator('#swr-status')).toHaveText('🔄 Updating...')
    expect(await page.evaluate(() => window.__tabMarker)).toBe('kept')
    expect(await page.evaluate(() => window.scrollY)).toBe(500)
    await expect(page.locator('#output table.board-departures')).toBeAttached()
    await expect(page.locator('#search-bar')).toBeVisible()
    await expect(page.locator('#search-input')).toHaveValue('1')
    await expect(page.locator('#search-results table')).toHaveCount(2)
    await expect(departuresResults).toContainText('C1')
    await expect(page.locator('.blinking-text')).toHaveCount(0)

    // Landed: the new data (every gate changed) is on screen, the indicator
    // is gone, the pop-up never replayed, and one real request went out.
    refresh.release()
    await expect(departuresResults).toContainText('G9', { timeout: 8000 })
    await expect(departuresResults).not.toContainText('C1')
    // The swap is confirmed on the same capsule for ~3 s (owner request on
    // PR #192), then it clears by itself — no tap. One analytics event rode
    // along: a tab_return that ended in `ok`, its durations numeric.
    await expect(page.locator('#swr-status')).toHaveText('✓ Updated')
    const [refreshed] = await tabReturnEvents(page)
    expect(refreshed).toMatchObject({ event: 'board_refreshed', refresh_trigger: 'tab_return', refresh_result: 'ok' })
    expect(refreshed.elapsed_ms).toBeGreaterThanOrEqual(1000) // the debounce is part of the return
    expect(refreshed.hidden_ms).toBeGreaterThanOrEqual(0)
    await expect(page.locator('#swr-status')).toBeHidden({ timeout: 6000 })
    expect(await page.evaluate(() => window.__popUps)).toBe(0)
    expect(await page.evaluate(() => window.__tabMarker)).toBe('kept')
    expect(await page.evaluate(() => window.scrollY)).toBe(500)
    await expect(page.locator('#output table.board-departures')).toBeAttached()
    await expect(page.locator('#search-bar')).toBeVisible()
    await expect(page.locator('#search-input')).toHaveValue('1')
    expect(requests.filter((r) => r.state === 'D').map((r) => r.nth)).toEqual([1, 2])
    // And so is every setting that used to depend on the cookie restore.
    await expect(page.locator('a[data-airline="BR"]')).toHaveClass(/active/)
    await expect(page.locator('[data-planetype="A321"]')).toHaveClass(/active/)
    await expect(page.locator('#output thead th[aria-sort="descending"]')).toHaveCount(1)
    await expect(page.locator('#time-window-toggle')).toHaveText('+4h')
    expect(await page.locator('#apiParams').textContent()).toBe(rangeBefore)
    await expect(page.locator('html')).toHaveAttribute('data-bs-theme', 'dark')

    // The boot default is untouched: a MANUAL reload is still a fresh open.
    await page.reload()
    await expect(page.locator('#output table.board-arrivals')).toBeAttached({ timeout: 15000 })
    expect(await page.evaluate(() => window.__tabMarker)).toBeUndefined()
  })

  test('a hidden event sends nothing; rapid returns collapse into one request', async ({ page }) => {
    const requests = await setupApi(page, { first: () => serve(boardRows(3, 'C1')), next: () => serve(boardRows(3, 'C1')) })
    await page.goto('')
    await expect(page.locator('#output table tbody tr')).toHaveCount(3)
    expect(requests).toHaveLength(1)

    await fireVisibility(page, 'hidden')
    await page.waitForTimeout(1500)
    expect(requests).toHaveLength(1)

    // Three returns inside the 1s debounce: each re-arms it, one request.
    await fireVisibility(page, 'visible')
    await fireVisibility(page, 'visible')
    await fireVisibility(page, 'visible')
    await page.waitForTimeout(1300)
    expect(requests).toHaveLength(2)
    await page.waitForTimeout(500)
    expect(requests).toHaveLength(2)
    await expect(page.locator('#output table tbody tr')).toHaveCount(3)
    await expect(page.locator('#swr-status')).toHaveText('✓ Updated')
    await expect(page.locator('#swr-status')).toBeHidden()

    // Back inside the debounce and gone again: nothing is on screen, so the
    // pending refresh is dropped rather than fired into a hidden page.
    await fireVisibility(page, 'visible')
    await page.waitForTimeout(300)
    await fireVisibility(page, 'hidden')
    await page.waitForTimeout(1500)
    expect(requests).toHaveLength(2)
  })

  test('a no-match query stays open on return — this is not a pull-to-refresh', async ({ page }) => {
    const requests = await setupApi(page, { first: () => serve(boardRows(3, 'C1')), next: () => serve(boardRows(3, 'C1')) })
    await page.goto('')
    await expect(page.locator('#output table tbody tr')).toHaveCount(3)
    await page.click('#search-toggle')
    await page.fill('#search-input', '999')
    await expect(page.locator('.search-empty')).toBeVisible()

    const before = requests.length
    await returnToTab(page)
    await expect.poll(() => requests.length).toBeGreaterThan(before)
    await expect(page.locator('#swr-status')).toHaveText('✓ Updated')
    await expect(page.locator('#swr-status')).toBeHidden({ timeout: 8000 })
    // Issue #166's auto-close arms on a reload-restore or a pull-to-refresh;
    // a return to the tab is neither, so the bar and the query stay.
    await expect(page.locator('#search-bar')).toBeVisible()
    await expect(page.locator('#search-input')).toHaveValue('999')
    await expect(page.locator('.search-empty')).toBeVisible()
  })

  test('a failed refresh keeps the board and labels its age; the label auto-dismisses', async ({ page }) => {
    test.slow()

    const requests = await setupApi(page, { first: () => serve(boardRows(3, 'C1')), next: fail })
    await page.goto('')
    await expect(page.locator('#output table tbody tr')).toHaveCount(3)

    await returnToTab(page)
    await expect(page.locator('#swr-status')).toHaveText('Showing data from 0 min ago', { timeout: 8000 })
    expect(requests).toHaveLength(2)
    // The event says the return ended in `stale` — nothing confirming here.
    expect(await tabReturnEvents(page)).toEqual([expect.objectContaining({ refresh_trigger: 'tab_return', refresh_result: 'stale' })])
    // Old data still up; no error panel, no loading state.
    await expect(page.locator('#output table tbody tr')).toHaveCount(3)
    await expect(page.locator('#output table tbody tr').first()).toContainText('BR100')
    await expect(page.locator('#output .empty-state')).toHaveCount(0)
    await expect(page.locator('.blinking-text')).toHaveCount(0)

    // Issue #149 — the label is an explanation of the moment, not a fixture.
    await expect(page.locator('#swr-status')).toBeHidden({ timeout: 10000 })
    await expect(page.locator('#output table tbody tr')).toHaveCount(3)
  })

  test('a request that hangs is abandoned at the 15s deadline; the board stays', async ({ page }) => {
    test.slow()

    await setupApi(page, { first: () => serve(boardRows(3, 'C1')), next: hang })
    await page.goto('')
    await expect(page.locator('#output table tbody tr')).toHaveCount(3)

    await returnToTab(page)
    await expect(page.locator('#swr-status')).toHaveText('🔄 Updating...')
    await expect(page.locator('#output table tbody tr')).toHaveCount(3)

    await expect(page.locator('#swr-status')).toHaveText('Showing data from 0 min ago', { timeout: 20000 })
    expect(await tabReturnEvents(page)).toEqual([expect.objectContaining({ refresh_trigger: 'tab_return', refresh_result: 'stale' })])
    await expect(page.locator('#output table tbody tr')).toHaveCount(3)
    await expect(page.locator('#output table tbody tr').first()).toContainText('BR100')
    await expect(page.locator('#output .empty-state')).toHaveCount(0)
  })

  test('the cache plays no part: a 31-minute-old entry, then none at all (midnight rollover) — still no blank, still a real request', async ({ page }) => {
    test.slow()

    const holds = []
    const requests = await setupApi(page, {
      first: () => serve(boardRows(3, 'C1')),
      next: () => {
        const reply = held(boardRows(3, 'G9'))
        holds.push(reply)
        return reply
      },
    })
    // Opt the localhost test host into the SWR cache and seed it with the
    // cold load.
    await page.goto('/?e2e-swr=1')
    await expect(page.locator('#output table tbody tr')).toHaveCount(3)
    expect(requests).toHaveLength(1)
    const cacheKey = await page.evaluate(() => Object.keys(localStorage).find((key) => key.startsWith('flight_data_')))
    expect(cacheKey).toBeTruthy()

    // Older than SWR_MAX_AGE_MS: a plain load would blank the board for the
    // loading state here (see swr-cache.spec.js). A return must not.
    await page.evaluate((key) => {
      const entry = JSON.parse(localStorage.getItem(key))
      entry.timestamp = Date.now() - 31 * 60 * 1000
      localStorage.setItem(key, JSON.stringify(entry))
    }, cacheKey)

    await returnToTab(page)
    await expect(page.locator('#swr-status')).toHaveText('🔄 Updating...')
    await expect(page.locator('#output table tbody tr')).toHaveCount(3)
    await expect(page.locator('#output table tbody tr').first()).toContainText('C1')
    await expect(page.locator('.blinking-text')).toHaveCount(0)
    holds[0].release()
    await expect(page.locator('#output table tbody tr').first()).toContainText('G9', { timeout: 8000 })
    await expect(page.locator('#swr-status')).toHaveText('✓ Updated')
    await expect(page.locator('#swr-status')).toBeHidden()
    expect(requests).toHaveLength(2)

    // No entry for today's key at all — what a return after UTC+8 midnight
    // looks like. Same behaviour.
    await page.evaluate((key) => localStorage.removeItem(key), cacheKey)
    await returnToTab(page)
    await expect(page.locator('#swr-status')).toHaveText('🔄 Updating...')
    await expect(page.locator('#output table tbody tr')).toHaveCount(3)
    await expect(page.locator('.blinking-text')).toHaveCount(0)
    holds[1].release()
    await expect(page.locator('#swr-status')).toHaveText('✓ Updated', { timeout: 8000 })
    await expect(page.locator('#swr-status')).toBeHidden({ timeout: 8000 })
    expect(requests).toHaveLength(3)
    await expect(page.locator('#output table tbody tr')).toHaveCount(3)
  })
})

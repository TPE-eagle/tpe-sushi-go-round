import { test, expect } from '@playwright/test'
import { setupSmartApiRoute, waitForApiAndTable, blockGoogleAnalytics, getMockFlightData, __resetSmartApiCache, requestAState, pinBootClock } from './test-helpers.js'

const FLIGHT_API = 'https://www.taoyuan-airport.com/api/api/flight/a_flight'

// Issue #38: setupSmartApiRoute() used to key its real-API cache on URL
// only, so a departures request and an arrivals request landing in the same
// 30-minute window would be served the same cached blob regardless of which
// AState was actually requested. This suite exercises the fixed per-state
// cache directly. (Every other spec in this repo uses setupMockApiRoute()
// instead, which was already state-aware — this file is the only one
// exercising setupSmartApiRoute() at all.)
//
// Neither test below touches the real airport API. Both supply a
// `fetchUpstream` fixture instead (issue #38 review R3): this file runs in
// the merge gate (`e2e-tests-local`), and a required check must not depend
// on a third party's availability, nor on an unverified assumption about
// its response shape. `setupSmartApiRoute`'s default `fetchUpstream` (a
// real `route.fetch()`) is deliberately left uncovered by this spec —
// the function has zero callers outside this file, so nothing exercises
// that path today.
test.describe('setupSmartApiRoute — issue #38: cache is keyed on AState, not URL alone', () => {
  test.beforeEach(async ({ page }) => {
    // Module-level cache survives across tests in one worker; a cold cache
    // per test keeps each one independent of execution order.
    __resetSmartApiCache()
    // Issue #186 — both tests below count requests/responses per AState.
    // Once the board window crosses midnight the app issues its next-day
    // POST (issue #145: same URL, same AState), which the route double
    // answers like any other request and the counts go off by one for the
    // rest of the UTC+8 day. Pin Date away from that edge.
    await pinBootClock(page)
  })

  function fixtureFetchUpstream() {
    return async (_route, state) => ({
      status: 200,
      body: JSON.stringify(getMockFlightData().map(flight => ({ ...flight, AState: state })))
    })
  }

  test('arrival and departure requests each receive a payload tagged for the mode actually requested', async ({ page }) => {
    await blockGoogleAnalytics(page)

    // Correlate each response with the request that produced it, not with
    // array position (issue #38 review R2): the page.on('response') handler
    // is async, so push order isn't guaranteed to match request order, and
    // once the departures-mode pairing fetch (PR #35) lands, one departures
    // cycle issues two requests — "the last response" stops meaning
    // "the response to the request we just made".
    const seen = []
    page.on('response', async (response) => {
      if (response.url() !== FLIGHT_API) return
      const asked = response.request().postDataJSON()?.AState ?? 'A'
      const body = await response.json().catch(() => null)
      if (Array.isArray(body) && body.length > 0) {
        seen.push({ asked, got: [...new Set(body.map(flight => flight.AState))] })
      }
    })

    await setupSmartApiRoute(page, { fetchUpstream: fixtureFetchUpstream() })
    await page.goto('/')
    await waitForApiAndTable(page)

    // Default mode is Arrival — the response to the arrival request must be
    // entirely AState 'A'.
    await expect.poll(() => seen.some(s => s.asked === 'A')).toBe(true)
    expect(seen.filter(s => s.asked === 'A').map(s => s.got)).toEqual([['A']])

    await page.click('#flight-mode-toggle')
    await waitForApiAndTable(page)

    // The response to the departure request must be entirely AState 'D' —
    // not the arrivals blob served a second time under a URL-only cache key.
    await expect.poll(() => seen.some(s => s.asked === 'D')).toBe(true)
    expect(seen.filter(s => s.asked === 'D').map(s => s.got)).toEqual([['D']])
  })

  test('a second same-state request arriving while the first is still in flight shares the one real call instead of racing it — fails without the inFlightFetch dedup (issue #38)', async ({ page }) => {
    // Regression check for the realResponseCaptured-before-realApiCache
    // ordering race noted in issue #38: the old code set its "captured"
    // flag before the cache was assigned, so a concurrent request for the
    // same state could be fulfilled with the literal string "null" instead
    // of awaiting the one real fetch already in progress.
    //
    // An A-then-D toggle (the shape the previous version of this test used)
    // cannot reach this bug at all: the race needs two requests for the
    // *same* state concurrent on one page's handler, and A and D are
    // different states with independent inFlightFetch slots. This version
    // gates the upstream response on a promise the test controls, so the
    // second same-state request is provably still in flight when it lands
    // — not hoping a timer wins a race against page-load latency.
    await blockGoogleAnalytics(page)

    let releaseA
    const gate = new Promise(resolve => { releaseA = resolve })
    const callsByState = { A: 0, D: 0 }
    const fetchUpstream = async (_route, state) => {
      callsByState[state]++
      if (state === 'A') await gate
      return {
        status: 200,
        body: JSON.stringify(getMockFlightData().map(flight => ({ ...flight, AState: state })))
      }
    }

    // Tracks requests reaching the route handler, independent of
    // callsByState (issue #38 review R6): callsByState only increments on
    // an upstream call, and a correctly-deduped second request never makes
    // one, so it alone can't distinguish "arrived and shared the promise"
    // from "hadn't arrived yet". requestsByState proves the second request
    // was actually issued; callsByState.A staying at 1 then proves it was
    // deduped rather than firing its own upstream call.
    const requestsByState = { A: 0, D: 0 }
    page.on('request', (request) => {
      if (request.url() !== FLIGHT_API) return
      requestsByState[requestAState(request)]++
    })

    const bodies = []
    page.on('response', async (response) => {
      if (response.url() !== FLIGHT_API) return
      bodies.push(await response.text())
    })

    await setupSmartApiRoute(page, { fetchUpstream })
    const navigation = page.goto('/') // fires the first AState=A request; gated, stays in flight

    await expect.poll(() => callsByState.A).toBe(1)
    await page.waitForSelector('#flight-mode-toggle', { timeout: 5000 })
    await page.click('#flight-mode-toggle') // -> D, unrelated state, resolves immediately
    await expect.poll(() => callsByState.D).toBe(1)

    // Entering departures mode also kicks off the non-blocking return-leg
    // AState=A pairing fetch (issue #33, PR #35) alongside the D fetch. Its
    // postData is indistinguishable from the primary A fetch's (both are
    // full-day, per this repo's "never set a time range" rule), so the
    // route double — keyed only on AState — treats it as the same in-flight
    // A request: callsByState.A correctly stays at 1, but a second real
    // *request* has now landed. Pin that here with its own sharp assertion
    // so the poll below measures only the request the next click issues,
    // not this one.
    await expect.poll(() => requestsByState.A).toBe(2)
    await page.click('#flight-mode-toggle') // -> A again, second A request while the first is still gated

    // Prove the second A request was actually issued (not just that no
    // second upstream call happened, which a request that never arrived
    // would also satisfy) before checking it was deduped.
    await expect.poll(() => requestsByState.A).toBe(3)
    expect(callsByState.A).toBe(1) // ...and neither the return-leg fetch nor this click's request started a second upstream fetch — both shared the one in-flight promise

    releaseA()
    await navigation
    await waitForApiAndTable(page)

    expect(bodies.length).toBeGreaterThan(0)
    for (const body of bodies) {
      expect(body).not.toBe('null')
      const parsed = JSON.parse(body)
      expect(Array.isArray(parsed)).toBe(true)
    }
  })
})

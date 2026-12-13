import { test, expect } from '@playwright/test'
import { parseApiResponse, createApiPostData, getTimeWindow, getTimeWindowConfig, formatToUTC8_HHMM } from '../src/utils/flightUtils.js'
import { getCurrentUTC8Date, getMockFlightData, waitForApiAndTable, setupMockApiRoute, blockGoogleAnalytics, pinBootClock } from './test-helpers.js'

test.describe('API Integration Tests', () => {
  test.beforeEach(async ({ page }) => {
    await blockGoogleAnalytics(page)
    // Issue #186 — the mode-switch test below counts boot responses per
    // AState; that count is only exact when the board window does not cross
    // midnight (the app then issues its next-day POST, issue #145). Pin Date
    // for the whole file via the shared helper, before any navigation.
    await pinBootClock(page)
  })

  test('should send correct API parameters', async ({ page, request }) => {
    // Intercept API requests to verify parameters
    const apiRequests = []
    
    // Set up API route interception
    await page.route('https://www.taoyuan-airport.com/api/api/flight/a_flight', async (route) => {
      const postData = route.request().postDataJSON()
      apiRequests.push(postData)
      
      // Verify API request parameter format
      expect(postData).toHaveProperty('ODate')
      expect(postData).toHaveProperty('OTimeOpen', null)
      expect(postData).toHaveProperty('OTimeClose', null)
      expect(postData).toHaveProperty('BNO', null)
      expect(postData).toHaveProperty('AState')
      expect(postData).toHaveProperty('language')
      expect(postData).toHaveProperty('keyword', '')
      
      // Ensure time parameters are null (IMPORTANT!)
      expect(postData.OTimeOpen).toBeNull()
      expect(postData.OTimeClose).toBeNull()
      
      // Mock API response using current date
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(getMockFlightData())
      })
    })

    await page.goto('/')
    
    // Wait for page load and API request completion with proper readiness checks
    await waitForApiAndTable(page)
    
    // Verify at least one API request was sent
    expect(apiRequests.length).toBeGreaterThan(0)
    
    // Verify parameters of the last request
    const lastRequest = apiRequests[apiRequests.length - 1]
    expect(lastRequest.AState).toBe('A') // Default to arrival mode
    // Language should depend on browser detection, not default to Chinese
    expect(['ch', 'en', 'jp']).toContain(lastRequest.language)
  })

  test('should display data matching our parsing logic', async ({ page }) => {
    // Set up mock API route with data that includes flights within current time window
    await setupMockApiRoute(page)

    await page.goto('/')
    await waitForApiAndTable(page)

    // Verify basic flight data display - check that our three test airlines are shown
    await expect(page.locator('table')).toContainText('BR35')
    await expect(page.locator('table')).toContainText('CI123') 
    await expect(page.locator('table')).toContainText('JX456')

    // Verify city names are displayed (depends on language detection)
    const hasTable = await page.locator('table').count() > 0
    if (hasTable) {
      // Check that one of our test cities is displayed
      const tableContent = await page.locator('table').textContent()
      const hasCityData = tableContent.includes('Toronto') || tableContent.includes('Tokyo') || tableContent.includes('Los Angeles') ||
                         tableContent.includes('多倫多') || tableContent.includes('東京') || tableContent.includes('洛杉磯')
      expect(hasCityData).toBeTruthy()
      
      // Issue #182 — the arrivals board dropped Terminal for the arrival-time
      // column (RTime as HH:MM; the mock's revised times are 12:10–12:50). The
      // header is a translated word (zh 抵達 / en Arrival / ja 到着 — owner
      // 02:51Z), never a bare "ATA"; the per-language labels are pinned in
      // e2e/board-sort.spec.js. Terminal is departures-only now — covered there too.
      expect(/Arrival|抵達|到着/.test(tableContent)).toBeTruthy()
      expect(/\bATA\b/.test(tableContent)).toBeFalsy()
      expect(tableContent.match(/\b1[23]:[0-5][0-9]\b/)).not.toBeNull()
      expect(tableContent.match(/\bT[12]\b/)).toBeNull()
      
      // Special verification for BR35 display (regression test)
      await expect(page.locator('table')).toContainText('BR35')
    }
  })

  test('should handle language switching correctly', async ({ page }) => {
    // Set up mock with current date
    await setupMockApiRoute(page)

    await page.goto('/')
    
    // Wait for initial page load and API response
    await waitForApiAndTable(page)

    // Language detection depends on browser, so check current state first
    const currentLang = await page.locator('[data-lang].active').getAttribute('data-lang')
    
    if (currentLang === 'zh') {
      await expect(page.locator('table')).toContainText('多倫多')
    } else {
      await expect(page.locator('table')).toContainText('Toronto')
    }

    // Switch to English
    await page.click('[data-lang="en"]')
    await waitForApiAndTable(page)
    
    // Should display English city name
    await expect(page.locator('table')).toContainText('Toronto')
  })

  test('should handle flight mode switching, with the served payload itself tagged for the requested mode (issue #38)', async ({ page }) => {
    // Set up mock for both arrival and departure modes
    await setupMockApiRoute(page)

    // Issue #38 acceptance: assert on the response payload, not just the UI
    // label. A harness bug that fed departures mode a leftover arrivals
    // payload would still pass a title-only check — the title only reflects
    // which mode was requested, not which data the app actually received.
    //
    // Characterization test, not a regression test (issue #38 review N1):
    // setupMockApiRoute() (used here) was already state-aware before this
    // fix — it reads body.AState and re-tags every record — so this test
    // passes unchanged on main. It locks in existing correct behavior and
    // satisfies the issue's first acceptance item; it is not evidence that
    // this PR changed anything. setupSmartApiRoute() is what changed, and
    // is covered separately in smart-api-cache.spec.js.
    //
    // Correlate each response with its own request rather than with array
    // position (issue #38 review R2): the response handler is async, so
    // push order isn't guaranteed to match request order, and once the
    // departures-mode pairing fetch (PR #35) lands, one departures cycle
    // issues two requests — "the last response" stops meaning "the
    // response to the request we just made".
    const seen = []
    page.on('response', async (response) => {
      if (response.url() !== 'https://www.taoyuan-airport.com/api/api/flight/a_flight') return
      const asked = response.request().postDataJSON()?.AState ?? 'A'
      const body = await response.json().catch(() => null)
      if (Array.isArray(body) && body.length > 0) {
        seen.push({ asked, got: [...new Set(body.map(flight => flight.AState))] })
      }
    })

    await page.goto('/')

    // Wait for page load
    await page.waitForSelector('#flight-mode-toggle', { timeout: 5000 })

    // Default should be arrival mode
    await expect(page.locator('#flight-mode-toggle')).toContainText('🛬')
    // Title can be in different languages depending on browser settings
    await expect(page.locator('#title')).toContainText(/迴轉壽司|回転寿司/)
    await expect.poll(() => seen.some(s => s.asked === 'A')).toBe(true)
    expect(seen.filter(s => s.asked === 'A').map(s => s.got)).toEqual([['A']])

    // Switch to departure mode and wait for data refresh
    await page.click('#flight-mode-toggle')
    await waitForApiAndTable(page)

    // Should become departure mode with updated title
    await expect(page.locator('#flight-mode-toggle')).toContainText('🛫')
    await expect(page.locator('#title')).toContainText(/出發便|出発便/)
    // The response to the departures request must itself be tagged AState
    // 'D' — every record, not a mix left over from arrivals.
    await expect.poll(() => seen.some(s => s.asked === 'D')).toBe(true)
    expect(seen.filter(s => s.asked === 'D').map(s => s.got)).toEqual([['D']])
  })
})
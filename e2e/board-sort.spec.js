// Issue #182 — arrivals board: Terminal dropped, ATA (RTime, else OTime)
// added last, sortable by flight number / ATA with a cookie-persisted
// choice. Departures keep exactly their columns. The pure comparator and the
// Sort-cookie codec are unit-tested (src/test/boardSort.test.js); this spec
// covers the wiring end to end on a mock route.
import { test, expect } from '@playwright/test'
import { setupMockApiRoute, blockGoogleAnalytics, fixedAtUtc8, getCurrentUTC8Date } from './test-helpers.js'

// Ingest order (ACode, numeric FlightNo): BR113, BR200, CI100.
//   BR113 — the owner's sample: OTime 10:55, RTime 10:24 (預計時間變更) → 10:24.
//   BR200 — landed (已到), seconds precision → 23:38.
//   CI100 — RTime EMPTY → falls back to OTime 11:00 (the OTime safety net).
// Time asc: BR113 (10:24), CI100 (11:00), BR200 (23:38).
const ARRIVALS = () => {
  const today = getCurrentUTC8Date()
  return [
    { ACode: 'BR', AName: 'EVA Air', FlightNo: '113', Gate: 'C1', ODate: today, OTime: '10:55:00', RDate: today, RTime: '10:24:00', CityCode: 'NRT', CityEname: 'Tokyo', CityName: '東京', BNO: 1, Memo: '預計時間變更', StopCode: '05', PlaneNo: 'B777-300ER', flightCode: 'BR113' },
    { ACode: 'BR', AName: 'EVA Air', FlightNo: '200', Gate: 'C2', ODate: today, OTime: '09:00:00', RDate: today, RTime: '23:38:47', CityCode: 'KIX', CityEname: 'Osaka', CityName: '大阪', BNO: 2, Memo: '已到', StopCode: '06', PlaneNo: 'A321-252NX', flightCode: 'BR200' },
    { ACode: 'CI', AName: 'China Airlines', FlightNo: '100', Gate: 'D1', ODate: today, OTime: '11:00:00', RDate: today, RTime: '', CityCode: 'HKG', CityEname: 'Hong Kong', CityName: '香港', BNO: 1, Memo: '', StopCode: '01', PlaneNo: 'A330-300', flightCode: 'CI100' },
  ]
}

const INGEST_ORDER = ['BR113', 'BR200', 'CI100']
const TIME_ASC = ['BR113', 'CI100', 'BR200']
const TIME_DESC = [...TIME_ASC].reverse()
const FLIGHT_DESC = [...INGEST_ORDER].reverse()

const board = (page) => page.locator('#output table')
const flightNumbers = (page) => board(page).locator('tbody tr td:first-child')

// The sort control is a <button> inside the <th>; the th carries aria-sort.
const thFor = (page, key) => board(page).locator(`thead th:has(button[data-sort-key="${key}"])`)

// The Sort cookie is written through setCookie() (issue #102 encode-on-write),
// so the jar holds "A%3Dtime-asc%3BD%3Dflight-asc" for "A=time-asc;D=flight-asc".
async function sortCookie(page) {
  const raw = (await page.context().cookies()).find(c => c.name === 'Sort')?.value
  return raw === undefined ? undefined : decodeURIComponent(raw)
}

function seedSortCookie(page, value) {
  return page.addInitScript((encoded) => {
    document.cookie = `Sort=${encoded}; path=/; max-age=34560000`
  }, encodeURIComponent(value))
}

async function gotoBoard(page) {
  await page.goto('/')
  await page.waitForSelector('#output table tbody tr', { timeout: 15000 })
  // Let the boot paint's pop-up animation (issue #141, 500 ms) finish so the
  // no-replay assertion below cannot be satisfied by the initial run's class.
  await page.waitForTimeout(600)
}

async function toggleMode(page, expectedClass) {
  await page.click('#flight-mode-toggle')
  await expect(board(page)).toHaveClass(new RegExp(expectedClass))
}

test.describe('Arrivals board — ATA column + sortable headers (issue #182)', () => {
  test.use({ locale: 'en-US' })

  test.beforeEach(async ({ page }) => {
    await blockGoogleAnalytics(page)
    await setupMockApiRoute(page, ARRIVALS())
    // Freeze at 11:00 UTC+8 so the search cutoff (now − 40 min, issue #160)
    // keeps every fixture row and the 16:00 next-day gate stays shut,
    // whatever hour CI runs.
    await page.clock.setFixedTime(fixedAtUtc8(11, 0))
  })

  test('arrivals columns are Flight / Origin / Gate / Carousel / ATA; the ATA cell reads RTime, else OTime, as HH:MM', async ({ page }) => {
    await gotoBoard(page)

    await expect(board(page)).toHaveClass(/board-arrivals/)
    const heads = board(page).locator('thead th')
    await expect(heads).toHaveText(['Flight Number▲', 'Departure', 'Gate', 'Carousel', 'ATA'])
    // Terminal is gone from arrivals only (no T1 / T2 anywhere on the board).
    await expect(page.locator('#output')).not.toContainText(/\bT[12]\b/)

    const rows = board(page).locator('tbody tr')
    await expect(rows).toHaveCount(3)
    await expect(rows.nth(0).locator('td')).toHaveText(['BR113', 'Tokyo', 'C1', '05', '10:24'])
    await expect(rows.nth(1).locator('td')).toHaveText(['BR200', 'Osaka', 'C2', '06', '23:38'])
    await expect(rows.nth(2).locator('td')).toHaveText(['CI100', 'Hong Kong', 'D1', '01', '11:00'])

    // No Sort cookie → flight asc, i.e. today's ingest order, nothing persisted yet.
    await expect(thFor(page, 'flight')).toHaveAttribute('aria-sort', 'ascending')
    await expect(thFor(page, 'time')).not.toHaveAttribute('aria-sort', /.+/)
    expect(await sortCookie(page)).toBeUndefined()
  })

  test('<=768px keeps the five columns with the short headers and city codes', async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 800 })
    await gotoBoard(page)

    await expect(board(page).locator('thead th')).toHaveText(['Flt. No▲', 'Dep.', 'Gate', 'Carousel', 'ATA'])
    const rows = board(page).locator('tbody tr')
    await expect(rows.nth(0).locator('td')).toHaveText(['BR113', 'NRT', 'C1', '05', '10:24'])
    await expect(rows.nth(2).locator('td')).toHaveText(['CI100', 'HKG', 'D1', '01', '11:00'])
    await expect(page.locator('#output')).not.toContainText(/\bT[12]\b/)
  })

  test('ATA header click → time ascending, second click → descending; the Flight header likewise; no pop-up replay', async ({ page }) => {
    await gotoBoard(page)
    await expect(flightNumbers(page)).toHaveText(INGEST_ORDER)

    // ATA: switch to time, ascending.
    await thFor(page, 'time').locator('button').click()
    await expect(flightNumbers(page)).toHaveText(TIME_ASC)
    await expect(thFor(page, 'time')).toHaveAttribute('aria-sort', 'ascending')
    await expect(thFor(page, 'flight')).not.toHaveAttribute('aria-sort', /.+/)
    await expect(thFor(page, 'time').locator('.sort-indicator')).toHaveText('▲')
    await expect(board(page).locator('.sort-indicator')).toHaveCount(1)
    // The re-render is the animate:false path: no .table-pop-up on the new table.
    await expect(board(page)).not.toHaveClass(/table-pop-up/)
    await page.waitForTimeout(150)
    await expect(board(page)).not.toHaveClass(/table-pop-up/)

    // ATA again: toggle direction.
    await thFor(page, 'time').locator('button').click()
    await expect(flightNumbers(page)).toHaveText(TIME_DESC)
    await expect(thFor(page, 'time')).toHaveAttribute('aria-sort', 'descending')
    await expect(thFor(page, 'time').locator('.sort-indicator')).toHaveText('▼')

    // Flight: switch to flight (ascending = the ingest order), then toggle.
    await thFor(page, 'flight').locator('button').click()
    await expect(flightNumbers(page)).toHaveText(INGEST_ORDER)
    await expect(thFor(page, 'flight')).toHaveAttribute('aria-sort', 'ascending')
    await expect(thFor(page, 'time')).not.toHaveAttribute('aria-sort', /.+/)
    await thFor(page, 'flight').locator('button').click()
    await expect(flightNumbers(page)).toHaveText(FLIGHT_DESC)
    await expect(thFor(page, 'flight')).toHaveAttribute('aria-sort', 'descending')
    await expect(thFor(page, 'flight').locator('.sort-indicator')).toHaveText('▼')

    // Both modes are persisted in one cookie; departures is still at its default.
    expect(await sortCookie(page)).toBe('A=flight-desc;D=flight-asc')
  })

  test('the header control is keyboard reachable (Enter / Space on the focused button toggle; focus survives the re-render)', async ({ page }) => {
    await gotoBoard(page)
    const ataButton = thFor(page, 'time').locator('button')
    await ataButton.focus()
    await page.keyboard.press('Enter')
    await expect(flightNumbers(page)).toHaveText(TIME_ASC)
    await expect(ataButton).toBeFocused()
    await page.keyboard.press('Space')
    await expect(flightNumbers(page)).toHaveText(TIME_DESC)
    await expect(ataButton).toBeFocused()
  })

  test('the sort survives a reload', async ({ page }) => {
    await gotoBoard(page)
    await thFor(page, 'time').locator('button').click()
    await thFor(page, 'time').locator('button').click()
    await expect(flightNumbers(page)).toHaveText(TIME_DESC)

    await page.reload()
    await page.waitForSelector('#output table tbody tr', { timeout: 15000 })
    await expect(flightNumbers(page)).toHaveText(TIME_DESC)
    await expect(thFor(page, 'time')).toHaveAttribute('aria-sort', 'descending')
    await expect(thFor(page, 'flight')).not.toHaveAttribute('aria-sort', /.+/)
  })

  test('a corrupt value for one mode → that mode\'s default, the other mode untouched', async ({ page }) => {
    // A is garbage → flight asc; D is a valid flight-desc.
    await seedSortCookie(page, 'A=garbage;D=flight-desc')
    await gotoBoard(page)
    await expect(flightNumbers(page)).toHaveText(INGEST_ORDER)
    await expect(thFor(page, 'flight')).toHaveAttribute('aria-sort', 'ascending')
    await toggleMode(page, 'board-departures')
    await expect(flightNumbers(page)).toHaveText(FLIGHT_DESC)
    await expect(thFor(page, 'flight')).toHaveAttribute('aria-sort', 'descending')
  })

  test('departures has no time column: D=time-* in the cookie falls back to flight asc while arrivals keeps its valid value', async ({ page }) => {
    await seedSortCookie(page, 'A=time-desc;D=time-asc')
    await gotoBoard(page)
    await expect(flightNumbers(page)).toHaveText(TIME_DESC)
    await expect(thFor(page, 'time')).toHaveAttribute('aria-sort', 'descending')
    await toggleMode(page, 'board-departures')
    await expect(flightNumbers(page)).toHaveText(INGEST_ORDER)
    await expect(thFor(page, 'flight')).toHaveAttribute('aria-sort', 'ascending')
    // The next write normalises the cookie: the rejected D segment becomes the default.
    await thFor(page, 'flight').locator('button').click()
    expect(await sortCookie(page)).toBe('A=time-desc;D=flight-desc')
  })

  test('arrivals and departures remember their own sort across A↔D toggles', async ({ page }) => {
    test.slow() // four mode toggles, each a fetch cycle, inside the default 10 s budget
    await gotoBoard(page)
    await thFor(page, 'time').locator('button').click()
    await thFor(page, 'time').locator('button').click()
    await expect(flightNumbers(page)).toHaveText(TIME_DESC)

    await toggleMode(page, 'board-departures')
    await thFor(page, 'flight').locator('button').click()
    await expect(flightNumbers(page)).toHaveText(FLIGHT_DESC)

    await toggleMode(page, 'board-arrivals')
    await expect(flightNumbers(page)).toHaveText(TIME_DESC)
    await expect(thFor(page, 'time')).toHaveAttribute('aria-sort', 'descending')

    await toggleMode(page, 'board-departures')
    await expect(flightNumbers(page)).toHaveText(FLIGHT_DESC)
    await expect(thFor(page, 'flight')).toHaveAttribute('aria-sort', 'descending')
    expect(await sortCookie(page)).toBe('A=time-desc;D=flight-desc')
  })

  test('the departures board is unchanged: Terminal / Return Gate stay, no ATA column, only Flight is sortable', async ({ page }) => {
    test.slow() // a mode toggle plus the return-leg back-fill render inside the default 10 s budget
    await gotoBoard(page)
    await toggleMode(page, 'board-departures')

    await expect(board(page).locator('thead th')).toHaveText(['Flight Number▲', 'Destination', 'Terminal', 'Gate', 'Return Gate'])
    await expect(board(page).locator('thead th button')).toHaveCount(1)
    await expect(board(page).locator('th button[data-sort-key="time"]')).toHaveCount(0)
    await expect(page.locator('#output')).not.toContainText(/\bATA\b/)
    const rows = board(page).locator('tbody tr')
    await expect(rows.nth(0).locator('td')).toHaveText(['BR113', 'Tokyo', 'T1', 'C1', ''])
    await expect(rows.nth(1).locator('td')).toHaveText(['BR200', 'Osaka', 'T2', 'C2', ''])

    // Flight header toggles in departures too.
    await thFor(page, 'flight').locator('button').click()
    await expect(flightNumbers(page)).toHaveText(FLIGHT_DESC)
    await expect(thFor(page, 'flight')).toHaveAttribute('aria-sort', 'descending')
    await thFor(page, 'flight').locator('button').click()
    await expect(flightNumbers(page)).toHaveText(INGEST_ORDER)
  })

  test('search table mirrors the arrivals columns with a PLAIN ATA header and keeps its relevance order regardless of the board sort', async ({ page }) => {
    test.slow() // the lazy departures search store fetch lands inside the default 10 s budget
    await seedSortCookie(page, 'A=time-desc;D=flight-asc')
    await gotoBoard(page)
    // The board is time-desc (BR200 first)…
    await expect(flightNumbers(page)).toHaveText(TIME_DESC)

    await page.click('#search-toggle')
    await page.waitForSelector('#search-bar:not([hidden])', { timeout: 8000 })
    // "1" prefix-matches BR113 and CI100 (store order; no exact match) — BR200 doesn't match.
    await page.fill('#search-input', '1')
    await page.waitForSelector('#search-results table.search-table.board-arrivals', { timeout: 8000 })
    await expect(page.locator('#search-results table.search-table.board-departures')).toHaveCount(1)

    const arrivals = page.locator('#search-results table.search-table.board-arrivals')
    await expect(arrivals.locator('thead th')).toHaveText(['Flight Number', 'Departure', 'Gate', 'Carousel', 'ATA'])
    // Not clickable, no aria-sort, no indicator — it can never read as overriding the relevance order.
    await expect(page.locator('#search-results th button')).toHaveCount(0)
    await expect(page.locator('#search-results th[aria-sort]')).toHaveCount(0)
    await expect(page.locator('#search-results .sort-indicator')).toHaveCount(0)

    const rows = arrivals.locator('tbody tr')
    await expect(rows).toHaveCount(2)
    await expect(rows.nth(0).locator('td')).toHaveText(['BR113', 'Tokyo', 'C1', '05', '10:24'])
    await expect(rows.nth(1).locator('td')).toHaveText(['CI100', 'Hong Kong', 'D1', '01', '11:00'])

    const departures = page.locator('#search-results table.search-table.board-departures')
    await expect(departures.locator('thead th')).toHaveText(['Flight Number', 'Destination', 'Terminal', 'Gate', 'Return Gate'])
    // Departures search applies the #160 now-cutoff with no −40 min slack
    // (11:00 at the frozen clock), so BR113 — already departed at 10:24 — is
    // hidden there; CI100 (11:00) stays and keeps its Terminal column.
    await expect(departures.locator('tbody tr')).toHaveCount(1)
    await expect(departures.locator('tbody tr td:first-child')).toHaveText(['CI100'])
    await expect(departures.locator('tbody tr td:nth-child(3)')).toHaveText(['T1'])
  })
})

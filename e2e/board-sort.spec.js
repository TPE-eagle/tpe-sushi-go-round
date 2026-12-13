// Issue #182 — arrivals board: Terminal dropped, the translated arrival
// time column (zh 抵達 / en Arrival / ja 到着; "ATA" is only the issue's
// name for it — RTime, else OTime) added last, sortable by flight number /
// gate / arrival time with a cookie-persisted choice. Departures keep
// exactly their columns (Flight and Gate sortable). The pure comparator and
// the Sort-cookie codec are unit-tested (src/test/boardSort.test.js); this
// spec covers the wiring end to end on a mock route.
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

// English header label for the arrivals time column (issue #182 §4: the
// header is translated — this spec runs in en-US; zh / ja are covered by the
// translation test below).
const ARRIVAL_HEADER = 'Arrival'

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
    // Freeze at 11:00 UTC+8 so the frozen-clock search stays deterministic
    // (BR113, revised to 10:24, reads as already arrived; CI100 as ahead)
    // and the 16:00 next-day gate stays shut, whatever hour CI runs.
    await page.clock.setFixedTime(fixedAtUtc8(11, 0))
  })

  test('arrivals columns are Flight / Origin / Gate / Carousel / Arrival; the time cell reads RTime, else OTime, as HH:MM', async ({ page }) => {
    await gotoBoard(page)

    await expect(board(page)).toHaveClass(/board-arrivals/)
    const heads = board(page).locator('thead th')
    await expect(heads).toHaveText(['Flight Number▲', 'Departure', 'Gate', 'Carousel', ARRIVAL_HEADER])
    // The bare "ATA" label is gone (owner, 02:51Z) — the header is a word, not an acronym.
    await expect(page.locator('#output')).not.toContainText(/\bATA\b/)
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

    await expect(board(page).locator('thead th')).toHaveText(['Flt. No▲', 'Dep.', 'Gate', 'Carousel', ARRIVAL_HEADER])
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

  test('the departures board is unchanged: Terminal / Return Gate stay, no arrival-time column, Flight and Gate are sortable, no time button', async ({ page }) => {
    test.slow() // a mode toggle plus the return-leg back-fill render inside the default 10 s budget
    await gotoBoard(page)
    await toggleMode(page, 'board-departures')

    // The Gate th now wraps a <button> whose text is the same "Gate" label.
    await expect(board(page).locator('thead th')).toHaveText(['Flight Number▲', 'Destination', 'Terminal', 'Gate', 'Return Gate'])
    await expect(board(page).locator('thead th button')).toHaveCount(2)
    await expect(board(page).locator('th button[data-sort-key="flight"]')).toHaveCount(1)
    await expect(board(page).locator('th button[data-sort-key="gate"]')).toHaveCount(1)
    await expect(board(page).locator('th button[data-sort-key="time"]')).toHaveCount(0)
    // Terminal and Return Gate headers stay plain text.
    await expect(board(page).locator('thead th:nth-child(3) button')).toHaveCount(0)
    await expect(board(page).locator('thead th:nth-child(5) button')).toHaveCount(0)
    await expect(page.locator('#output')).not.toContainText(/\bATA\b/)
    // Scoped to the header row: a caption elsewhere in #output may legitimately
    // contain the word "Arrival(s)".
    await expect(board(page).locator('thead')).not.toContainText(ARRIVAL_HEADER)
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

  test('search table mirrors the arrivals columns with PLAIN Arrival and Gate headers and keeps its relevance order regardless of the board sort', async ({ page }) => {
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
    await expect(arrivals.locator('thead th')).toHaveText(['Flight Number', 'Departure', 'Gate', 'Carousel', ARRIVAL_HEADER])
    // Not clickable, no aria-sort, no indicator — it can never read as overriding the relevance order.
    await expect(page.locator('#search-results th button')).toHaveCount(0)
    await expect(page.locator('#search-results th[aria-sort]')).toHaveCount(0)
    await expect(page.locator('#search-results .sort-indicator')).toHaveCount(0)

    const rows = arrivals.locator('tbody tr')
    await expect(rows).toHaveCount(2)
    // Relevance order with the issue #195 tiebreak: CI100 (11:00, still
    // ahead) before BR113 (revised to 10:24, already arrived — an "Arrived"
    // chip on its flight cell, carousel kept).
    await expect(rows.nth(0).locator('td')).toHaveText(['CI100', 'Hong Kong', 'D1', '01', '11:00'])
    await expect(rows.nth(1).locator('td')).toHaveText(['BR113Arrived', 'Tokyo', 'C1', '05', '10:24'])

    const departures = page.locator('#search-results table.search-table.board-departures')
    await expect(departures.locator('thead th')).toHaveText(['Flight Number', 'Destination', 'Terminal', 'Gate', 'Return Gate'])
    // The same rows as departures (the mock re-tags them): BR113 — already
    // departed at 10:24 — is a result too (issue #195 removed the #160
    // cutoff), after the still-ahead CI100; both keep the Terminal column.
    await expect(departures.locator('tbody tr')).toHaveCount(2)
    await expect(departures.locator('tbody tr td:first-child')).toHaveText(['CI100', 'BR113Departed'])
    await expect(departures.locator('tbody tr td:nth-child(3)')).toHaveText(['T1', 'T1'])
  })
})

// Gate fixture (owner addition 02:15Z). Ingest order: BR100, BR200, BR300,
// CI100, CI200, JX100, JX200, JX300. The gates exercise every rule: numeric
// (C9 < C10), suffix (B1 < B1R, C9 < C9R), and two gateless rows — an empty
// Gate and the TBA placeholder — which must sink to the end in BOTH
// directions. Every row sits inside both mode windows at the frozen 11:00
// (A: 10:20→, D: 11:00→).
const GATE_ROWS = () => {
  const today = getCurrentUTC8Date()
  const base = { ODate: today, RDate: today, CityCode: 'NRT', CityEname: 'Tokyo', CityName: '東京', BNO: 1, Memo: '', StopCode: '05', PlaneNo: 'A321neo' }
  const t = (mm) => `11:${mm}:00`
  return [
    { ...base, ACode: 'BR', AName: 'EVA Air', FlightNo: '100', Gate: 'C10', OTime: t('10'), RTime: t('10'), flightCode: 'BR100' },
    { ...base, ACode: 'BR', AName: 'EVA Air', FlightNo: '200', Gate: 'C9', OTime: t('15'), RTime: t('15'), flightCode: 'BR200' },
    { ...base, ACode: 'BR', AName: 'EVA Air', FlightNo: '300', Gate: 'C9R', OTime: t('20'), RTime: t('20'), flightCode: 'BR300' },
    { ...base, ACode: 'CI', AName: 'China Airlines', FlightNo: '100', Gate: 'D2', OTime: t('25'), RTime: t('25'), flightCode: 'CI100' },
    { ...base, ACode: 'CI', AName: 'China Airlines', FlightNo: '200', Gate: 'B1R', OTime: t('30'), RTime: t('30'), flightCode: 'CI200' },
    { ...base, ACode: 'JX', AName: 'STARLUX Airlines', FlightNo: '100', Gate: 'B1', OTime: t('35'), RTime: t('35'), flightCode: 'JX100' },
    { ...base, ACode: 'JX', AName: 'STARLUX Airlines', FlightNo: '200', Gate: '', OTime: t('40'), RTime: t('40'), flightCode: 'JX200' },
    { ...base, ACode: 'JX', AName: 'STARLUX Airlines', FlightNo: '300', Gate: 'TBA', OTime: t('45'), RTime: t('45'), flightCode: 'JX300' },
  ]
}
const GATE_INGEST = ['BR100', 'BR200', 'BR300', 'CI100', 'CI200', 'JX100', 'JX200', 'JX300']
const GATE_ASC = ['JX100', 'CI200', 'BR200', 'BR300', 'BR100', 'CI100', 'JX200', 'JX300']
const GATE_DESC = ['CI100', 'BR100', 'BR300', 'BR200', 'CI200', 'JX100', 'JX200', 'JX300']

// Arrivals: Gate is column 3 (departures keeps it in column 4 — see gatesD).
const gateCells = (page) => board(page).locator('tbody tr td:nth-child(3)')

test.describe('Board gate sort — both boards (issue #182, owner addition 02:15Z)', () => {
  test.use({ locale: 'en-US' })

  test.beforeEach(async ({ page }) => {
    await blockGoogleAnalytics(page)
    await setupMockApiRoute(page, GATE_ROWS())
    await page.clock.setFixedTime(fixedAtUtc8(11, 0))
  })

  test('arrivals: Gate header click → letter → number → suffix ascending with gateless rows last; second click → descending with gateless rows STILL last', async ({ page }) => {
    await gotoBoard(page)
    await expect(flightNumbers(page)).toHaveText(GATE_INGEST)
    await expect(thFor(page, 'gate')).not.toHaveAttribute('aria-sort', /.+/)

    await thFor(page, 'gate').locator('button').click()
    await expect(flightNumbers(page)).toHaveText(GATE_ASC)
    await expect(gateCells(page)).toHaveText(['B1', 'B1R', 'C9', 'C9R', 'C10', 'D2', '', 'TBA'])
    await expect(thFor(page, 'gate')).toHaveAttribute('aria-sort', 'ascending')
    await expect(thFor(page, 'gate').locator('.sort-indicator')).toHaveText('▲')
    await expect(thFor(page, 'flight')).not.toHaveAttribute('aria-sort', /.+/)
    await expect(thFor(page, 'time')).not.toHaveAttribute('aria-sort', /.+/)
    await expect(board(page).locator('.sort-indicator')).toHaveCount(1)
    // animate:false path — no pop-up replay on the sorted re-render.
    await page.waitForTimeout(150)
    await expect(board(page)).not.toHaveClass(/table-pop-up/)

    await thFor(page, 'gate').locator('button').click()
    await expect(flightNumbers(page)).toHaveText(GATE_DESC)
    await expect(gateCells(page)).toHaveText(['D2', 'C10', 'C9R', 'C9', 'B1R', 'B1', '', 'TBA'])
    await expect(thFor(page, 'gate')).toHaveAttribute('aria-sort', 'descending')
    await expect(thFor(page, 'gate').locator('.sort-indicator')).toHaveText('▼')

    expect(await sortCookie(page)).toBe('A=gate-desc;D=flight-asc')
  })

  test('gate sort survives a reload; a seeded A=gate-asc cookie starts the board in gate order', async ({ page }) => {
    await gotoBoard(page)
    await thFor(page, 'gate').locator('button').click()
    await expect(flightNumbers(page)).toHaveText(GATE_ASC)

    await page.reload()
    await page.waitForSelector('#output table tbody tr', { timeout: 15000 })
    await expect(flightNumbers(page)).toHaveText(GATE_ASC)
    await expect(thFor(page, 'gate')).toHaveAttribute('aria-sort', 'ascending')

    // The owner's example cookie round-trips through the parser on a cold load too.
    const fresh = await page.context().newPage()
    await blockGoogleAnalytics(fresh)
    await setupMockApiRoute(fresh, GATE_ROWS())
    await fresh.clock.setFixedTime(fixedAtUtc8(11, 0))
    await seedSortCookie(fresh, 'A=gate-asc;D=flight-asc')
    await gotoBoard(fresh)
    await expect(flightNumbers(fresh)).toHaveText(GATE_ASC)
    await expect(thFor(fresh, 'gate')).toHaveAttribute('aria-sort', 'ascending')
  })

  test('departures: the Gate header toggles there too, Gate stays column 4, and each board remembers its own gate sort', async ({ page }) => {
    test.slow() // two mode toggles, each a fetch cycle, inside the default 10 s budget
    await gotoBoard(page)
    await toggleMode(page, 'board-departures')

    await expect(board(page).locator('thead th')).toHaveText(['Flight Number▲', 'Destination', 'Terminal', 'Gate', 'Return Gate'])
    await expect(flightNumbers(page)).toHaveText(GATE_INGEST)
    await expect(board(page).locator('tbody tr td:nth-child(3)')).toHaveText(Array(8).fill('T1')) // Terminal still column 3
    const gatesD = board(page).locator('tbody tr td:nth-child(4)')

    await thFor(page, 'gate').locator('button').click()
    await expect(flightNumbers(page)).toHaveText(GATE_ASC)
    await expect(gatesD).toHaveText(['B1', 'B1R', 'C9', 'C9R', 'C10', 'D2', '', 'TBA'])
    await expect(thFor(page, 'gate')).toHaveAttribute('aria-sort', 'ascending')
    expect(await sortCookie(page)).toBe('A=flight-asc;D=gate-asc')

    // Back to arrivals: still at its default; the D choice did not leak.
    await toggleMode(page, 'board-arrivals')
    await expect(flightNumbers(page)).toHaveText(GATE_INGEST)
    await expect(thFor(page, 'flight')).toHaveAttribute('aria-sort', 'ascending')

    // Gate → time switch on arrivals keeps D's gate choice in the cookie.
    await thFor(page, 'time').locator('button').click()
    expect(await sortCookie(page)).toBe('A=time-asc;D=gate-asc')
  })
})

test.describe('Arrivals time header is translated (issue #182 §4, owner 02:51Z)', () => {
  test.use({ locale: 'en-US' })

  test.beforeEach(async ({ page }) => {
    await blockGoogleAnalytics(page)
    await setupMockApiRoute(page, ARRIVALS())
    await page.clock.setFixedTime(fixedAtUtc8(11, 0))
  })

  test('zh 抵達 on the board and in the arrivals search table (plain th, same word)', async ({ page }) => {
    test.slow() // a language switch (fetch cycle) plus the lazy departures search store fetch
    await gotoBoard(page)
    const lastHeader = board(page).locator('thead th').last()
    await expect(lastHeader).toHaveText(ARRIVAL_HEADER)

    await page.click('[data-lang="zh"]')
    await page.waitForSelector('[data-lang="zh"].active', { timeout: 8000 })
    await expect(lastHeader).toHaveText('抵達')
    await expect(board(page).locator('thead th button[data-sort-key="time"]')).toHaveText('抵達')
    await expect(page.locator('#output')).not.toContainText(/\bATA\b/)

    await page.click('#search-toggle')
    await page.waitForSelector('#search-bar:not([hidden])', { timeout: 8000 })
    await page.fill('#search-input', '113')
    await page.waitForSelector('#search-results table.search-table.board-arrivals', { timeout: 8000 })
    await expect(page.locator('#search-results table.search-table.board-arrivals thead th').last()).toHaveText('抵達')
    await expect(page.locator('#search-results th button')).toHaveCount(0)
    await expect(page.locator('#search-results')).not.toContainText(/\bATA\b/)
  })

  test('ja 到着 at <=768px uses the short variant, which is the same word (Flight switches to its short form alongside)', async ({ page }) => {
    // Header variant is chosen at render time by isSmallScreen(); the language
    // switch re-renders the board, so no reload is needed.
    await page.setViewportSize({ width: 375, height: 800 })
    await gotoBoard(page)
    await expect(board(page).locator('thead th').last()).toHaveText(ARRIVAL_HEADER)
    await expect(board(page).locator('thead th').first()).toHaveText('Flt. No▲')

    await page.click('[data-lang="jp"]')
    await page.waitForSelector('[data-lang="jp"].active', { timeout: 8000 })
    await expect(board(page).locator('thead th').first()).toHaveText('番号▲') // FlightNumberShort — the short variant is in play
    await expect(board(page).locator('thead th').last()).toHaveText('到着')
    await expect(board(page).locator('thead th button[data-sort-key="time"]')).toHaveText('到着')
    await expect(page.locator('#output')).not.toContainText(/\bATA\b/)
  })
})

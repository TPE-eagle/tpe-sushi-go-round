// Issue #189 — looser quick-dial matching and a search that explains itself.
// Issue #195 — the #160 cutoff is gone: a flight that already arrived or
// departed today stays a normal result row (carousel / return gate and all),
// marked with an 已抵達 / 已出發 chip and ordered after the matches still
// ahead; the "already went" notes are gone.
//
// The matching rules are unit-tested (src/test/search.test.js) and the render
// path is driven through the real app in jsdom (src/test/search-render.test.js).
// This spec repeats the user-facing scenarios in a real browser: an arrived
// number is a row with its carousel, a departed number is a row with its
// return gate (searched from Arrivals mode, so the row rides on the lazy
// departures store), numbers CONTAINING the query appear only while no prefix
// match exists, a codeshare number finds the operating flight, and the
// no-match line suggests another form.
import { test, expect } from '@playwright/test'
import { setupODateAwareMockRoute, blockGoogleAnalytics, fixedAtUtc8 } from './test-helpers.js'

function utc8Date(offsetDays = 0) {
  return new Date(Date.now() + 8 * 3600 * 1000 + offsetDays * 86400 * 1000)
    .toISOString().slice(0, 10).replace(/-/g, '/')
}

// Clock is frozen at 22:00 UTC+8 — every "already went" row below is well
// past it — and it is past the 16:00 next-day gate (issue #142): opening
// search also loads tomorrow's store.
//
// `visible23x` adds a 23x arrival that has NOT gone yet, for the "a prefix
// match is still ahead → it comes first" case.
function makeRows({ visible23x = false } = {}) {
  const row = (over) => ({
    ACode: 'BR', FlightNo: '100', Gate: 'C1', OTime: '12:00:00',
    CityCode: 'NRT', CityEname: 'Tokyo', CityName: '東京', BNO: 2, Memo: '',
    PlaneNo: 'B777-300ER', ...over,
  })
  return (dateStr, state) => {
    if (dateStr === utc8Date(0)) {
      if (state === 'A') {
        return [
          row({ FlightNo: '100', OTime: '23:30:00', StopCode: '05' }), // still ahead — keeps the board non-empty
          row({ FlightNo: '227', OTime: '09:00:00', StopCode: '03' }), // arrived
          row({ FlightNo: '238', OTime: '08:00:00' }), // both 23x arrivals already went
          row({ FlightNo: '231', OTime: '10:00:00' }),
          // BR190's return leg: same airline / city / day / aircraft family,
          // |ΔFlightNo| = 1, gap 510 min inside NRT's plausible window.
          row({ FlightNo: '191', OTime: '15:30:00', Gate: 'C8', StopCode: '04' }),
          row({ FlightNo: '777', OTime: '09:30:00', Memo: '取消' }), // cancelled, past the window start
          ...(visible23x ? [row({ FlightNo: '239', OTime: '23:45:00' })] : []),
        ]
      }
      return [
        row({ FlightNo: '190', OTime: '07:00:00' }), // departed
        // The live `sharing` shape (PR #191's probe, 2026-12-12).
        row({
          FlightNo: '28', OTime: '23:30:00',
          sharing: [
            { ACode: 'TG', AName: '泰國航空', FlightNo: '6254', flightCode: 'TG6254', check: false },
            { ACode: 'AV', AName: '哥倫比亞', FlightNo: '4507', flightCode: 'AV4507', check: false },
          ],
        }),
        row({ ACode: 'CI', FlightNo: '123', OTime: '23:55:00' }),
        row({ ACode: 'JX', FlightNo: '523', OTime: '23:40:00' }),
        row({ ACode: 'CI', FlightNo: '119', OTime: '23:50:00' }), // contains 19 / 11
      ]
    }
    if (dateStr === utc8Date(1)) {
      return state === 'A'
        ? [row({ FlightNo: '227', OTime: '09:30:00' })]
        : [row({ FlightNo: '190', OTime: '07:30:00' })]
    }
    return []
  }
}

test.describe('Loose quick-dial search (issue #189, rows kept per #195)', () => {
  // The assertions expect the zh copy (the issue's own wording).
  test.use({ locale: 'zh-TW' })

  test.beforeEach(async ({ page }) => {
    blockGoogleAnalytics(page)
  })

  // On localhost the board is full-day (the time-filter skip), so the board
  // table is up regardless of the frozen clock's window.
  async function bootToBoard(page, rowsFor = makeRows()) {
    await setupODateAwareMockRoute(page, rowsFor)
    await page.clock.setFixedTime(fixedAtUtc8(22, 0))
    await page.goto('/')
    await page.waitForSelector('#output table tbody tr', { timeout: 15000 })
  }

  async function openSearch(page) {
    await page.click('#search-toggle')
    await page.waitForSelector('#search-bar:not([hidden])', { timeout: 8000 })
  }

  async function boot(page, rowsFor) {
    await bootToBoard(page, rowsFor)
    await openSearch(page)
  }

  const note = (page) => page.locator('#search-results .search-note')
  const emptyLine = (page) => page.locator('#search-results .search-empty:not(:has(#search-show-all))')
  const rows = (page) => page.locator('#search-results table tbody tr')

  test('a number that already arrived is a row — 已抵達 chip, carousel kept — ahead of tomorrow\'s flight, no note', async ({ page }) => {
    await boot(page)
    await page.fill('#search-input', '227')

    await expect(note(page)).toHaveCount(0)
    await expect(emptyLine(page)).toHaveCount(0)
    await expect(rows(page)).toHaveCount(2)
    const arrived = rows(page).nth(0)
    await expect(arrived).toContainText('BR227')
    await expect(arrived.locator('.status-chip')).toHaveText(['已抵達'])
    await expect(arrived).not.toContainText('明日')
    // The carousel is the reason search exists — shown, not blanked or muted.
    await expect(arrived.locator('td').nth(3)).toHaveText('03')
    await expect(arrived).not.toHaveClass(/row-cancelled/)
    await expect(rows(page).nth(1)).toContainText('BR227')
    await expect(rows(page).nth(1).locator('.status-chip')).toHaveText(['明日'])
  })

  test('"190", "br 190" and "BR-190" are one search; the departed number is a row with the 已出發 chip', async ({ page }) => {
    await boot(page)
    for (const query of ['190', 'br 190', 'BR-190']) {
      await page.fill('#search-input', query)
      await expect(note(page)).toHaveCount(0)
      await expect(rows(page)).toHaveCount(2)
      await expect(rows(page).nth(0)).toContainText('BR190')
      await expect(rows(page).nth(0).locator('.status-chip')).toHaveText(['已出發'])
      await expect(rows(page).nth(1)).toContainText('BR190')
      await expect(rows(page).nth(1).locator('.status-chip')).toHaveText(['明日'])
    }
  })

  test('a departed flight searched in Arrivals mode shows its return gate', async ({ page }) => {
    // Boot is arrivals mode: the departures row rides on the lazy departures
    // store (fetchSearchDepartures), and its return gate pairs against the
    // arrivals store that is already on screen — no new pairing logic.
    await boot(page)
    await page.fill('#search-input', '190')

    const departed = page.locator('#search-results table.search-table.board-departures tbody tr').nth(0)
    await expect(departed).toContainText('BR190')
    await expect(departed.locator('.status-chip')).toHaveText(['已出發'])
    await expect(departed.locator('.return-gate-cell')).toContainText('BR191')
    await expect(departed.locator('.return-gate-cell')).toContainText('C8')
    // Tomorrow's BR190 has no return leg in the fixture: blank, as on the board.
    const tomorrow = page.locator('#search-results table.search-table.board-departures tbody tr').nth(1)
    await expect(tomorrow.locator('.status-chip')).toHaveText(['明日'])
    await expect(tomorrow.locator('.return-gate-cell')).toHaveCount(0)
  })

  test('an arrived flight searched in Departures mode shows its carousel', async ({ page }) => {
    await bootToBoard(page)
    await page.click('#flight-mode-toggle')
    await page.waitForSelector('#output table.board-departures tbody tr', { timeout: 15000 })
    await openSearch(page)
    await page.fill('#search-input', '227')

    // In departures mode the arrivals search store is fed by the return-leg
    // pairing fetch (fetchReturnLegArrivals), so the arrived row is there.
    const arrivals = page.locator('#search-results table.search-table.board-arrivals tbody tr')
    await expect(arrivals).toHaveCount(2)
    await expect(arrivals.nth(0)).toContainText('BR227')
    await expect(arrivals.nth(0).locator('.status-chip')).toHaveText(['已抵達'])
    await expect(arrivals.nth(0).locator('td').nth(3)).toHaveText('03')
    await expect(arrivals.nth(1).locator('.status-chip')).toHaveText(['明日'])
    await expect(note(page)).toHaveCount(0)
  })

  test('a 23x still ahead comes first, instant on keystroke; the arrived 23x follow and the contains rows stay out', async ({ page }) => {
    await boot(page, makeRows({ visible23x: true }))
    // No Enter, no submit — every keystroke re-renders (issue #130 rule kept):
    // "2" alone already has a result, and the second keystroke narrows it.
    await page.focus('#search-input')
    await page.keyboard.type('2')
    // "2" alone is a prefix hit for today's BR28, BR227 / BR231 / BR238 /
    // BR239 and tomorrow's BR227 — arrived rows included (issue #195).
    await expect(rows(page)).toHaveCount(6)
    await page.keyboard.type('3')

    // BR239 (23:45) is still ahead; BR231 / BR238 already arrived.
    await expect(rows(page)).toHaveCount(3)
    await expect(rows(page).nth(0)).toContainText('BR239')
    await expect(rows(page).nth(0).locator('.status-chip')).toHaveCount(0)
    await expect(rows(page).nth(1)).toContainText('BR231')
    await expect(rows(page).nth(1).locator('.status-chip')).toHaveText(['已抵達'])
    await expect(rows(page).nth(2)).toContainText('BR238')
    await expect(rows(page).nth(2).locator('.status-chip')).toHaveText(['已抵達'])
    // A prefix match exists, arrived or not: CI123 / JX523 are not listed.
    await expect(page.locator('#search-results')).not.toContainText('CI123')
    await expect(page.locator('#search-results')).not.toContainText('JX523')
    await expect(note(page)).toHaveCount(0)
  })

  test('with every 23x already arrived they are still the answer — no contains rows, no note', async ({ page }) => {
    await boot(page)
    await page.fill('#search-input', '23')

    await expect(rows(page)).toHaveCount(2)
    await expect(rows(page).nth(0)).toContainText('BR231')
    await expect(rows(page).nth(1)).toContainText('BR238')
    await expect(page.locator('#search-results')).not.toContainText('CI123')
    await expect(page.locator('#search-results')).not.toContainText('JX523')
    await expect(note(page)).toHaveCount(0)
    await expect(emptyLine(page)).toHaveCount(0)
  })

  test('one mode per query: a prefix hit in tomorrow\'s store keeps today\'s contains rows out', async ({ page }) => {
    await boot(page)
    // "19": today's BR190 departed and BR191 arrived, tomorrow's BR190 is a
    // direct match — so CI119 (which merely contains 19) stays out.
    await page.fill('#search-input', '19')
    await expect(rows(page)).toHaveCount(3)
    await expect(rows(page).nth(0)).toContainText('BR191')
    await expect(rows(page).nth(0).locator('.status-chip')).toHaveText(['已抵達'])
    await expect(rows(page).nth(1)).toContainText('BR190')
    await expect(rows(page).nth(2)).toContainText('BR190')
    await expect(rows(page).nth(2).locator('.status-chip')).toHaveText(['明日'])
    await expect(page.locator('#search-results')).not.toContainText('CI119')

    // No direct match in either store: the contains rows come from both days.
    await page.fill('#search-input', '11')
    await expect(note(page)).toHaveCount(0)
    await expect(rows(page)).toHaveCount(1)
    await expect(rows(page).first()).toContainText('CI119')
  })

  test('a codeshare number finds the operating flight and the row says which number matched', async ({ page }) => {
    await boot(page)

    await page.fill('#search-input', '6254')
    await expect(rows(page)).toHaveCount(1)
    await expect(rows(page).first()).toContainText('BR28')
    await expect(page.locator('#search-results .codeshare-note')).toHaveText('共掛 TG6254')

    // Found through its own number: no note needed.
    await page.fill('#search-input', '28')
    await expect(rows(page)).toHaveCount(1)
    await expect(rows(page).first()).toContainText('BR28')
    await expect(page.locator('#search-results .codeshare-note')).toHaveCount(0)

    // "507" only sits inside AV4507 — it needs the contains widening.
    await page.fill('#search-input', '507')
    await expect(rows(page)).toHaveCount(1)
    await expect(rows(page).first()).toContainText('BR28')
    await expect(page.locator('#search-results .codeshare-note')).toHaveText('共掛 AV4507')
  })

  test('a cancelled number past the window start is "cancelled", not a blank row and not "no such flight"', async ({ page }) => {
    await boot(page)
    await page.fill('#search-input', '777')

    await expect(emptyLine(page)).toHaveText('班號 777 開頭的班機今天已取消。')
    await expect(note(page)).toHaveCount(0)
    await expect(rows(page)).toHaveCount(0)
  })

  test('a number that never operated: the usual copy plus a nudge; the bar stays open while typing', async ({ page }) => {
    await boot(page)
    await page.fill('#search-input', '999')

    await expect(emptyLine(page)).toHaveText('今明兩日皆無此航班。可換個寫法再試，例如只打數字。')
    await expect(rows(page)).toHaveCount(0)
    // Typing is not a refresh (issue #166): a 0-match state never closes the bar.
    await expect(page.locator('#search-bar')).toBeVisible()
    const session = await page.evaluate(() => sessionStorage.getItem('tpe_flight_search'))
    expect(JSON.parse(session)).toEqual({ open: true, q: '999' })
  })

  test('with an airline pin: the pinned airline\'s arrived rows show; another airline\'s match stays behind "show all"', async ({ page }) => {
    await bootToBoard(page)
    await page.click('a[data-airline="BR"]')
    await page.waitForSelector('#output table tbody tr')
    await openSearch(page)

    // BR's own 23x rows are on screen, arrived or not; CI123 / JX523 are
    // another airline AND mere contains rows — out either way.
    await page.fill('#search-input', '23')
    await expect(page.locator('#search-show-all')).toHaveCount(0)
    await expect(rows(page)).toHaveCount(2)
    await expect(rows(page).nth(0)).toContainText('BR231')
    await expect(rows(page).nth(0).locator('.status-chip')).toHaveText(['已抵達'])
    await expect(rows(page).nth(1)).toContainText('BR238')
    await expect(page.locator('#search-results')).not.toContainText('CI123')

    // "123": BR has no 123, CI does — the pin hint offers the reveal.
    await page.fill('#search-input', '123')
    await expect(page.locator('#search-show-all')).toBeVisible()
    await expect(rows(page)).toHaveCount(0)
    await page.click('#search-show-all')
    await expect(rows(page)).toHaveCount(1)
    await expect(rows(page).nth(0)).toContainText('CI123')
  })
})

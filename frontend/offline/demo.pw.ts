import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, test as base, type Page } from '@playwright/test'

const BUILT = 'dist-offline/DataPilot-Demo.html'
const NORMAL = 'http://127.0.0.1:4179/app?copilot=fixture&still'
const WORKSPACES = [
  ['overview', 'Executive overview'], ['forecasting', 'Forecasting Lab'], ['copilot', 'AI Copilot'], ['engineering', 'Data Engineering Studio'],
  ['quality', 'Data Quality Center'], ['monitoring', 'System Monitoring'], ['catalog', 'Data Catalog'],
] as const
const NAV = { overview: 'Executive overview', forecasting: 'Forecasting Lab', copilot: 'AI Copilot', engineering: 'Engineering', quality: 'Quality Center', monitoring: 'Monitoring', catalog: 'Catalog' }

// The file is opened alone, from a folder like a real download, with the network off. Any request, exception or console
// error fails the test. Firefox reports neither file:// requests nor blocked images to Playwright, so the page itself also
// reports what its security policy blocked, and its resource timing is read at the end. A blocked local image still goes
// unseen in Firefox; Chromium and WebKit catch it.
const test = base.extend<{ demo: string; guard: void }, { folder: string }>({
  folder: [async ({ browserName }, provide) => {
    const dir = mkdtempSync(join(tmpdir(), `DataPilot demo (1) ${browserName} `))
    copyFileSync(BUILT, join(dir, 'DataPilot-Demo.html'))
    expect(readdirSync(dir)).toEqual(['DataPilot-Demo.html'])
    await provide(dir)
    rmSync(dir, { recursive: true })
  }, { scope: 'worker' }],
  demo: async ({ folder }, provide) => provide(pathToFileURL(join(folder, 'DataPilot-Demo.html')).href),
  guard: [async ({ page, context }, provide) => {
    const problems: string[] = []
    await context.setOffline(true)
    await context.addInitScript(() => document.addEventListener('securitypolicyviolation', (e) => console.error(`blocked ${e.blockedURI}`)))
    page.on('request', (r) => { if (!/^(data|blob):/.test(r.url()) && !(r.isNavigationRequest() && r.url().startsWith('file:'))) problems.push(`request ${r.url()}`) })
    page.on('pageerror', (e) => problems.push(`exception ${e.message}`))
    page.on('console', (m) => { if (['error', 'warning'].includes(m.type())) problems.push(`${m.type()} ${m.text()}`) })
    await provide()
    const loaded = await page.evaluate(() => performance.getEntriesByType('resource').map((e) => e.name).filter((n) => !/^(data|blob):/.test(n)))
    expect([...problems, ...loaded.map((n) => `loaded ${n}`)]).toEqual([])
  }, { auto: true }],
})

const title = (page: Page, name: string) => page.getByRole('heading', { level: 1, name })
const open = async (page: Page, demo: string, route: string, extra = '') => {
  await page.goto(`${demo}?app&copilot=fixture${extra}#${route}`)
  await expect(title(page, WORKSPACES.find(([r]) => route.startsWith(r))![1])).toBeVisible()
  await expect(page).toHaveTitle(/ · DataPilot$/) // set once the shell listens for shortcuts, just after the first paint
}
const panel = (page: Page) => page.locator('#evidence')

test('the landing answers a scripted question and leads to every linked workspace', async ({ page, demo }) => {
  await page.goto(demo)
  await expect(title(page, 'See your sales and the data behind key figures')).toBeVisible()
  await expect(page.getByText('Fixture-only demo')).toBeVisible()
  await page.getByRole('button', { name: 'Top categories by GMV' }).first().click()
  await expect(page.getByText('Home furnishings').first()).toBeVisible()
  const targets = await page.getByRole('link').evaluateAll((all) => all.map((a) => a.getAttribute('href')!))
  expect(targets.length).toBeGreaterThan(8)
  for (const href of targets) expect(href).toMatch(/^(#\w+|\?|\?app&copilot=fixture#\w+)$/)
  await page.getByRole('link', { name: 'Open Copilot demo' }).click()
  await expect(title(page, 'AI Copilot')).toBeVisible()
  await page.getByRole('link', { name: 'DataPilot home' }).click()
  await expect(title(page, 'See your sales')).toBeVisible()
  await page.goBack()
  await expect(title(page, 'AI Copilot')).toBeVisible()
})

test('the sidebar reaches all seven workspaces, and refresh and back keep the place', async ({ page, demo }) => {
  await page.goto(demo)
  await page.getByRole('link', { name: 'Open DataPilot' }).click()
  for (const [route, name] of WORKSPACES) {
    await page.locator('#sidebar').getByRole('link', { name: NAV[route] }).click()
    await expect(title(page, name)).toBeVisible()
    await expect(page).toHaveTitle(`${name} · DataPilot`)
  }
  await page.reload()
  await expect(title(page, 'Data Catalog')).toBeVisible()
  await page.goBack()
  await expect(title(page, 'System Monitoring')).toBeVisible()
})

test('overview: ranges, granularity, metric choice, tooltip, table paging and evidence', async ({ page, demo }) => {
  await open(page, demo, 'overview')
  await expect(page.getByText('Synthetic demo data')).toBeVisible()
  const orders = page.getByRole('img', { name: /Bar chart of daily orders placed, 90 periods/ })
  await expect(orders.locator('.recharts-bar-rectangle')).toHaveCount(90)
  await page.locator('label').filter({ hasText: '30 days' }).click()
  await expect(page.getByRole('img', { name: /daily orders placed, 30 periods/ })).toBeVisible()
  await page.locator('label').filter({ hasText: /^Week$/ }).click()
  await expect(page.getByRole('img', { name: /weekly orders placed/ })).toBeVisible()
  await page.getByRole('button', { name: /Average order value: plot/ }).click()
  await expect(page.getByRole('heading', { level: 3, name: /Average order value/ })).toBeVisible()
  const chart = page.getByRole('img', { name: /weekly orders placed/ })
  await chart.scrollIntoViewIfNeeded()
  await chart.hover()
  await expect(page.locator('.recharts-tooltip-wrapper').filter({ hasText: /\d/ }).first()).toBeVisible()
  await page.getByLabel('From').fill('2018-07-01')
  await page.getByLabel('From').press('Enter')
  await expect(page.getByText(/Purchases from Jul 1, 2018/)).toBeVisible()
  const first = page.getByRole('button', { name: /: show evidence$/ }).first()
  const before = await first.getAttribute('aria-label')
  await page.getByRole('button', { name: 'Next', exact: true }).click()
  await expect(first).not.toHaveAttribute('aria-label', before!)
  await first.click()
  await expect(panel(page).getByRole('heading', { level: 2 })).toBeVisible()
  await page.getByRole('button', { name: 'Close evidence panel' }).click()
  await expect(panel(page)).toBeHidden()
})

test('forecasting: model, horizon metric, split, fold and link state', async ({ page, demo }) => {
  await open(page, demo, 'forecasting')
  await page.getByLabel('Model', { exact: true }).selectOption({ label: 'XGBoost' })
  await expect(page.getByRole('table', { name: /XGBoost validation weekly data/ })).toBeAttached()
  await page.locator('label').filter({ hasText: 'WAPE' }).click()
  await expect(page.getByRole('button', { name: /XGBoost, 1 week ahead, WAPE/ })).toBeVisible()
  await page.getByRole('button', { name: /^Fold 5/ }).click()
  await expect(page).toHaveURL(/model=xgboost/)
  await page.reload()
  await expect(page.getByLabel('Model', { exact: true })).toHaveValue('xgboost')
  await page.locator('label').filter({ hasText: 'Exploratory tail' }).click()
  await expect(page.getByRole('region', { name: 'Exploratory tail results' })).toBeVisible()
  await page.getByRole('button', { name: 'Model evidence' }).click()
  await expect(panel(page)).toBeVisible()
})

test('copilot: replays an answer, a refusal and the evidence behind it', async ({ page, demo }) => {
  await open(page, demo, 'copilot')
  await expect(page.locator('#sidebar').getByRole('link', { name: 'AI Copilot' })).toContainText('Fixture')
  const ask = async (q: string) => { await page.getByRole('button', { name: q, exact: true }).first().click(); await page.getByRole('button', { name: 'Ask', exact: true }).click() }
  await ask('Show AOV by day')
  const answer = page.getByRole('article', { name: 'Show AOV by day' })
  await answer.getByRole('button', { name: /^Evidence for/ }).click()
  await panel(page).getByText('Show raw requests').click()
  await expect(panel(page).locator('pre')).toContainText(/SELECT [\s\S]+ FROM gold\.v_daily_kpis/i)
  await expect(panel(page).locator('pre')).toBeVisible()
  await page.getByRole('button', { name: 'Close evidence panel' }).click()
  await expect(panel(page)).toBeHidden()
  await ask('What was profit?')
  await expect(page.getByRole('article', { name: 'What was profit?' })).toContainText('Profit requires cost data outside the reporting views.')
})

test('engineering: run filter, run inspector and pipeline scenarios', async ({ page, demo }) => {
  await open(page, demo, 'engineering')
  await page.getByRole('link', { name: /^Run #1/ }).click()
  await expect(page).toHaveURL(/run=/)
  await expect(page.getByText('Select a pipeline run')).toBeHidden()
  await page.getByLabel('State').selectOption('failed')
  await expect(page.getByRole('link', { name: /^Run #1/ })).toBeHidden()
  await open(page, demo, 'engineering', '&scenario=active_run_held')
  await expect(page.getByRole('button', { name: 'Running 1' })).toBeVisible()
})

test('quality: dimension filter and check inspector', async ({ page, demo }) => {
  await open(page, demo, 'quality')
  await page.getByRole('button', { name: /^Uniqueness 9/ }).click()
  await expect(page).toHaveURL(/dimension=/)
  const checks = page.getByRole('region', { name: 'Checks', exact: true })
  await expect(checks.getByText('Showing 1–9 of 9 checks.')).toBeVisible()
  const items = checks.getByRole('list', { name: 'Quality checks' }).getByRole('link')
  await expect(items).toHaveCount(9)
  const inspector = page.getByRole('region', { name: 'Check inspector' })
  for (const i of [0, 4]) {
    await items.nth(i).click()
    await expect(items.nth(i)).toContainText(await inspector.getByRole('heading', { level: 2 }).first().innerText())
    await expect(items.nth(i)).toHaveAttribute('aria-current')
  }
  await page.locator('label').filter({ hasText: 'Models & Reconciliation' }).click()
  await expect(page.getByRole('radio', { name: 'Models & Reconciliation' })).toBeChecked()
})

test('monitoring: evidence and links to the other workspaces', async ({ page, demo }) => {
  await open(page, demo, 'monitoring')
  await page.getByRole('button', { name: 'Inspect evidence for Database' }).click()
  await expect(panel(page)).toBeVisible()
  await page.getByRole('link', { name: 'Passed 59' }).click()
  await expect(title(page, 'Data Quality Center')).toBeVisible()
})

test('catalog: search, object details and lineage', async ({ page, demo }) => {
  await open(page, demo, 'catalog')
  await page.getByRole('searchbox', { name: 'Search' }).fill('daily_kpis')
  await expect(page.getByRole('list', { name: 'Catalog objects' }).getByRole('listitem')).toHaveCount(2)
  await page.getByRole('link', { name: /^daily_kpis/ }).click()
  const upstream = page.getByRole('region', { name: /upstream|reads from|built from/i })
  const neighbour = upstream.getByRole('link').first()
  const url = page.url()
  await neighbour.click()
  await expect(page).not.toHaveURL(url)
  await page.goBack()
  await expect(page).toHaveURL(url)
})

test('loading, empty, degraded and error states', async ({ page, demo }) => {
  await open(page, demo, 'overview', '&scenario=slow')
  await expect(page.locator('main [aria-busy=true]').first()).toBeVisible()
  await open(page, demo, 'overview', '&scenario=empty')
  await expect(page.locator('main')).toContainText(/No orders were placed|no data/i)
  await open(page, demo, 'monitoring', '&scenario=degraded')
  await expect(page.locator('main')).toContainText(/degraded/i)
  await open(page, demo, 'catalog', '&scenario=error')
  await expect(page.locator('main').getByRole('button', { name: /retry|try again/i }).first()).toBeVisible()
})

test('the theme switches and survives a refresh', async ({ page, demo }) => {
  await open(page, demo, 'overview')
  const html = page.locator('html')
  await expect(html).toHaveAttribute('data-theme', 'light')
  const light = await page.evaluate(() => getComputedStyle(document.documentElement).backgroundColor)
  await page.getByRole('button', { name: 'Switch to dark theme' }).click()
  await expect(html).toHaveAttribute('data-theme', 'dark')
  expect(await page.evaluate(() => getComputedStyle(document.documentElement).backgroundColor)).not.toBe(light)
  await page.reload()
  await expect(html).toHaveAttribute('data-theme', 'dark')
})

test('keyboard: command menu, workspace change and focus', async ({ page, demo }) => {
  await open(page, demo, 'overview')
  await page.keyboard.press('Control+k')
  await expect(page.getByRole('combobox', { name: 'Search commands and workspaces' })).toBeFocused()
  await page.keyboard.type('catalog')
  await page.keyboard.press('Enter')
  await expect(title(page, 'Data Catalog')).toBeVisible()
  await expect(page.locator('#main')).toBeFocused()
})

test('about: disclosures, states, licences and project links', async ({ page, demo }) => {
  await open(page, demo, 'overview')
  const opener = page.getByRole('button', { name: 'About this demo' })
  await opener.focus() // by keyboard: Safari does not focus a clicked button, so there would be nothing to restore
  await page.keyboard.press('Enter')
  const about = page.getByRole('dialog', { name: 'About this demo' })
  for (const part of ['Synthetic data', 'Recorded Copilot responses', 'Precomputed forecasts', 'Simulated operations', 'The full system']) await expect(about.getByText(part, { exact: true })).toBeVisible()
  await expect(about.getByRole('link', { name: 'Source on GitHub' })).toHaveAttribute('href', 'https://github.com/cyrilibr/DataPilot-public')
  await expect(about.getByRole('link', { name: 'Install the full system' })).toHaveAttribute('href', 'https://github.com/cyrilibr/DataPilot-public/blob/main/docs/INSTALL.md')
  await about.getByText('Licences and credits').click()
  for (const text of ['SnowZucc', 'SIL OPEN FONT LICENSE', '## react-dom', '## recharts', '## motion', 'Tailwind Labs']) await expect(about.locator('pre')).toContainText(text)
  await page.keyboard.press('Escape')
  await expect(about).toBeHidden()
  await expect(opener).toBeFocused()
  await opener.click()
  await about.getByRole('link', { name: 'Degraded' }).click()
  await expect(title(page, 'System Monitoring')).toBeVisible()
  await expect(page.locator('main')).toContainText(/degraded/i)
  // The state stays on across workspaces, so the sidebar says so and offers the way out.
  await page.locator('#sidebar').getByRole('link', { name: 'Engineering' }).click()
  await page.locator('#sidebar').getByRole('link', { name: 'Leave the simulated state' }).click()
  await expect(title(page, 'Executive overview')).toBeVisible()
  await expect(page.getByText('Leave the simulated state')).toHaveCount(0)
})

test('the embedded font is the one drawn', async ({ page, demo }) => {
  await page.goto(demo)
  await expect.poll(() => page.evaluate(() => [...document.fonts].some((f) => f.family.includes('Instrument Sans') && f.status === 'loaded'))).toBe(true)
})

test.describe('at 390x844', () => {
  test.use({ viewport: { width: 390, height: 844 } })

  test('landing, drawer navigation and evidence sheet, without sideways scrolling', async ({ page, demo }) => {
    const fits = () => expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
    await page.goto(demo)
    await expect(title(page, 'See your sales')).toBeVisible()
    await fits()
    await page.getByRole('contentinfo').getByRole('button', { name: 'About this demo' }).click()
    await expect(page.getByRole('dialog', { name: 'About this demo' })).toBeInViewport()
    await page.keyboard.press('Escape')
    await page.getByRole('link', { name: 'Open DataPilot' }).click()
    // Overview is already open, so it comes last: choosing the current workspace leaves the drawer open, as in the standard build.
    for (const [route, name] of [...WORKSPACES.slice(1), WORKSPACES[0]]) {
      await page.getByRole('button', { name: 'Open menu' }).click()
      await page.locator('#sidebar').getByRole('link', { name: NAV[route] }).click()
      await expect(title(page, name)).toBeVisible()
      await expect(page.locator('#sidebar')).toHaveAttribute('inert')
      await fits()
    }
    await page.getByRole('button', { name: 'Open menu' }).click()
    await page.locator('#sidebar').getByRole('button', { name: 'About this demo' }).click()
    await page.keyboard.press('Escape')
    await expect(page.locator('#sidebar')).not.toHaveAttribute('inert')
    await page.locator('#sidebar').getByRole('link', { name: 'Monitoring' }).click()
    await page.getByRole('button', { name: 'Inspect evidence for Database' }).click()
    await expect(page.getByRole('dialog')).toBeVisible()
    await page.getByRole('button', { name: 'Close evidence panel' }).click()
    await expect(page.getByRole('dialog')).toBeHidden()
  })
})

// Same browser, same query, frozen animations: the workspace must read the same, and in Chromium look the same.
for (const [route, name] of WORKSPACES) {
  test(`parity with the standard build: ${route}`, async ({ page, demo, browser, browserName }) => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
    const normal = await context.newPage()
    await normal.goto(`${NORMAL}#${route}`)
    await open(page, demo, route, '&still')
    const settled = async (p: Page) => {
      await expect(title(p, name)).toBeVisible()
      await expect(p.locator('main [aria-busy=true], main [role=status][aria-label^=Loading]')).toHaveCount(0)
      await p.evaluate(() => document.fonts.ready)
      let last = ''
      await expect.poll(async () => { const now = await p.locator('main').innerText(); const same = now === last; last = now; return same }).toBe(true)
      return last
    }
    const [a, b] = await Promise.all([settled(page), settled(normal)])
    expect(a.length).toBeGreaterThan(200)
    expect(a).toBe(b)
    if (browserName === 'chromium') expect((await page.locator('main').screenshot()).equals(await normal.locator('main').screenshot())).toBe(true)
    await context.close()
  })
}

test('the file holds no local path and no reference to a companion file', async () => {
  const html = readFileSync(BUILT, 'utf8')
  // Counted, not matched with toContain: a failure would print the whole file.
  const found = (pattern: RegExp) => [...html.matchAll(pattern)].map((m) => m[0].slice(0, 80))
  expect(found(/([A-Z]:[\\/]+Users|\/home|\/Users)[\\/]+\w+/g)).toEqual([])
  for (const home of [homedir(), homedir().replaceAll('\\', '/')]) expect(html.includes(home)).toBe(false)
  expect(html.includes('\r')).toBe(false)
  expect(found(/<(script|link|img)[^>]*\s(src|href)="(?!data:)[^"]*/g)).toEqual([])
  expect(html.includes('sourceMappingURL')).toBe(false)
})

// DATAPILOT_SHOTS=<folder> saves the review screenshots (Chromium only).
const shots = process.env.DATAPILOT_SHOTS
for (const [size, viewport] of [['desktop', { width: 1440, height: 900 }], ['mobile', { width: 390, height: 844 }]] as const) {
  test(`screenshots: ${size}`, async ({ page, demo, browserName }) => {
    test.skip(!shots || browserName !== 'chromium', 'set DATAPILOT_SHOTS and use Chromium')
    if (!existsSync(shots!)) mkdirSync(shots!, { recursive: true })
    await page.setViewportSize(viewport)
    const save = async (name: string) => { await page.evaluate(() => document.fonts.ready); await page.waitForTimeout(800); await page.screenshot({ path: join(shots!, `${size}-${name}.png`) }) }
    await page.goto(`${demo}?still`); await save('landing')
    for (const [route] of WORKSPACES) {
      await open(page, demo, route, '&still')
      if (route === 'copilot') {
        await page.getByRole('button', { name: 'Top 2 categories by GMV', exact: true }).first().click()
        await page.getByRole('button', { name: 'Ask', exact: true }).click()
        await page.getByRole('article', { name: 'Top 2 categories by GMV' }).getByRole('button', { name: /^Evidence for/ }).scrollIntoViewIfNeeded()
      }
      if (route === 'catalog') await page.getByRole('link', { name: /^daily_kpis gold/ }).click()
      await save(route)
    }
    await open(page, demo, 'overview', '&still&theme=dark'); await save('overview-dark')
    if (size === 'mobile') await page.getByRole('button', { name: 'Open menu' }).click()
    await page.getByRole('button', { name: 'About this demo' }).click(); await save('about-dark')
  })
}

import { LazyMotion } from 'motion/react'
import { act, cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { addDays } from '../lib/dates'
import { formatBRLWhole, formatInt } from '../lib/format'
import { categories, summaryMetrics } from '../mock/data'
import { labFixture } from '../mock/lab'
import Landing from './Landing'
import { announce } from './Answer'
import { answer, END, MODEL, series, START_90, SUGGESTED } from './data'

// jsdom has no IntersectionObserver; motion's in-view animations only need it to exist.
globalThis.IntersectionObserver ??= class { observe() {} unobserve() {} disconnect() {} takeRecords() { return [] } root = null; rootMargin = ''; thresholds = [] } as unknown as typeof IntersectionObserver
window.scrollTo = () => {}

const BANNED = [/next 8 weeks/i, /week ahead/i, /expect about/i, /heading/i, /read-only, one statement/i, /\d+ rows/i, /every answer shows its sql/i, /the sql that made it/i, /nothing is invented/i]

describe('landing demo answers', () => {
  it('answers each scripted question from the fixtures, with the figures the fixtures give', () => {
    const now = summaryMetrics(START_90, END)
    const sales = answer(SUGGESTED[0])
    expect(sales.kind).toBe('series')
    if (sales.kind !== 'series') return
    expect(sales.figure).toBe(formatBRLWhole(now.gmv_brl))
    const before = summaryMetrics(addDays(END, -180), START_90)
    expect(sales.delta).toBe(`${Number(now.gmv_brl) >= Number(before.gmv_brl) ? '+' : ''}${(((Number(now.gmv_brl) - Number(before.gmv_brl)) / Number(before.gmv_brl)) * 100).toFixed(1)}%`)
    expect(sales.points.length).toBe(sales.labels.length)
    expect(sales.evidence).toContain(`${sales.points.length} weekly points`)
    expect(sales.evidence).toContain(`${START_90} to ${END}, end excluded`)

    const top = categories(START_90, END).slice(0, 5)
    const rank = answer(SUGGESTED[1])
    expect(rank.kind).toBe('rank')
    if (rank.kind !== 'rank') return
    expect(rank.figure).toBe(formatBRLWhole(top[0].gmv_brl))
    expect(rank.items.map((i) => i.label)).toEqual(top.map((c) => c.category_label))
    expect(rank.items.map((i) => i.value)).toEqual(top.map((c) => Number(c.gmv_brl)))
  })

  it('states the exploratory tail as a historical backtest of known weeks, with observed coverage apart from the nominal level', () => {
    const lab = labFixture()
    const sel = lab.comparison.identity.selected
    const tail = lab.backtests.find((b) => b.model === sel && b.split === 'exploratory_tail')!.folds[0].points
    const pooled = lab.comparison.exploratory_tail.models.find((m) => m.model === sel)!.pooled
    const banded = tail.filter((p) => p.interval)
    const inside = banded.filter((p) => p.actual >= p.interval!.lower && p.actual <= p.interval!.upper).length
    const mean = (a: number[]) => a.reduce((s, x) => s + x, 0) / a.length
    const a = answer(SUGGESTED[2])
    expect(a.kind).toBe('backtest')
    if (a.kind !== 'backtest') return
    expect(series().forecast.n).toBe(tail.length)
    // The fixture's pooled metric, the point-by-point count and the displayed figure agree; the denominator is the weeks that carry an interval.
    expect(pooled.interval_n).toBe(banded.length)
    expect(series().forecast.inBand).toBe(inside)
    expect(a.figure).toBe(`${inside} of ${banded.length} weeks`)
    expect(a.title).toMatch(/historical backtest.*nominal 80% interval/i)
    expect(a.sentence).toMatch(/interval is nominally 80%; \d+ of \d+ actual weeks fell inside it/)
    expect(a.sentence).toContain(`${formatInt(Math.round(mean(tail.map((p) => p.predicted))))} orders a week against ${formatInt(Math.round(mean(tail.map((p) => p.actual))))} actual`)
    expect(a.sentence).toContain(`stand-in ${MODEL[sel]} forecaster`)
    expect(a.sentence).toMatch(/historical backtest, not a forecast/)
    expect(a.evidence).toContain(`Forecasting Lab ${lab.comparison.identity.dataset_version}`)
    expect(a.evidence.join(' ')).toMatch(/stand-in forecaster/)
    expect(tail.every((p) => Number.isFinite(p.actual))).toBe(true)
    expect(JSON.stringify(a)).not.toMatch(/next|ahead|expect|will /i)
  })

  it('tolerates only the fixture normalisation: case, spacing and a final question mark', () => {
    expect(answer('  top   CATEGORIES by gmv?? '.replace('??', '?')).kind).toBe('rank')
    expect(answer('how did sales move this quarter').kind).toBe('series')
  })

  it.each(['What should I expect next week?', 'What was profit?', 'forecast next 8 weeks', 'orders', 'delivery', 'average review score', "'; DROP TABLE orders; --", 'Top categories by GMV please', ''])(
    'never fabricates an answer to %j',
    (q) => {
      const a = answer(q)
      expect(a.kind).toBe('unscripted')
      expect(Object.keys(a).sort()).toEqual(['kind', 'question', 'sentence', 'title'])
      expect(a.title).toBe('Not a scripted example')
    },
  )

  it('carries no SQL, guard or row-count field on any answer', () => {
    for (const q of SUGGESTED) expect(Object.keys(answer(q))).not.toEqual(expect.arrayContaining(['sql']))
    for (const q of SUGGESTED) expect(JSON.stringify(answer(q))).not.toMatch(/sql|select |read-only|guard|rows/i)
  })
})

const page = () => render(<LazyMotion features={() => import('../motion-features').then((m) => m.default)}><Landing /></LazyMotion>)
const text = () => document.body.textContent ?? ''
const reduceMotion = (on: boolean) => {
  window.matchMedia = ((q: string) => ({ matches: on && q.includes('prefers-reduced-motion'), media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, onchange: null, dispatchEvent: () => false })) as typeof window.matchMedia
}
afterEach(() => { reduceMotion(false); localStorage.clear(); delete document.documentElement.dataset.theme })

// The answer plays in real time (28 ms a character, then an 850 ms read), and under CPU load the typing ticks and the re-renders they cause
// outran fixed wall-clock waits. On a fake clock the playback is finished by advancing virtual time, so the outcome no longer depends on the CPU.
// Testing Library only advances fake timers for itself when a `jest` global exists (Vitest has none), so a stub hands it the Vitest clock.
const PLAYBACK_MS = 5000 // longer than the longest scripted question takes to type, plus its read
const finishPlayback = () => act(() => vi.advanceTimersByTimeAsync(PLAYBACK_MS))
const onFakeClock = async (run: (user: ReturnType<typeof userEvent.setup>) => Promise<void>) => {
  vi.useFakeTimers()
  vi.stubGlobal('jest', { advanceTimersByTime: vi.advanceTimersByTime })
  try { await run(userEvent.setup({ advanceTimers: vi.advanceTimersByTime })) } finally { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers() }
}

describe('landing page', () => {
  it('labels the demo as fixture-only near the hero and makes no forward-looking or SQL claims', () => {
    page()
    const hero = screen.getByRole('region', { name: 'DataPilot' })
    expect(hero).toHaveTextContent(/fixture-only demo: scripted examples on deterministic synthetic data, not real sales\. nothing is sent anywhere/i)
    // The embedded Overview has its own h1, but it is hidden from assistive technology, so the page exposes one.
    const h1 = screen.getAllByRole('heading', { level: 1 })
    expect(h1).toHaveLength(1)
    expect(h1[0]).toHaveTextContent(/^See your sales and the data behind key figures$/)
    for (const re of BANNED) expect(text()).not.toMatch(re)
    expect(text()).toMatch(/historical backtest/i)
    // One link in the nav and one in the chapter rail (invisible at the top of the page).
    const links = screen.getAllByRole('link', { name: 'Backtest', hidden: true })
    expect(links.length).toBeGreaterThanOrEqual(2)
    links.forEach((l) => expect(l).toHaveAttribute('href', '#backtest'))
    expect(document.getElementById('backtest')).not.toBeNull()
    expect(document.getElementById('ahead')).toBeNull()
  })

  it('separates the nominal 80% interval from the observed coverage wherever the backtest shows one', () => {
    page()
    const f = series().forecast
    const chapter = document.getElementById('backtest')!
    expect(chapter).toHaveTextContent(/nominal 80% interval/i)
    expect(chapter).toHaveTextContent(`${f.inBand} of ${f.bandOf} weeks`)
    expect(chapter).toHaveTextContent(/stand-in forecaster/)
    expect(chapter).toHaveTextContent(/too few to judge calibration|eight weeks are too few/i)
    // No bare "80% band" or "80% interval" that reads as an observed rate.
    expect(text()).not.toMatch(/(^|[^l] )80% (band|interval)/)
  })

  it('closes with a link to the Copilot demo, not a second field that would discard typed text', () => {
    page()
    expect(screen.getByRole('link', { name: 'Open Copilot demo' })).toHaveAttribute('href', '/app?copilot=fixture#copilot')
    expect(screen.getAllByRole('textbox')).toHaveLength(1)
  })

  it('keeps the hero annotations where they cannot land on the form or leave the screen', () => {
    const { container } = page()
    // Measured in a browser: the clipped "Merchandise GMV" label was never fully visible, and the backtest label is cut by the screen edge below 700px and meets the form from 1650px.
    expect([...container.querySelectorAll('svg text')].map((t) => t.textContent).join('|')).not.toMatch(/Merchandise GMV, weekly/)
    expect(screen.getAllByText('Historical backtest, nominal 80% band')[0].closest('g')).toHaveClass('max-[699px]:hidden', 'min-[1650px]:hidden')
    // The rail needs the left margin that only a 1536px window has.
    expect(screen.getByRole('navigation', { name: 'Chapters', hidden: true }).className).toContain('2xl:flex')
  })

  it('keeps every element id unique in both themes', () => {
    for (const theme of ['light', 'dark']) {
      document.documentElement.dataset.theme = theme
      localStorage.setItem('dp-theme', theme)
      const { container, unmount } = page()
      const ids = [...container.querySelectorAll('[id]')].map((e) => e.id)
      expect(ids.filter((id, i) => ids.indexOf(id) !== i), theme).toEqual([])
      // Each label points at its own input.
      container.querySelectorAll('label[for]').forEach((l) => expect(container.querySelector(`#${CSS.escape(l.getAttribute('for')!)}`)?.tagName).toBe('INPUT'))
      unmount()
    }
  })

  it('hides the demo windows from keyboard and assistive technology, but not the question field or the answer', async () => {
    const user = userEvent.setup()
    const { container } = page()
    // Every chapter window is decorative.
    for (const id of ['morning', 'ask', 'backtest', 'proof']) {
      const chapter = document.getElementById(id)!
      expect(chapter.querySelector('[inert][aria-hidden="true"]'), id).not.toBeNull()
      // Every control inside the picture of the product is unreachable.
      chapter.querySelectorAll('button,input,select,textarea,[tabindex]').forEach((el) => expect(el.closest('[inert]'), `${id} ${el.outerHTML.slice(0, 60)}`).not.toBeNull())
    }
    // The hero's Overview is inert too, and nothing focusable inside it is reachable.
    container.querySelectorAll('[inert]').forEach((el) => expect(el).toHaveAttribute('aria-hidden', 'true'))
    // The question field and suggestions sit outside any inert subtree.
    for (const el of [screen.getAllByRole('textbox')[0], screen.getByRole('button', { name: SUGGESTED[0] })]) expect(el.closest('[inert]')).toBeNull()
    await user.click(screen.getByRole('button', { name: SUGGESTED[1] }))
    const panel = await screen.findByRole('complementary', { name: 'Answer' })
    expect(panel.closest('[inert]')).toBeNull()
    const close = within(panel).getByRole('button', { name: 'Close the answer' })
    expect(close.closest('[inert]')).toBeNull()
    close.focus()
    expect(close).toHaveFocus()
  })

  it('keeps the chapter rail out of the tab order until a chapter is active', () => {
    page()
    const rail = screen.getByRole('navigation', { name: 'Chapters', hidden: true })
    expect(rail.className).toMatch(/\binvisible\b/)
    expect(rail.className).toContain('opacity-0')
  })

  it('answers a scripted example with fixture evidence and no SQL or guard', () => onFakeClock(async (user) => {
    page()
    await user.click(screen.getByRole('button', { name: SUGGESTED[2] }))
    const panel = await screen.findByRole('complementary', { name: 'Answer' })
    await finishPlayback()
    expect(panel).toHaveTextContent(/historical backtest, not a forecast/i)
    expect(panel).toHaveTextContent('Fixture only')
    expect(panel.querySelector('pre')).toBeNull()
    for (const re of BANNED) expect(panel.textContent).not.toMatch(re)
  }))

  it('answers an unsupported typed question with a refusal and no figure', () => onFakeClock(async (user) => {
    page()
    const [hero] = screen.getAllByRole('textbox')
    await user.type(hero, 'What should I expect next week?{Enter}')
    const panel = await screen.findByRole('complementary', { name: 'Answer' })
    await finishPlayback()
    expect(panel).toHaveTextContent('Not a scripted example')
    expect(panel.textContent).not.toMatch(/orders a week|R\$|Fixture only/)
    expect(within(panel).queryByText(/\d+ of \d+ weeks/)).toBeNull()
  }))

  it('announces the finished answer once, from one status region, and never from the answer panel', () => onFakeClock(async (user) => {
    page()
    const status = screen.getByRole('status')
    expect(status).toBeEmptyDOMElement()
    await user.click(screen.getByRole('button', { name: SUGGESTED[1] }))
    const panel = await screen.findByRole('complementary', { name: 'Answer' })
    // While the question is typed and the fixture is read, nothing is announced and nothing in the panel is live.
    expect(status).toBeEmptyDOMElement()
    expect(panel.closest('[aria-live]')).toBeNull()
    expect(panel.querySelector('[aria-live],[role=status]')).toBeNull()
    await finishPlayback()
    expect(status).toHaveTextContent(announce(answer(SUGGESTED[1])))
    expect(screen.getAllByRole('status')).toHaveLength(1)
  }))

  it('under reduced motion shows the answer whole and does not rotate the placeholder, type or tilt', async () => {
    reduceMotion(true)
    const user = userEvent.setup()
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      page()
      const [hero] = screen.getAllByRole('textbox') as HTMLInputElement[]
      const first = hero.placeholder
      await vi.advanceTimersByTimeAsync(8000)
      expect(hero.placeholder).toBe(first)
      await user.click(screen.getByRole('button', { name: SUGGESTED[0] }))
      const panel = await screen.findByRole('complementary', { name: 'Answer' })
      // No typewriter and no loading step: the whole question and answer are there at once, and announced once.
      expect(panel).toHaveTextContent(SUGGESTED[0])
      expect(panel).toHaveTextContent(answer(SUGGESTED[0]).sentence)
      expect(screen.getByRole('status')).toHaveTextContent(announce(answer(SUGGESTED[0])))
    } finally { vi.useRealTimers() }
  })
})

describe('Copilot replay promises follow the build mode', () => {
  const hrefs = () => screen.getAllByRole('link').map((l) => l.getAttribute('href') ?? '')
  afterEach(() => vi.unstubAllEnvs())

  it('mock builds link to the fixture replay from the chapter, the closing call and the footer', () => {
    vi.stubEnv('VITE_API_MODE', 'mock')
    page()
    expect(screen.getByRole('link', { name: 'Open Copilot demo' })).toHaveAttribute('href', '/app?copilot=fixture#copilot')
    expect(screen.getByRole('link', { name: 'Try the copilot' })).toHaveAttribute('href', '/app?copilot=fixture#copilot')
    expect(screen.getByRole('link', { name: 'AI Copilot' })).toHaveAttribute('href', '/app?copilot=fixture#copilot')
    expect(screen.getByText(/Opens the workspace in fixture replay/)).toBeInTheDocument()
  })

  it('real builds promise no replay and offer only the Overview, never the fixture query', () => {
    vi.stubEnv('VITE_API_MODE', 'real')
    page()
    expect(hrefs().filter((h) => h.includes('copilot'))).toEqual([])
    expect(screen.queryByText(/Copilot demo|fixture replay|Try the copilot/)).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'AI Copilot' })).not.toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Open the Executive overview' })).toHaveAttribute('href', '/app#overview')
    expect(screen.getByText(/The AI Copilot is not connected in this build/)).toBeInTheDocument()
    expect(screen.getAllByRole('link', { name: 'Open the overview' }).map((l) => l.getAttribute('href'))).toEqual(['/app#overview', '/app#overview'])
  })
})

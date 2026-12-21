import { useInView, useScroll, useTransform } from 'motion/react'
import * as m from 'motion/react-m'
import { useMemo, useRef, type ReactNode } from 'react'
import { KpiGrid } from '../components/Kpis'
import { addDays, longDate } from '../lib/dates'
import { formatBRL, formatInt } from '../lib/format'
import { metric } from '../lib/metrics'
import { EASE, prefersReducedMotion } from '../lib/motion'
import { summaryMetrics } from '../mock/data'
import { AnswerBody, ForecastPlot, Spark, usePlayback } from './Answer'
import { answer, END, MODEL, series, START_90, VERSION } from './data'
import { copilotReplay } from './mode'
import { Chrome } from './Window'

export const reveal = (d = 0) => (prefersReducedMotion() ? { initial: false as const } : {
  initial: { opacity: 0, y: 28, filter: 'blur(6px)' }, whileInView: { opacity: 1, y: 0, filter: 'blur(0px)' },
  viewport: { once: true, margin: '0px 0px -12% 0px' }, transition: { duration: 0.95, delay: d, ease: EASE },
})

const arrow = <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden className="transition-transform duration-500 ease-[cubic-bezier(.22,1,.36,1)] group-hover:translate-x-1"><path d="M3 8h9M8.5 4.5 12 8l-3.5 3.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg>

function Chapter({ id, title, body, href, cta, ui, flip, bg, dark }: { id: string; title: string; body: string; href: string; cta: string; ui: ReactNode; flip?: boolean; bg: string; dark?: boolean }) {
  const ref = useRef<HTMLElement>(null)
  const { scrollYProgress } = useScroll({ target: ref, offset: ['start end', 'end start'] })
  const y = useTransform(scrollYProgress, [0, 1], [90, -90])
  const ty = useTransform(scrollYProgress, [0, 1], [40, -40])
  const still = prefersReducedMotion()
  return (
    <section ref={ref} id={id} aria-label={title} data-tone={dark ? 'dark' : 'light'} className="screen relative flex items-center overflow-hidden py-28" style={{ background: bg }}>
      <div className={`mx-auto grid w-full max-w-[1280px] items-center gap-14 px-6 md:px-10 lg:gap-20 ${flip ? 'lg:grid-cols-[minmax(0,7fr)_minmax(0,5fr)] lg:[&>*:first-child]:order-2' : 'lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]'}`}>
        <m.div style={{ y: still ? 0 : ty }} className="max-w-[460px]">
          <m.h2 {...reveal()} className={`m-0 text-[clamp(40px,4.4vw,62px)] font-medium leading-[1.04] tracking-[-0.038em] ${dark ? 'text-[#eef0f2]' : 'text-[var(--l-ink)]'}`}>{title}</m.h2>
          <m.p {...reveal(0.1)} className={`m-0 mt-6 text-[18px] leading-[1.55] ${dark ? 'text-[#d4dae2]' : 'text-[var(--l-ink2)]'}`}>{body}</m.p>
          <m.a {...reveal(0.2)} href={href} className={`group mt-9 inline-flex items-center gap-2 text-[15px] font-medium ${dark ? 'text-[#c8d6ea] dark:text-[#5eead4]' : 'text-[var(--l-link)]'}`}>{cta}{arrow}</m.a>
        </m.div>
        <m.div style={{ y: still ? 0 : y }} className="min-w-0">
          {/* The window is a picture of the product: it is not interactive and says nothing the chapter text does not. */}
          <m.div {...reveal(0.15)}><div inert aria-hidden>{ui}</div></m.div>
        </m.div>
      </div>
    </section>
  )
}

function Morning() {
  const k = useMemo(() => summaryMetrics(START_90, END), [])
  const weeks = series().gmvWeekly.slice(-14, -1)
  return (
    <Chrome path="localhost/app#overview">
      <div className="p-6">
        <div className="flex items-baseline justify-between">
          <p className="m-0 text-[20px] font-medium tracking-[-0.025em]">Executive overview</p>
          <p className="num m-0 text-[12.5px] text-ink3">{longDate(START_90)} to {longDate(addDays(END, -1))}</p>
        </div>
        <div className="mt-5"><KpiGrid m={k} selected="gmv_brl" /></div>
        <div className="surface mt-3 rounded-[12px] px-5 pb-3 pt-4">
          <div className="flex items-baseline justify-between text-[13px]"><span className="font-medium">Merchandise GMV, weekly</span><span className="num text-ink3">13 weeks</span></div>
          <div className="mt-2"><Spark points={weeks} h={84} /></div>
        </div>
      </div>
    </Chrome>
  )
}

function Ask() {
  const a = useMemo(() => answer('Top categories by GMV'), [])
  const ref = useRef<HTMLDivElement>(null)
  const seen = useInView(ref, { once: true, margin: '0px 0px -25% 0px' })
  const play = usePlayback(a.question, seen)
  return (
    <div ref={ref}>
      <Chrome path="localhost/app#copilot">
        <div className="grid gap-4 p-6">
          <div className="surface rounded-[12px] px-5 pb-3 pt-3.5">
            <p className="m-0 text-[12px] font-medium text-ink3">Your question</p>
            <p className="m-0 mt-1.5 min-h-7 text-[19px] tracking-[-0.015em] text-ink">{play.shown}{play.step < 1 && <span className="caret ml-0.5 inline-block h-5 w-[2px] translate-y-1 bg-accent" />}</p>
            <div className="mt-3 flex items-center justify-between border-t border-line pt-2.5 text-[12px] text-ink3">
              <span>Fixture demo. Scripted examples only.</span>
              <span className="rounded-lg bg-accent px-3.5 py-1.5 text-[13px] font-medium text-accentink">Ask</span>
            </div>
          </div>
          <div className="min-h-[420px] px-1"><AnswerBody a={a} step={play.step} /></div>
        </div>
      </Chrome>
    </div>
  )
}

function Backtest() {
  const f = series().forecast
  const stats: [string, string][] = [
    [`${f.mae.toFixed(1)} orders`, 'Mean absolute error, validation weeks'],
    [`${f.inBand} of ${f.bandOf} weeks`, 'Observed inside the nominal 80% interval, last known weeks'],
    [`${f.folds} folds`, 'Validation folds scored before it was chosen'],
  ]
  const key: [string, ReactNode][] = [
    ['Weekly orders', <span className="h-[2px] w-5 rounded bg-accent" />],
    ['Backtest prediction', <span className="w-5 border-t-2 border-dotted border-terra" />],
    ['Nominal 80% interval', <span className="h-3.5 w-2 rounded-full bg-terra/25" />],
    ['What happened', <span className="size-2 rounded-full border-[1.5px] border-ink3" />],
  ]
  return (
    <Chrome path="localhost/app#forecasting">
      <div className="p-6">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <p className="m-0 text-[20px] font-medium tracking-[-0.025em]">Forecasting Lab</p>
          <p className="m-0 text-[12.5px] text-ink3">{MODEL[f.model] ?? f.model} (stand-in forecaster), historical backtest of the last {f.n} known weeks</p>
        </div>
        <ul className="m-0 mt-4 flex list-none flex-wrap gap-x-5 gap-y-1 p-0 text-[12.5px] text-ink2">{key.map(([t, s]) => <li key={t} className="flex items-center gap-2">{s}{t}</li>)}</ul>
        <div className="mt-4"><ForecastPlot tall /></div>
        <p className="m-0 mt-3 text-[12.5px] text-ink3">Historical backtest on a separate synthetic series, with stand-in forecasters: every week shown is already known. The interval is nominal 80%; eight weeks are too few to judge calibration. It is not a forecast.</p>
        <dl className="m-0 mt-5 grid gap-3 sm:grid-cols-3">
          {stats.map(([v, l], i) => (
            <m.div key={l} {...reveal(0.3 + i * 0.08)} className="surface rounded-[12px] px-4 py-3">
              <dd className="num display m-0 text-[24px]">{v}</dd><dt className="mt-1 text-[12px] text-ink3">{l}</dt>
            </m.div>
          ))}
        </dl>
      </div>
    </Chrome>
  )
}

function Proof() {
  const k = useMemo(() => summaryMetrics(START_90, END), [])
  const g = metric('gmv_brl')
  const q = `start_date=${START_90}&end_date=${END}`
  const layers: [string, ReactNode][] = [
    ['What it is', <p className="m-0 text-[13.5px] leading-relaxed text-ink2">{g.value(k)} of delivered merchandise from {longDate(START_90)} to {longDate(addDays(END, -1))}.</p>],
    ['Why', <p className="m-0 text-[13.5px] leading-relaxed text-ink2">{g.definition.split('. ').slice(0, 2).join('. ')}.</p>],
    ['Evidence', (
      <dl className="m-0 grid grid-cols-2 gap-x-6 gap-y-2 text-[12.5px]">
        {[...g.inputs(k), { label: 'Interval, end excluded', value: `${START_90} to ${END}` }, { label: 'Dataset version', value: VERSION }].map((f) => (
          <div key={f.label}><dt className="text-ink3">{f.label}</dt><dd className="num m-0 mt-0.5 text-ink">{f.value}</dd></div>
        ))}
      </dl>
    )],
    ['Request it makes in live mode (not sent from this page)', <pre className="m-0 whitespace-pre-wrap rounded-[10px] bg-sunken px-3 py-2.5 font-mono text-[11.5px] leading-relaxed text-ink2">{`GET /api/v1/summary?${q}\nmetrics.gmv_brl = "${k.gmv_brl}"`}</pre>],
  ]
  return (
    <Chrome path="localhost/app#overview" theme="dark">
      <div className="grid md:grid-cols-[minmax(0,0.9fr)_minmax(0,1.1fr)]">
        <div className="border-b border-line p-6 md:border-b-0 md:border-r">
          <p className="m-0 text-[13px] text-ink3">Delivered merchandise GMV</p>
          <p className="num display m-0 mt-2 text-[40px]">{g.value(k)}</p>
          <p className="num m-0 mt-2 text-[12.5px] leading-relaxed text-ink3">Exactly {formatBRL(k.gmv_brl)}, from {formatInt(k.delivered_orders)} delivered orders</p>
          <div className="surface mt-6 rounded-[12px] p-4">
            <p className="m-0 text-[12px] text-ink3">Weekly</p>
            <Spark points={series().gmvWeekly.slice(-14, -1)} h={70} />
          </div>
        </div>
        <ol className="relative m-0 grid list-none gap-5 p-6 pl-12">
          <m.span aria-hidden className="absolute bottom-10 left-[27px] top-9 w-px origin-top bg-gradient-to-b from-accent via-accent/50 to-terra" initial={prefersReducedMotion() ? false : { scaleY: 0 }} whileInView={{ scaleY: 1 }} viewport={{ once: true }} transition={{ duration: 1.6, ease: EASE, delay: 0.3 }} />
          {layers.map(([t, c], i) => (
            <m.li key={t} {...reveal(0.35 + i * 0.16)} className="relative">
              <span aria-hidden className={`absolute -left-[25px] top-[5px] size-[9px] rounded-full border-2 border-bg ${i === 3 ? 'bg-terra' : 'bg-accent'}`} />
              <p className="m-0 mb-1.5 text-[12.5px] font-medium text-ink">{t}</p>{c}
            </m.li>
          ))}
        </ol>
      </div>
    </Chrome>
  )
}

/** Four full-screen chapters, from morning light to slate dusk. Each one holds a working piece of the product. */
export function Chapters() {
  const replay = copilotReplay()
  return (
    <>
      <Chapter id="morning" title="The morning you open DataPilot." body="Seven figures, already read for you. GMV, orders, basket, delivery and reviews, each one a click from its source." href="/app#overview" cta="Open the overview" ui={<Morning />}
        bg="var(--l-ch1)" />
      <Chapter id="ask" flip title="The question you ask." body="Try one of the scripted examples. Each answer comes back with its chart and the synthetic fixture it was read from. This demo answers nothing else." href={replay ? '/app?copilot=fixture#copilot' : '/app#overview'} cta={replay ? 'Try the copilot' : 'Open the overview'} ui={<Ask />}
        bg="var(--l-ch2)" />
      <Chapter id="backtest" title="The model, checked against the past." body="Each model is scored on weeks whose results are already known, with a nominal 80% interval around every prediction. The forecasters here are synthetic stand-ins. A backtest shows how a model did, not what comes next." href="/app#forecasting" cta="Open the Forecasting Lab" ui={<Backtest />}
        bg="var(--l-ch3)" />
      <Chapter id="proof" flip dark title="A number you can defend." body="Every figure opens onto its definition, its inputs and the exact request behind it." href="/app#overview" cta="See the evidence" ui={<Proof />}
        bg="var(--l-ch4)" />
    </>
  )
}

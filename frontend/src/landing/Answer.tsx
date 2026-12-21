import * as m from 'motion/react-m'
import { useEffect, useState } from 'react'
import { useSvgId } from '../lib/svgId'
import { EASE, prefersReducedMotion } from '../lib/motion'
import { curve, series, type Answer } from './data'

const T = (d: number) => (prefersReducedMotion() ? { initial: false as const } : { initial: { opacity: 0, y: 10 }, animate: { opacity: 1, y: 0 }, transition: { duration: 0.7, delay: d, ease: EASE } })

export function Spark({ points, color = 'var(--accent)', h = 96 }: { points: number[]; color?: string; h?: number }) {
  const id = useSvgId()
  const w = 360
  const lo = Math.min(...points), hi = Math.max(...points)
  const pts = points.map((v, i) => [(i / (points.length - 1)) * w, h - 8 - ((v - lo) / (hi - lo || 1)) * (h - 20)] as [number, number])
  const d = curve(pts)
  return (
    <svg viewBox={`0 0 ${w} ${h}`} className="block h-auto w-full overflow-visible" aria-hidden>
      <defs><linearGradient id={id} x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor={color} stopOpacity=".22" /><stop offset="1" stopColor={color} stopOpacity="0" /></linearGradient></defs>
      {[0.25, 0.5, 0.75].map((g) => <line key={g} x1="0" x2={w} y1={h * g} y2={h * g} stroke="var(--line)" strokeDasharray="2 4" />)}
      <m.path d={`${d} L${w},${h} L0,${h} Z`} fill={`url(#${id})`} {...T(0.5)} />
      <m.path d={d} fill="none" stroke={color} strokeWidth="2" strokeLinecap="round" initial={prefersReducedMotion() ? false : { pathLength: 0 }} animate={{ pathLength: 1 }} transition={{ duration: 1.4, delay: 0.35, ease: EASE }} />
      <m.circle cx={pts.at(-1)![0]} cy={pts.at(-1)![1]} r="4" fill="var(--panel)" stroke={color} strokeWidth="2" {...T(1.4)} />
    </svg>
  )
}

/** Weekly orders with the backtest weeks: solid history, the dotted backtest prediction, a pale 80% band and what actually happened. Every week shown is a known week. */
export function ForecastPlot({ tall }: { tall?: boolean }) {
  const id = useSvgId()
  const f = series().forecast
  const from = f.cut - 22
  const hist = f.actuals.slice(from, f.cut)
  const n = hist.length + f.predicted.length
  const w = 640, h = tall ? 300 : 150, pad = { l: 8, r: 8, t: 14, b: tall ? 28 : 10 }
  const all = [...hist, ...f.upper, ...f.lower, ...f.tailActual]
  const lo = Math.min(...all) * 0.96, hi = Math.max(...all) * 1.02
  const x = (i: number) => pad.l + (i / (n - 1)) * (w - pad.l - pad.r)
  const y = (v: number) => pad.t + (1 - (v - lo) / (hi - lo)) * (h - pad.t - pad.b)
  const H = hist.map((v, i) => [x(i), y(v)] as [number, number])
  const k = hist.length - 1
  const P = [[x(k), y(hist[k])] as [number, number], ...f.predicted.map((v, i) => [x(k + 1 + i), y(v)] as [number, number])]
  const lin = (p: [number, number][]) => p.map((q, i) => `${i ? 'L' : 'M'}${q[0].toFixed(1)},${q[1].toFixed(1)}`).join(' ')
  const ticks = tall ? [0, 6, 12, 18, 22, 26].filter((i) => i < n) : []
  const label = (i: number) => new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' }).format(new Date(f.weeks[from + i] + 'T00:00:00Z'))
  return (
    <svg viewBox={`0 0 ${w} ${h}`} className="block h-auto w-full overflow-visible" aria-hidden>
      <defs><linearGradient id={id} x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="var(--accent)" stopOpacity=".16" /><stop offset="1" stopColor="var(--accent)" stopOpacity="0" /></linearGradient></defs>
      {[0.2, 0.45, 0.7].map((g) => <line key={g} x1={pad.l} x2={w - pad.r} y1={h * g} y2={h * g} stroke="var(--line)" strokeDasharray="2 5" />)}
      <rect x={x(k)} y={pad.t - 6} width={x(n - 1) - x(k) + 6} height={h - pad.t - pad.b + 6} rx="8" fill="color-mix(in srgb, var(--graphite) 6%, transparent)" />
      {f.upper.map((u, i) => <m.rect key={i} x={x(k + 1 + i) - 5} width="10" y={y(u)} height={Math.max(3, y(f.lower[i]) - y(u))} rx="5" fill="var(--graphite)" fillOpacity=".2" {...T(0.9 + i * 0.05)} />)}
      <m.path d={`${curve(H)} L${H.at(-1)![0]},${h - pad.b} L${H[0][0]},${h - pad.b} Z`} fill={`url(#${id})`} {...T(0.4)} />
      <m.path d={curve(H)} fill="none" stroke="var(--accent)" strokeWidth="2.2" strokeLinecap="round" initial={prefersReducedMotion() ? false : { pathLength: 0 }} whileInView={{ pathLength: 1 }} viewport={{ once: true }} transition={{ duration: 1.6, ease: EASE }} />
      <m.path d={lin(P)} fill="none" stroke="var(--graphite)" strokeWidth="2.4" strokeLinecap="round" strokeDasharray="0.1 6" {...T(1.2)} />
      {f.tailActual.map((v, i) => <m.circle key={i} cx={x(k + 1 + i)} cy={y(v)} r="3" fill="var(--panel)" stroke="var(--ink-3)" strokeWidth="1.4" {...T(1.4 + i * 0.06)} />)}
      <line x1={x(k)} x2={x(k)} y1={pad.t - 6} y2={h - pad.b} stroke="var(--ink-3)" strokeOpacity=".5" strokeDasharray="3 3" />
      <circle cx={x(k)} cy={y(hist[k])} r="4.5" fill="var(--accent)" stroke="var(--panel)" strokeWidth="2" />
      {ticks.map((i) => <text key={i} x={x(i)} y={h - 8} textAnchor="middle" fontSize="11" fill="var(--ink-3)">{label(i)}</text>)}
    </svg>
  )
}

function Bars({ items }: { items: { label: string; value: number; text: string }[] }) {
  const top = items[0].value
  return (
    <ol className="m-0 grid list-none gap-2.5 p-0">
      {items.map((it, i) => (
        <li key={it.label} className="grid grid-cols-[1rem_minmax(0,9.5rem)_1fr_4.2rem] items-center gap-3 text-[13px]">
          <span className="num text-ink3">{i + 1}</span>
          <span className="truncate text-ink">{it.label}</span>
          <span className="h-2 overflow-hidden rounded-[3px] bg-sunken">
            <m.span className="block h-full origin-left rounded-[3px]" style={{ width: `${(it.value / top) * 100}%`, background: i === 0 ? 'var(--accent)' : 'color-mix(in srgb, var(--accent) 55%, var(--panel))' }}
              initial={prefersReducedMotion() ? false : { scaleX: 0 }} whileInView={{ scaleX: 1 }} viewport={{ once: true }} transition={{ duration: 0.9, delay: 0.3 + i * 0.08, ease: EASE }} />
          </span>
          <span className="num text-right text-ink2">{it.text}</span>
        </li>
      ))}
    </ol>
  )
}

/** Types the question out, then reports that it is reading the view, then shows the answer. */
export function usePlayback(key: string, active = true) {
  // Progress is stored with the question it belongs to, so a new question starts from nothing without a reset.
  const [st, setSt] = useState({ key: '', n: 0, step: 0 })
  useEffect(() => {
    if (prefersReducedMotion() || !active) return
    let i = 0
    const timers: ReturnType<typeof setTimeout>[] = []
    const t = setInterval(() => {
      i += 1
      setSt({ key, n: i, step: 0 })
      if (i >= key.length) {
        clearInterval(t)
        timers.push(setTimeout(() => setSt({ key, n: i, step: 1 }), 200), setTimeout(() => setSt({ key, n: i, step: 2 }), 850))
      }
    }, 28)
    return () => { clearInterval(t); timers.forEach(clearTimeout) }
  }, [key, active])
  if (prefersReducedMotion()) return { step: 99, shown: key }
  const mine = st.key === key
  return { step: mine ? st.step : 0, shown: mine ? key.slice(0, st.n) : '' }
}

/** One scripted answer: the figure, a sentence, the chart and the fixture it was read from. */
export function AnswerBody({ a, step = 99, compact }: { a: Answer; step?: number; compact?: boolean }) {
  if (step < 1) return null
  if (step < 2) {
    return (
      <div aria-hidden className="mt-5 flex items-center gap-2.5 text-[13px] text-ink3">
        <span className="relative grid size-4 place-items-center"><span className="absolute inset-0 animate-ping rounded-full bg-accent/30" /><span className="size-1.5 rounded-full bg-accent" /></span>
        {a.kind === 'unscripted' ? 'Checking the scripted examples' : a.kind === 'backtest' ? 'Reading the Forecasting Lab fixture' : 'Reading the synthetic fixture'}
      </div>
    )
  }
  if (a.kind === 'unscripted') {
    return (
      <m.div {...T(0)} className="mt-5">
        <p className="m-0 text-[17px] font-medium tracking-[-0.01em] text-ink">{a.title}</p>
        <p className="m-0 mt-2 text-[14px] leading-relaxed text-ink2">{a.sentence}</p>
        <p className="m-0 mt-4 flex items-center gap-2 text-[12px] text-ink3"><span className="size-1.5 rounded-full bg-terra" />No answer produced. Nothing was run or sent</p>
      </m.div>
    )
  }
  return (
    <div className="mt-5">
      <m.p {...T(0)} className="m-0 text-[13px] text-ink3">{a.title}</m.p>
      <m.p {...T(0.08)} className="m-0 mt-1 flex items-baseline gap-3">
        <span className={`num display text-ink ${compact ? 'text-[34px]' : 'text-[40px]'}`}>{a.figure}</span>
        {'delta' in a && a.delta && <span className={`num text-[14px] font-medium ${a.delta.startsWith('+') ? 'text-positive' : 'text-caution'}`}>{a.delta}</span>}
      </m.p>
      <m.p {...T(0.16)} className="m-0 mt-2 max-w-[46ch] text-[13.5px] leading-relaxed text-ink2">{a.sentence}</m.p>
      <m.div {...T(0.24)} className="mt-5">
        {a.kind === 'series' && <Spark points={a.points} color={a.color === 'terra' ? 'var(--graphite)' : 'var(--accent)'} />}
        {a.kind === 'rank' && <Bars items={a.items} />}
        {a.kind === 'backtest' && <ForecastPlot />}
      </m.div>
      <m.p {...T(0.42)} className="num m-0 mt-5 flex flex-wrap gap-x-3 gap-y-1 text-[11.5px] text-ink3">
        <span className="flex items-center gap-1.5"><span className="size-1.5 rounded-full bg-ink3" />Fixture only</span>
        {a.evidence.map((e) => <span key={e}>{e}</span>)}
      </m.p>
    </div>
  )
}

/** What a screen reader hears once the answer is complete: the question and the whole answer, in one sentence group. */
export const announce = (a: Answer) => (a.kind === 'unscripted' ? `${a.title}. ${a.sentence}` : `${a.question.replace(/\?$/, '')}. ${a.title}: ${a.figure}. ${a.sentence}`)

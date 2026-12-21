import { useMotionValue, useTransform, type MotionValue } from 'motion/react'
import * as m from 'motion/react-m'
import { useMemo } from 'react'
import { useSvgId } from '../lib/svgId'
import { EASE, prefersReducedMotion } from '../lib/motion'
import { curve, series, shape } from './data'

/**
 * HORIZON. A generative landscape whose crests are sales curves. Each ridge is a real series from the synthetic fixtures,
 * far to near: weekly orders of the Forecasting Lab (its last known weeks drawn as a dotted backtest inside an 80% mist band), weekly
 * merchandise GMV, weekly on-time delivery, daily GMV and weekly review scores. Atmospheric perspective does the rest.
 */
const W = 1600, H = 900, X0 = -30, X1 = W + 30

export type Variant = 'dawn' | 'dusk' | 'night'
const PALETTE: Record<Variant, { crest: string[]; base: string[]; rim: string; dash: string; band: string; label: string }> = {
  dawn: {
    crest: ['#b3bcc7', '#9ba8b5', '#93a39b', '#7f8f8d', '#6a7a7e'],
    base: ['#dadde0', '#d3d8db', '#cfd5d2', '#cad1cf', '#e2e5e4'],
    rim: 'rgb(255 246 238 / 0.42)', dash: '#4d6481', band: '#fbf6f1', label: '#3a4757',
  },
  dusk: {
    crest: ['#525a6b', '#414a5a', '#333c4a', '#262e3a', '#1a212b'],
    base: ['#3c4453', '#323a48', '#29313d', '#1f2631', '#151b24'],
    rim: 'rgb(236 196 176 / 0.32)', dash: '#c9b3a8', band: '#9b8e95', label: '#d9cfc9',
  },
  /* The Atlas night: steel and teal crests, a cold mist, the backtest dotted in teal with pale gold marks. */
  night: {
    crest: ['#1f2b38', '#1b2c37', '#16282f', '#121e26', '#0e161d'],
    base: ['#121921', '#10171e', '#0e151b', '#0d1318', '#0d1116'],
    rim: 'rgb(94 234 212 / 0.38)', dash: '#2dd4bf', band: '#7fb3bd', label: '#b9c4cf',
  },
}

function ridge(values: number[], base: number, amp: number, win: number, x0 = X0, x1 = X1) {
  const v = shape(values, win)
  const step = (x1 - x0) / (v.length - 1)
  return v.map((y, i) => [x0 + i * step, base - y * amp] as [number, number])
}

export function Scene({ variant = 'dawn', progress, labels = true, className = '' }: { variant?: Variant; progress?: MotionValue<number>; labels?: boolean; className?: string }) {
  const p = PALETTE[variant]
  const geo = useMemo(() => {
    const s = series()
    const f = s.forecast
    // The far ridge: 20 weeks of orders, then the 8 backtest weeks, ending well inside the frame. One vertical scale.
    const from = f.cut - 20
    const hist = f.actuals.slice(from, f.cut)
    const soft = (a: number[]) => a.map((_, i) => (a[Math.max(0, i - 1)] + a[i] * 2 + a[Math.min(a.length - 1, i + 1)]) / 4)
    const pred = f.predicted, mid = pred, r = soft(f.upper.map((u, i) => (u - f.lower[i]) / 2))
    const all = [...hist, ...mid.map((v, i) => v + r[i]), ...mid.map((v, i) => v - r[i])]
    const lo = Math.min(...all), hi = Math.max(...all)
    const cutX = 1010, endX = 1500
    const step = (cutX - X0) / (hist.length - 1), fstep = (endX - cutX) / pred.length
    const y = (v: number) => 520 - ((v - lo) / (hi - lo)) * 170
    const far = hist.map((v, i) => [X0 + i * step, y(v)] as [number, number])
    const last = far.at(-1)!
    const at = (vals: number[]) => [last, ...vals.map((v, i) => [cutX + (i + 1) * fstep, y(v)] as [number, number])]
    const fc = at(mid), up = at(mid.map((v, i) => v + r[i])), dn = at(mid.map((v, i) => v - r[i]))
    const back = ridge(s.deliveryWeekly, 470, 120, 3)
    const layers = [
      ridge(s.gmvWeekly, 610, 210, 1),
      ridge(s.onTimeWeekly, 665, 110, 2),
      ridge(s.gmvDaily, 755, 92, 4),
      ridge(s.reviewWeekly, 830, 70, 3),
    ]
    return { far, cutX, fc, up, dn, layers, back }
  }, [])
  const close = (pts: [number, number][]) => `${curve(pts)} L${X1},${H} L${X0},${H} Z`
  const band = `${curve(geo.up)} L${geo.dn.at(-1)![0]},${geo.dn.at(-1)![1]} ${curve([...geo.dn].reverse()).replace(/^M[^C]+/, '')} Z`

  // Parallax: distant layers lag behind the scroll, near ones travel with the page.
  const still = useMotionValue(0)
  const pr = (prefersReducedMotion() ? undefined : progress) ?? still
  const y0 = useTransform(pr, [0, 1], [0, 230])
  const y1 = useTransform(pr, [0, 1], [0, 170])
  const y2 = useTransform(pr, [0, 1], [0, 120])
  const y3 = useTransform(pr, [0, 1], [0, 75])
  const y4 = useTransform(pr, [0, 1], [0, 40])
  const y5 = useTransform(pr, [0, 1], [0, 0])
  const ys = [y1, y2, y3, y4, y5]

  const draw = (i: number) => (prefersReducedMotion() ? { initial: false as const } : { initial: { pathLength: 0, opacity: 0 }, animate: { pathLength: 1, opacity: 1 }, transition: { duration: 2.4, delay: 0.25 + i * 0.18, ease: EASE } })
  const rise = (i: number) => (prefersReducedMotion() ? { initial: false as const } : { initial: { opacity: 0, y: 24 }, animate: { opacity: 1, y: 0 }, transition: { duration: 1.6, delay: 0.1 + i * 0.14, ease: EASE } })
  const id = `hz-${useSvgId()}`

  return (
    <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="xMidYMax slice" className={`block h-full w-full ${className}`} aria-hidden>
      <defs>
        {p.crest.map((c, i) => (
          <linearGradient key={i} id={`${id}-l${i}`} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor={c} /><stop offset={i === 4 ? '0.55' : '0.75'} stopColor={p.base[i]} />
          </linearGradient>
        ))}
        <radialGradient id={`${id}-sun`} cx="0.5" cy="0.5" r="0.5">
          <stop offset="0" stopColor={variant === 'dawn' ? '#fff3e6' : variant === 'night' ? '#9fe9dc' : '#e7b6a0'} stopOpacity={variant === 'dawn' ? 0.95 : variant === 'night' ? 0.16 : 0.5} />
          <stop offset="0.35" stopColor={variant === 'dawn' ? '#f6dccb' : variant === 'night' ? '#2b6f6a' : '#a77d7a'} stopOpacity={variant === 'night' ? 0.12 : 0.45} />
          <stop offset="1" stopColor={variant === 'dawn' ? '#f2d9c9' : variant === 'night' ? '#0d1116' : '#6e5d68'} stopOpacity="0" />
        </radialGradient>
        <linearGradient id={`${id}-mist`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor={p.band} stopOpacity="0" /><stop offset="0.5" stopColor={p.band} stopOpacity={variant === 'dawn' ? 0.55 : variant === 'night' ? 0.1 : 0.18} /><stop offset="1" stopColor={p.band} stopOpacity="0" />
        </linearGradient>
        <linearGradient id={`${id}-ghost`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor={p.crest[0]} stopOpacity="0.38" /><stop offset="0.6" stopColor={p.base[0]} stopOpacity="0" />
        </linearGradient>
        <filter id={`${id}-dof`}><feGaussianBlur stdDeviation="1.6" /></filter>
        <filter id={`${id}-soft`} x="-10%" y="-40%" width="120%" height="180%"><feGaussianBlur stdDeviation="5" /></filter>
        <filter id={`${id}-haze`} x="-10%" y="-100%" width="120%" height="300%"><feGaussianBlur stdDeviation="14" /></filter>
      </defs>

      {/* Sun or afterglow, low behind the far ridge */}
      <m.g style={{ y: y0 }}>
        <circle className="sun" cx="1080" cy="470" r="420" fill={`url(#${id}-sun)`} />
        {variant === 'dawn' && <circle cx="1080" cy="452" r="34" fill="#fbeee3" opacity="0.9" />}
        {variant === 'night' && <><circle cx="1320" cy="120" r="18" fill="#bfeee6" opacity="0.05" /><circle cx="1320" cy="120" r="7" fill="#e9eef0" opacity="0.75" /></>}
        {variant !== 'dawn' && Array.from({ length: 70 }, (_, i) => {
          const x = (i * 977) % W, yy = 30 + ((i * 431) % 360)
          return <circle key={i} cx={x} cy={yy} r={i % 7 === 0 ? 1.6 : 1} fill="#e9e4ea" opacity={(0.25 + ((i * 37) % 50) / 100) * (variant === 'night' ? 0.55 : 1)} />
        })}
      </m.g>

      {/* The farthest range: weekly delivery times, nearly lost in the haze */}
      <m.g style={{ y: y0 }}>
        <m.path d={close(geo.back)} fill={p.base[0]} opacity={variant === 'dawn' ? 0.75 : 0.6} filter={`url(#${id}-dof)`} {...rise(0)} />
      </m.g>

      {/* Far ridge: weekly orders, ending in the backtest of the last known weeks */}
      <m.g style={{ y: ys[0] }}>
        <m.path d={close(geo.far)} fill={`url(#${id}-l0)`} filter={`url(#${id}-dof)`} {...rise(0)} />
        <m.path d={`${curve(geo.fc)} L${geo.fc.at(-1)![0]},${H} L${geo.cutX},${H} Z`} fill={`url(#${id}-ghost)`} {...rise(0.5)} />
        <m.path d={band} fill={p.band} opacity={variant === 'dawn' ? 0.62 : variant === 'night' ? 0.16 : 0.22} filter={`url(#${id}-soft)`} {...rise(1)} />
        <m.path d={curve(geo.up)} fill="none" stroke={p.band} strokeOpacity={variant === 'dawn' ? 0.9 : variant === 'night' ? 0.35 : 0.3} strokeWidth="1" {...rise(1.2)} />
        <m.path d={curve(geo.far)} fill="none" stroke={p.rim} strokeWidth="1.5" {...draw(0)} />
        <m.path d={curve(geo.fc)} fill="none" stroke={p.dash} strokeWidth="2.4" strokeLinecap="round" strokeDasharray="0.5 9" {...rise(1.5)} />
        <circle cx={geo.cutX} cy={geo.far.at(-1)![1]} r="4" fill={variant === 'night' ? '#e8c37a' : p.dash} />
        {variant === 'night' && <m.path d={curve(geo.fc)} fill="none" stroke="#e8c37a" strokeOpacity=".7" strokeWidth="2" strokeLinecap="round" strokeDasharray="0.5 27" strokeDashoffset="-4.5" {...rise(1.6)} />}
        <circle cx={geo.fc.at(-1)![0]} cy={geo.fc.at(-1)![1]} r="3" fill="none" stroke={variant === 'night' ? '#e8c37a' : p.dash} strokeWidth="1.5" />
        {labels && (
          <m.g {...rise(3)} className="max-[699px]:hidden min-[1650px]:hidden">
            {/* Anchored by its end, so it stays inside the visible slice on a tablet. The scene scales with the width and the hero text does not: below 700px it is cut by the screen edge and over the note, from 1650px up it lands on the form. Hidden in both. */}
            <line x1={geo.fc[2][0]} x2={geo.fc[2][0]} y1={geo.up[2][1] - 14} y2={geo.up[2][1] - 54} stroke={p.label} strokeOpacity=".35" />
            <text x={geo.fc[2][0]} y={geo.up[2][1] - 64} textAnchor="end" fill={p.label} fillOpacity="1" fontSize="14" fontWeight="500" letterSpacing="-0.01em">Historical backtest, nominal 80% band</text>
          </m.g>
        )}
      </m.g>

      <rect className="mist-slow" x={X0 - 80} y="430" width={W + 220} height="200" fill={`url(#${id}-mist)`} filter={`url(#${id}-haze)`} />

      {geo.layers.map((pts, i) => (
        <m.g key={i} style={{ y: ys[i + 1] }}>
          <m.path d={close(pts)} fill={`url(#${id}-l${i + 1})`} {...rise(i + 1)} />
          <m.path d={curve(pts)} fill="none" stroke={p.rim} strokeOpacity={0.8 - i * 0.18} strokeWidth="1" {...draw(i + 1)} />
          {i < 3 && <rect className={i % 2 ? 'mist' : 'mist-slow'} x={X0 - 80} y={560 + i * 70} width={W + 220} height="150" fill={`url(#${id}-mist)`} filter={`url(#${id}-haze)`} opacity={0.8 - i * 0.15} />}
        </m.g>
      ))}
    </svg>
  )
}

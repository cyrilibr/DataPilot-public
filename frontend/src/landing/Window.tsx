import { useScroll, useTransform } from 'motion/react'
import * as m from 'motion/react-m'
import { AnimatePresence } from 'motion/react'
import { useMemo, useRef, type ReactNode } from 'react'
import { validated } from '../api/validate'
import { Overview } from '../components/Overview'
import { BrandMark, WORKSPACES } from '../components/workspaces'
import { Icons, useWidth } from '../components/ui'
import { EASE, prefersReducedMotion } from '../lib/motion'
import { createMockApi } from '../mock/api'
import { EvidenceProvider } from '../state/evidence'
import { announce, AnswerBody, usePlayback } from './Answer'
import type { Answer } from './data'

const INNER = 1200

/** Sets --mx and --my on the element under the pointer, for the .lit glow. */
export const light = (e: React.PointerEvent<HTMLElement>) => {
  const r = e.currentTarget.getBoundingClientRect()
  e.currentTarget.style.setProperty('--mx', `${e.clientX - r.left}px`)
  e.currentTarget.style.setProperty('--my', `${e.clientY - r.top}px`)
}

/** Application chrome: a quiet title bar with the address, then the app itself. It follows the page theme unless `theme` pins one. */
export function Chrome({ path, children, className = '', theme }: { path: string; children: ReactNode; className?: string; theme?: 'light' | 'dark' }) {
  return (
    <div data-theme={theme} onPointerMove={light} className={`lit overflow-hidden rounded-[14px] bg-bg text-ink [box-shadow:0_0_0_1px_rgb(26_36_49/0.08),inset_0_1px_0_var(--rim),0_50px_100px_-30px_rgb(26_36_49/0.45),0_18px_36px_-18px_rgb(26_36_49/0.25)] dark:[box-shadow:0_0_0_1px_rgb(255_255_255/0.07),inset_0_1px_0_rgb(255_255_255/0.06),0_50px_100px_-30px_rgb(0_0_0/0.8),0_0_80px_-30px_rgb(45_212_191/0.18)] ${className}`}>
      <div aria-hidden inert className="relative flex h-10 items-center border-b border-line bg-frame/80 px-4">
        <span className="flex gap-1.5" aria-hidden>{[0, 1, 2].map((i) => <span key={i} className="size-[11px] rounded-full bg-edge/70" />)}</span>
        <span className="num absolute left-1/2 -translate-x-1/2 text-[12px] text-ink3">{path}</span>
      </div>
      {children}
    </div>
  )
}

function Sidebar() {
  return (
    <div className="flex flex-col bg-frame px-3 pt-4" aria-hidden inert>
      <div className="flex items-center gap-2.5 px-2"><BrandMark size={24} /><span className="text-[14px] font-medium tracking-[-0.02em]">DataPilot</span></div>
      <div className="mt-4 flex h-8 items-center gap-2 rounded-lg border border-line bg-panel px-2.5 text-[12px] text-ink3">{Icons.search}Search<span className="ml-auto"><kbd>⌘K</kbd></span></div>
      {(['Analyze', 'Operate', 'Trust'] as const).map((g) => (
        <div key={g} className="mt-5">
          <p className="m-0 px-2 pb-1.5 text-[11.5px] font-medium text-ink3">{g}</p>
          {WORKSPACES.filter((w) => w.group === g).map((w) => (
            <div key={w.route} className={`flex h-8 items-center gap-2.5 rounded-lg px-2 text-[13px] ${w.route === 'overview' ? 'surface font-medium text-ink' : 'text-ink2'}`}>
              <span className={`[&_svg]:size-4 ${w.route === 'overview' ? 'text-accent' : 'text-ink3'}`}>{w.icon}</span>{w.nav}
              {!w.live && <span className="ml-auto text-[11px] text-ink3">Not connected</span>}
            </div>
          ))}
        </div>
      ))}
    </div>
  )
}

/** The real Executive overview, mounted on the synthetic mock API, inside a window that straightens as you scroll. */
export function HeroWindow({ asked, onClose }: { asked: Answer | null; onClose: () => void }) {
  const api = useMemo(() => validated(createMockApi(undefined, { latency: 160 })), [])
  const outer = useRef<HTMLDivElement>(null)
  const width = useWidth(outer, INNER)
  const scale = Math.min(1, width / INNER)
  const { scrollYProgress } = useScroll({ target: outer, offset: ['start end', 'start 0.18'] })
  const rotateX = useTransform(scrollYProgress, [0, 1], [24, 0])
  const lift = useTransform(scrollYProgress, [0, 1], [0.9, 1])
  const play = usePlayback(asked?.question ?? '', !!asked)
  const still = prefersReducedMotion()
  return (
    <div ref={outer} className="relative mx-auto w-full max-w-[1200px]" style={{ height: 760 * scale }}>
      {/* The one place the finished answer is announced: it stays mounted and empty, and is filled once when playback completes. */}
      <p role="status" className="sr-only">{asked && play.step >= 2 ? announce(asked) : ''}</p>
      {/* Plain CSS scale fits the 1200 px window to narrow screens; the motion layer inside only tilts and lifts it. */}
      <div className="absolute left-1/2 top-0 -ml-[600px]" style={{ width: INNER, transform: `scale(${scale})`, transformOrigin: 'top center', perspective: 2200 }}>
      <m.div
        style={{ scale: still ? 1 : lift, rotateX: still ? 0 : rotateX, transformOrigin: 'top center' }}
        initial={prefersReducedMotion() ? false : { opacity: 0, y: 80 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 1.4, delay: 0.5, ease: EASE }}
      >
        <Chrome path="localhost/app#overview">
          <div className="relative grid h-[720px] grid-cols-[216px_minmax(0,1fr)]">
            <Sidebar />
            <div className="relative overflow-hidden rounded-tl-[12px] border-l border-t border-line bg-bg">
              {/* A picture of the Overview: inert and hidden from assistive technology. The answer panel below is the live part. */}
              <div inert aria-hidden>
                <div className="flex h-12 items-center gap-2 border-b border-line px-6 text-[13px]"><span className="text-ink3">Analyze</span><span aria-hidden className="text-edge">/</span><span className="font-medium">Executive overview</span></div>
                <div className="px-7 pt-5">
                  <EvidenceProvider><Overview api={api} mode="mock" /></EvidenceProvider>
                </div>
              </div>
              <div aria-hidden className="pointer-events-none absolute inset-x-0 bottom-0 h-40 bg-gradient-to-t from-bg via-bg/80 to-transparent" />
              <AnimatePresence>
                {asked && (
                  <m.aside
                    key={asked.question} aria-label="Answer"
                    initial={prefersReducedMotion() ? false : { opacity: 0, x: 40 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: 30 }} transition={{ duration: 0.7, ease: EASE }}
                    className="absolute bottom-3 right-3 top-3 w-[420px] overflow-hidden rounded-[14px] border border-white/60 bg-panel/85 dark:border-white/10 p-6 backdrop-blur-xl [box-shadow:inset_0_1px_0_var(--rim),0_30px_60px_-20px_rgb(26_36_49/0.35)]"
                  >
                    <div className="flex items-center justify-between">
                      <span className="flex items-center gap-2 text-[12.5px] font-medium text-ink3"><span className="text-accent [&_svg]:size-4">{Icons.copilot}</span>Copilot</span>
                      <button type="button" onClick={onClose} aria-label="Close the answer" className="grid size-7 place-items-center rounded-md text-ink3 transition hover:bg-hover hover:text-ink [&_svg]:size-4">{Icons.close}</button>
                    </div>
                    <p className="m-0 mt-4 text-[19px] font-medium leading-snug tracking-[-0.02em] text-ink">{play.shown}{play.step < 1 && <span className="caret ml-0.5 inline-block h-5 w-[2px] translate-y-1 bg-accent" />}</p>
                    <AnswerBody a={asked} step={play.step} />
                  </m.aside>
                )}
              </AnimatePresence>
            </div>
          </div>
        </Chrome>
      </m.div>
      </div>
    </div>
  )
}


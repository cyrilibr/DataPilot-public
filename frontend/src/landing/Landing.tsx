import { useScroll } from 'motion/react'
import * as m from 'motion/react-m'
import { useEffect, useId, useRef, useState } from 'react'
import { OfflineDemo } from '../components/OfflineDemo'
import { BrandMark } from '../components/workspaces'
import { Icons } from '../components/ui'
import { useTheme, type Theme } from '../state/useTheme'
import { appHref, HOME, OFFLINE } from '../lib/links'
import { capture, EASE, prefersReducedMotion } from '../lib/motion'
import { Chapters, reveal } from './Chapters'
import { answer, SUGGESTED, type Answer } from './data'
import { copilotReplay } from './mode'
import { Scene } from './Scene'
import { HeroWindow } from './Window'

const enter = (d: number) => (prefersReducedMotion() ? { initial: false as const } : { initial: { opacity: 0, y: 18, filter: 'blur(8px)' }, animate: { opacity: 1, y: 0, filter: 'blur(0px)' }, transition: { duration: 1.1, delay: d, ease: EASE } })

function Nav({ dark, theme, onTheme }: { dark: boolean; theme: Theme; onTheme: () => void }) {
  const [scrolled, setScrolled] = useState(false)
  useEffect(() => {
    const on = () => setScrolled(window.scrollY > 24)
    on(); window.addEventListener('scroll', on, { passive: true })
    return () => window.removeEventListener('scroll', on)
  }, [])
  // Over the slate chapters of the light theme the nav turns light; the dark theme is light text throughout.
  const night = dark || theme === 'dark'
  const link = `rounded-lg px-3 py-1.5 text-[14px] transition-colors ${night ? 'text-[#c2cad4] hover:text-white' : 'text-[#46525f] hover:text-[#1a2431]'}`
  return (
    <header className={`fixed inset-x-0 top-0 z-50 transition-[background-color,box-shadow,backdrop-filter] duration-500 ${scrolled ? (dark && theme === 'light' ? 'bg-[#1b222c]/70 shadow-[0_1px_0_rgb(255_255_255/0.06)] backdrop-blur-xl' : 'bg-[var(--l-nav)] shadow-[0_1px_0_var(--l-nav-line)] backdrop-blur-xl') : ''}`}>
      <nav aria-label="Main" className="mx-auto flex h-16 max-w-[1280px] items-center gap-6 px-6 md:px-10">
        <a href={HOME} className={`flex items-center gap-2.5 text-[16px] font-medium tracking-[-0.02em] ${night ? 'text-[#eef0f2]' : 'text-[#1a2431]'}`}><BrandMark size={26} />DataPilot</a>
        <div className="ml-6 hidden items-center gap-1 md:flex">
          <a className={link} href="#morning">Overview</a><a className={link} href="#ask">Copilot</a><a className={link} href="#backtest">Backtest</a><a className={link} href="#proof">Evidence</a>
          {OFFLINE && <OfflineDemo className={link} />}
        </div>
        <button type="button" onClick={onTheme} aria-label={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
          className={`ml-auto grid size-9 place-items-center rounded-full transition hover:bg-white/10 active:scale-95 [&_svg]:size-[17px] ${night ? 'text-[#c2cad4] hover:text-white' : 'text-[#46525f] hover:bg-[#1a2431]/5 hover:text-[#1a2431]'}`}>{theme === 'dark' ? Icons.sun : Icons.moon}</button>
        <a href={appHref('overview')} className={`rounded-full px-4 py-2 text-[14px] font-medium transition active:scale-[0.97] ${dark && theme === 'light' ? 'bg-[#eef0f2] text-[#1a2431] hover:bg-white' : 'cta'}`}>Open DataPilot</a>
      </nav>
    </header>
  )
}

/** A question field: the page plays the answer inside the product below. */
function AskField({ onAsk, tone = 'light' }: { onAsk: (q: string) => void; tone?: 'light' | 'night' }) {
  const [q, setQ] = useState('')
  const [hint, setHint] = useState(0)
  const id = useId()
  useEffect(() => { if (prefersReducedMotion()) return; const t = setInterval(() => setHint((h) => (h + 1) % SUGGESTED.length), 3600); return () => clearInterval(t) }, [])
  return (
    <form onSubmit={(e) => { e.preventDefault(); onAsk(q || SUGGESTED[hint]) }} className="mx-auto w-full max-w-[540px]">
      <div className={`group flex h-[54px] items-center rounded-full p-1.5 pl-5 backdrop-blur-xl transition focus-within:ring-4 ${tone === 'night' ? 'bg-white/[0.04] ring-[#2dd4bf]/15 [box-shadow:inset_0_0_0_1px_rgb(255_255_255/0.09),inset_0_1px_0_rgb(255_255_255/0.06),0_20px_40px_-20px_rgb(0_0_0/0.8)]' : 'bg-white/55 ring-[#33507a]/12 [box-shadow:inset_0_0_0_1px_rgb(255_255_255/0.8),0_1px_2px_rgb(26_36_49/0.06),0_12px_30px_-14px_rgb(26_36_49/0.3)]'}`}>
        <label htmlFor={id} className="sr-only">Type one of the scripted example questions</label>
        <input id={id} value={q} onChange={(e) => setQ(e.target.value)} placeholder={SUGGESTED[hint]} autoComplete="off"
          className={`min-w-0 flex-1 bg-transparent text-[15.5px] outline-none ${tone === 'night' ? 'text-white placeholder:text-[#9aa5b2]' : 'text-[#1a2431] placeholder:text-[var(--l-ink3)]'}`} />
        <button type="submit" className="cta h-full shrink-0 rounded-full px-5 text-[14.5px] font-medium transition active:scale-[0.97]">Ask DataPilot</button>
      </div>
    </form>
  )
}

function Hero({ theme }: { theme: Theme }) {
  const [asked, setAsked] = useState<Answer | null>(() => (capture ? answer(SUGGESTED[0]) : null))
  const section = useRef<HTMLElement>(null)
  const win = useRef<HTMLDivElement>(null)
  const { scrollYProgress } = useScroll({ target: section, offset: ['start start', 'end start'] })
  const ask = (q: string) => {
    setAsked(answer(q))
    const top = (win.current?.getBoundingClientRect().top ?? 0) + window.scrollY - 96
    window.scrollTo({ top, behavior: prefersReducedMotion() ? 'auto' : 'smooth' })
  }
  return (
    <section ref={section} aria-label="DataPilot" className="relative overflow-hidden pb-24"
      style={{ background: 'var(--l-sky)' }}>
      <div aria-hidden className="pointer-events-none absolute inset-x-0 top-[230px] h-[900px]">
        <Scene variant={theme === 'dark' ? 'night' : 'dawn'} progress={scrollYProgress} />
      </div>
      <div aria-hidden className="pointer-events-none absolute inset-x-0 top-[900px] h-[360px] bg-[linear-gradient(180deg,transparent,color-mix(in_srgb,var(--l-fog)_85%,transparent)_50%,var(--l-fog))]" />
      <div className="relative px-6 pt-[150px] text-center">
        <m.h1 {...enter(0.1)} className="mx-auto m-0 max-w-[900px] text-balance text-[clamp(44px,5.6vw,76px)] font-medium leading-[1.02] tracking-[-0.042em] text-[var(--l-ink)]">See your sales and the data behind key figures</m.h1>
        <m.p {...enter(0.25)} className="mx-auto m-0 mt-6 max-w-[560px] text-[19px] leading-[1.5] text-[var(--l-ink2)]">Try a scripted example question. Each answer comes with its chart and the synthetic fixture it was read from.</m.p>
        <m.div {...enter(0.4)} className="mt-9"><AskField onAsk={ask} tone={theme === 'dark' ? 'night' : 'light'} /></m.div>
        <m.p {...enter(0.5)} className="m-0 mt-3 text-[13px] font-medium text-[var(--l-ink2)]">Fixture-only demo: scripted examples on deterministic synthetic data, not real sales. Nothing is sent anywhere.</m.p>
        <m.p {...enter(0.55)} className="m-0 mt-3 flex flex-wrap justify-center gap-2 text-[13.5px]">
          {SUGGESTED.map((s) => <button key={s} type="button" onClick={() => ask(s)} className="rounded-full bg-[var(--l-chip)] px-3 py-1.5 text-[var(--l-ink2)] backdrop-blur-md transition hover:text-[var(--l-hover)]">{s}</button>)}
        </m.p>
      </div>
      <div ref={win} className="relative mt-[150px] px-4 md:mt-[330px] md:px-8">
        <HeroWindow asked={asked} onClose={() => setAsked(null)} />
      </div>
    </section>
  )
}

function Close({ theme }: { theme: Theme }) {
  const replay = copilotReplay()
  const ref = useRef<HTMLElement>(null)
  const { scrollYProgress } = useScroll({ target: ref, offset: ['start end', 'end end'] })
  return (
    <section ref={ref} aria-label="Start" data-tone="dark" className="relative overflow-hidden pt-40"
      style={{ background: 'var(--l-close)' }}>
      <div className="relative z-10 px-6 text-center">
        <m.h2 {...reveal()} className="mx-auto m-0 max-w-[820px] text-[clamp(40px,5vw,68px)] font-medium leading-[1.03] tracking-[-0.04em] text-[#eef0f2]">Start with the question you have today.</m.h2>
        <m.p {...reveal(0.1)} className="mx-auto m-0 mt-6 max-w-[520px] text-[18px] leading-[1.55] text-[#aeb8c4]">DataPilot runs on your machine, reads a published snapshot and shows its work.</m.p>
        <m.div {...reveal(0.2)} className="mt-10">
          <a href={replay ? appHref('copilot', true) : appHref('overview')} className={`inline-flex h-[54px] items-center rounded-full px-7 text-[15.5px] font-medium transition active:scale-[0.97] ${theme === 'dark' ? 'cta' : 'bg-[#eef0f2] text-[#1a2431] hover:bg-white'}`}>{replay ? 'Open Copilot demo' : 'Open the Executive overview'}</a>
          <p className="m-0 mt-3 text-[13.5px] text-[#aeb8c4]">{replay ? 'Opens the workspace in fixture replay: only the recorded examples are answered.' : 'Opens the workspace on your published data. The AI Copilot is not connected in this build.'}</p>
        </m.div>
        {replay && <m.a {...reveal(0.3)} href={appHref('overview')} className="mt-5 inline-block text-[14px] font-medium text-[#c8d6ea] underline-offset-4 dark:text-[#5eead4] hover:underline">Or open the Executive overview</m.a>}
      </div>
      <div aria-hidden className="pointer-events-none relative -mt-24 h-[620px]"><Scene variant={theme === 'dark' ? 'night' : 'dusk'} progress={scrollYProgress} labels={false} /></div>
    </section>
  )
}

function Footer() {
  return (
    <footer data-tone="dark" className="bg-[var(--l-foot)] px-6 pb-12 pt-6 text-[13px] text-[#8a95a2] md:px-10">
      <div className="mx-auto flex max-w-[1280px] flex-wrap items-center gap-x-8 gap-y-4 border-t border-white/[0.07] pt-8">
        <span className="flex items-center gap-2.5 font-medium text-[#d6dce2]"><BrandMark size={22} />DataPilot</span>
        <span>Retail analytics that shows its work. Synthetic demo data on this page.</span>
        {OFFLINE && <OfflineDemo className="hover:text-white" />}
        <span className="ml-auto flex gap-6"><a className="hover:text-white" href={appHref('overview')}>Overview</a><a className="hover:text-white" href={appHref('forecasting')}>Forecasting Lab</a>{copilotReplay() && <a className="hover:text-white" href={appHref('copilot', true)}>AI Copilot</a>}</span>
      </div>
    </footer>
  )
}

const CHAPTERS = [['morning', 'Morning'], ['ask', 'Question'], ['backtest', 'Backtest'], ['proof', 'Proof']] as const

/** A quiet rail beside the chapters: four marks, the current one drawn as a short crest. */
function Rail({ active, night }: { active: number; night: boolean }) {
  return (
    <nav aria-label="Chapters" className={`fixed left-3 top-1/2 z-40 hidden -translate-y-1/2 flex-col gap-3 rounded-2xl px-2.5 py-3 backdrop-blur-md transition-[opacity,visibility] duration-700 2xl:flex ${night ? 'bg-[#10151c]/90' : 'bg-[var(--l-chip)]'} ${active < 0 ? 'invisible opacity-0' : 'visible opacity-100'}`}>
      {CHAPTERS.map(([id, label], i) => (
        <a key={id} href={`#${id}`} aria-current={i === active ? 'step' : undefined} className={`group flex items-center gap-3 text-[12.5px] transition-colors ${night ? 'text-[#d4dae2] hover:text-white' : 'text-[var(--l-ink2)] hover:text-[var(--l-hover)]'}`}>
          <svg width="22" height="10" viewBox="0 0 22 10" aria-hidden className="overflow-visible">
            <path d={i === active ? 'M1 8 L6 4 L10 6 L15 1.5 L21 5' : 'M1 5 H21'} fill="none" stroke="currentColor" strokeWidth={i === active ? 1.6 : 1.2} strokeLinecap="round" strokeLinejoin="round" style={{ transition: 'd .6s cubic-bezier(.22,1,.36,1)' }} />
          </svg>
          <span className={`transition-all duration-500 ${i === active ? 'translate-x-0 opacity-100' : '-translate-x-1 opacity-0 group-hover:translate-x-0 group-hover:opacity-100 group-focus-visible:translate-x-0 group-focus-visible:opacity-100'}`}>{label}</span>
        </a>
      ))}
    </nav>
  )
}

/** The landing page, direction HORIZON: dawn at the top, slate dusk at the bottom, and the sales curve as the land between. */
export default function Landing() {
  const { theme, toggle } = useTheme()
  const [dark, setDark] = useState(false)
  const [active, setActive] = useState(-1)
  const [railNight, setRailNight] = useState(false)
  useEffect(() => {
    const on = () => {
      setDark([...document.querySelectorAll('[data-tone=dark]')].some((el) => { const r = el.getBoundingClientRect(); return r.top <= 32 && r.bottom >= 32 }))
      const mid = window.innerHeight / 2
      // The rail sits at mid-height, so its tone follows the chapter there, not the one under the nav.
      setRailNight([...document.querySelectorAll('[data-tone=dark]')].some((el) => { const r = el.getBoundingClientRect(); return r.top <= mid && r.bottom >= mid }))
      setActive(CHAPTERS.findIndex(([id]) => { const r = document.getElementById(id)?.getBoundingClientRect(); return !!r && r.top <= mid && r.bottom >= mid }))
    }
    on(); window.addEventListener('scroll', on, { passive: true })
    return () => window.removeEventListener('scroll', on)
  }, [])
  return (
    <div className="horizon min-h-dvh">
      <div aria-hidden className="grain" />
      <a href="#morning" className="sr-only z-[80] rounded-lg bg-white px-4 py-2 text-[14px] font-medium focus:not-sr-only focus:fixed focus:left-3 focus:top-3">Skip to content</a>
      <Nav dark={dark} theme={theme} onTheme={toggle} />
      <Rail active={active} night={railNight && theme === 'light'} />
      <main>
        <Hero theme={theme} />
        <Chapters />
        <Close theme={theme} />
      </main>
      <Footer />
    </div>
  )
}

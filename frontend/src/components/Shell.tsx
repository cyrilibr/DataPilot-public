import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useEvidence, useMedia } from '../state/evidence'
import type { Theme } from '../state/useTheme'
import { CommandPalette, type Command } from './CommandPalette'
import { EvidencePanel } from './EvidencePanel'
import * as motion from 'motion/react-m'
import { HOME, OFFLINE } from '../lib/links'
import { capture, EASE } from '../lib/motion'
import { OfflineDemo } from './OfflineDemo'
import { Icons } from './ui'
import { BrandMark, WORKSPACES, type Route } from './workspaces'

export { BrandMark, routeFromHash, WORKSPACES } from './workspaces'
export type { Route, Workspace } from './workspaces'

const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform)

export type CopilotNavStatus = 'fixture' | 'not_connected'

export function Shell({ route, theme, onToggleTheme, copilotStatus = 'not_connected', children }: { route: Route; theme: Theme; onToggleTheme: () => void; copilotStatus?: CopilotNavStatus; children: ReactNode }) {
  const [menuState, setMenu] = useState(false)
  const lg = useMedia('(min-width: 64rem)')
  if (lg && menuState) setMenu(false) // the drawer only exists below lg; crossing it dismisses the drawer for good
  const menu = menuState && !lg
  const [palette, setPalette] = useState(false)
  const ev = useEvidence()
  const main = useRef<HTMLElement>(null)
  const menuButton = useRef<HTMLButtonElement>(null)
  const firstRoute = useRef(route)
  const dark = theme === 'dark'
  const sheet = ev.open && !ev.wide && !!ev.source
  const workspace = WORKSPACES.find((w) => w.route === route)!

  // Ctrl/Cmd+K anywhere; the browser binds it to its own search, so it is claimed explicitly. While the menu is open it
  // handles the shortcut itself (closing, with focus restored) and marks the event handled.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!e.defaultPrevented && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); setPalette(true) }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  // A route change closes the phone menu and moves focus to the new workspace, as a page load would. Focus waits for
  // the render that removes `inert` from main, so it is applied in the effect below.
  const pendingFocus = useRef(false)
  useEffect(() => {
    if (route === firstRoute.current) return
    firstRoute.current = route
    pendingFocus.current = true
    setMenu(false)
    window.scrollTo?.({ top: 0 })
  }, [route])

  // The phone drawer: focus moves in on open and back to the menu button on close, unless a route change is taking it
  // to main or the evidence sheet replaced the drawer and holds focus itself.
  const wasOpen = useRef(false)
  useEffect(() => {
    if (!menu) {
      if (wasOpen.current && !pendingFocus.current && !sheet) menuButton.current?.focus()
      wasOpen.current = false
      return
    }
    wasOpen.current = true
    document.querySelector<HTMLElement>('#sidebar a[aria-current]')?.focus()
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !e.defaultPrevented) setMenu(false) }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [menu, sheet])

  // Narrowing below lg turns the sidebar into a closed, inert drawer; focus left inside it would be dropped to the body.
  useEffect(() => {
    if (!lg && document.getElementById('sidebar')?.contains(document.activeElement)) main.current?.focus({ preventScroll: true })
  }, [lg])

  useEffect(() => {
    if (pendingFocus.current && !menu) { pendingFocus.current = false; main.current?.focus({ preventScroll: true }) }
  })

  const go = (r: Route) => () => { window.location.hash = r }
  const workspaceBadge = (w: (typeof WORKSPACES)[number]): string | undefined => {
    if (w.route === 'copilot') return copilotStatus === 'fixture' ? 'Fixture' : 'Not connected'
    return undefined
  }
  const workspaceCommandMeta = (w: (typeof WORKSPACES)[number]): string | undefined => {
    if (w.route === 'copilot') {
      const status = copilotStatus === 'fixture' ? 'Fixture replay' : 'Not connected'
      return w.route === route ? `Current · ${status}` : status
    }
    return w.route === route ? 'Current' : undefined
  }
  const commands: Command[] = [
    ...WORKSPACES.map((w) => ({ id: w.route, label: w.label, group: 'Workspaces', icon: w.icon, meta: workspaceCommandMeta(w), run: go(w.route) })),
    { id: 'theme', label: dark ? 'Switch to light theme' : 'Switch to dark theme', group: 'Preferences', icon: dark ? Icons.sun : Icons.moon, keywords: 'appearance dark light mode', run: onToggleTheme },
    ...(ev.source ? [{ id: 'evidence', label: ev.open ? 'Hide evidence panel' : 'Show evidence panel', group: 'View', icon: Icons.panel, keywords: 'inspect provenance details', run: () => { setMenu(false); ev.setOpen(!ev.open) } }] : []),
  ]

  const iconButton = 'grid size-9 shrink-0 place-items-center rounded-lg text-ink2 transition hover:bg-hover hover:text-ink active:scale-95'
  return (
    <div className="min-h-dvh bg-frame lg:grid lg:grid-cols-[248px_minmax(0,1fr)]">
      <a href="#main" onClick={(e) => { e.preventDefault(); main.current?.focus() }} className="sr-only z-[60] rounded-lg bg-panel px-4 py-2 text-[14px] font-medium focus:not-sr-only focus:fixed focus:left-3 focus:top-3">Skip to content</a>

      {menu && <div aria-hidden className="fixed inset-0 z-40 bg-scrim lg:hidden" onClick={() => setMenu(false)} />}
      <aside
        id="sidebar"
        aria-label="Workspaces"
        // Below lg a closed drawer is off-screen and inert (no focus, no accessibility tree). No visibility transition is
        // used: in Chromium it left the drawer's children hidden after opening under reduced motion.
        inert={sheet || (!menu && !lg) || undefined}
        className={`fixed inset-y-0 left-0 z-50 flex w-[272px] flex-col border-r border-line bg-frame lg:border-r-0 [transition:translate_300ms_cubic-bezier(0.22,1,0.36,1)] lg:sticky lg:top-0 lg:z-auto lg:h-dvh lg:w-auto lg:translate-x-0 ${menu ? 'translate-x-0' : '-translate-x-full'}`}
      >
        <div className="flex h-[60px] items-center gap-2.5 px-5">
          <a href={HOME} aria-label="DataPilot home" className="rounded-[9px] transition hover:brightness-110"><BrandMark /></a>
          <span className="leading-none">
            <span className="block text-[15px] font-medium tracking-[-0.02em]">DataPilot</span>
            <span className="mt-1 block text-[11.5px] text-ink3">Intelligence OS</span>
          </span>
          <button onClick={() => setMenu(false)} aria-label="Close menu" className={`${iconButton} ml-auto lg:hidden`}>{Icons.close}</button>
        </div>
        <nav aria-label="Primary" className="flex-1 overflow-y-auto overflow-x-hidden px-3 pb-4 pt-3">
          {(['Analyze', 'Operate', 'Trust'] as const).map((g) => (
            <div key={g} className="mb-5">
              <p className="m-0 px-3 pb-1.5 text-[11.5px] font-medium text-ink3">{g}</p>
              <ul className="m-0 grid list-none grid-cols-1 gap-0.5 p-0">
                {WORKSPACES.filter((w) => w.group === g).map((w) => {
                  const here = w.route === route
                  return (
                    <li key={w.route}>
                      <a
                        href={`#${w.route}`}
                        aria-current={here ? 'page' : undefined}
                        className={`relative flex min-h-[34px] items-center gap-2.5 rounded-[9px] px-3 text-[13.5px] transition-[background,color] duration-200 [&_svg]:size-[17px] ${here ? 'surface font-medium text-ink' : 'text-ink2 hover:bg-hover hover:text-ink'}`}
                      >
                        {here && <motion.span layoutId="nav-here" aria-hidden className="absolute inset-y-2 -left-3 w-[3px] rounded-r-full bg-accent" transition={{ type: 'spring', stiffness: 420, damping: 36 }} />}
                        <span className={here ? 'text-accent' : w.live ? '' : 'text-ink3'}>{w.icon}</span>
                        <span className="min-w-0 flex-1 truncate">{w.nav}</span>
                        {workspaceBadge(w) && <span className="text-[11px] text-ink3">{workspaceBadge(w)}</span>}
                      </a>
                    </li>
                  )
                })}
              </ul>
            </div>
          ))}
        </nav>
        <div className="mx-3 mb-3 rounded-[10px] bg-hover px-3.5 py-3 text-[11.5px] leading-relaxed text-ink3">
          Historical retail analytics from a published snapshot, not real-time data.
          {OFFLINE && <OfflineDemo className="mt-1.5 block font-medium text-accent hover:underline" />}
        </div>
      </aside>

      <div className="flex min-w-0 flex-col bg-bg [background-image:linear-gradient(180deg,color-mix(in_srgb,var(--bg),var(--sand)_26%)_0,var(--bg)_320px)] bg-no-repeat lg:my-2 lg:mr-2 lg:rounded-[14px] lg:border lg:border-line lg:[box-shadow:0_1px_2px_rgb(26_36_49/0.04),0_8px_28px_-16px_rgb(26_36_49/0.18)] lg:[overflow:clip]">
        <header inert={menu || sheet || undefined} className="sticky top-0 z-30 flex h-[57px] items-center gap-2 border-b border-line bg-bg/75 px-3 backdrop-blur-xl backdrop-saturate-150 md:px-6">
          <button ref={menuButton} onClick={() => setMenu(true)} aria-label="Open menu" aria-expanded={menu} aria-controls="sidebar" className={`${iconButton} lg:hidden`}>{Icons.menu}</button>
          <span className="flex min-w-0 items-center gap-2 text-[14px]">
            <span className="lg:hidden"><BrandMark size={24} /></span>
            <span className="hidden text-ink3 sm:inline">{workspace.group}</span>
            <span aria-hidden className="hidden text-edge sm:inline">/</span>
            <span className="truncate font-medium">{workspace.label}</span>
          </span>
          <button
            onClick={() => setPalette(true)}
            aria-keyshortcuts={isMac ? 'Meta+K' : 'Control+K'}
            aria-label="Search or jump to a workspace"
            className="surface ml-auto flex h-9 items-center gap-2.5 rounded-[10px] px-2.5 text-[13px] text-ink3 transition hover:border-edge hover:text-ink2 md:w-64"
          >
            {Icons.search}<span className="hidden md:inline">Search or jump to</span>
            <span className="ml-auto hidden gap-1 md:flex"><kbd>{isMac ? '⌘' : 'Ctrl'}</kbd><kbd>K</kbd></span>
          </button>
          {ev.source && (
            <button onClick={() => ev.setOpen(!ev.open)} aria-label={ev.open ? 'Hide evidence panel' : 'Show evidence panel'} aria-expanded={ev.open} aria-controls="evidence" className={`${iconButton} ${ev.open ? 'bg-accentsoft text-accent hover:bg-accentsoft hover:text-accent' : ''}`}>{Icons.panel}</button>
          )}
          <button onClick={onToggleTheme} aria-label={dark ? 'Switch to light theme' : 'Switch to dark theme'} className={iconButton}>{dark ? Icons.sun : Icons.moon}</button>
        </header>

        <div className="flex min-w-0 flex-1">
          <main ref={main} id="main" tabIndex={-1} inert={menu || sheet || undefined} className="mx-auto w-full min-w-0 max-w-[1240px] flex-1 px-4 pb-16 pt-6 outline-none md:px-10">
            <motion.div key={route} initial={capture ? false : { opacity: 0, y: 10, filter: 'blur(4px)' }} animate={{ opacity: 1, y: 0, filter: 'blur(0px)', transitionEnd: { filter: 'none' } }} transition={{ duration: 0.55, ease: EASE }}>{children}</motion.div>
          </main>
          <EvidencePanel />
        </div>
      </div>

      <CommandPalette open={palette} onClose={() => setPalette(false)} commands={commands} />
    </div>
  )
}

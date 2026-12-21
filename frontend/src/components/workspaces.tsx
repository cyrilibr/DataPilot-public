import type { ReactNode } from 'react'
import { useSvgId } from '../lib/svgId'
import { Icons } from './ui'

// The shared names of the workspaces and the brand mark. The landing imports them from here, so it never loads the Shell.
export type Route = 'overview' | 'forecasting' | 'copilot' | 'engineering' | 'quality' | 'monitoring' | 'catalog'

export interface Workspace { route: Route; label: string; nav: string; group: 'Analyze' | 'Operate' | 'Trust'; icon: ReactNode; live: boolean }

/** The workspaces of the Intelligence OS. `live: false` marks workspaces without a connected live backend client (AI Copilot). */
export const WORKSPACES: Workspace[] = [
  { route: 'overview', label: 'Executive overview', nav: 'Executive overview', group: 'Analyze', icon: Icons.overview, live: true },
  { route: 'forecasting', label: 'Forecasting Lab', nav: 'Forecasting Lab', group: 'Analyze', icon: Icons.forecast, live: true },
  { route: 'copilot', label: 'AI Copilot', nav: 'AI Copilot', group: 'Analyze', icon: Icons.copilot, live: false },
  { route: 'engineering', label: 'Data Engineering Studio', nav: 'Engineering', group: 'Operate', icon: Icons.engineering, live: true },
  { route: 'quality', label: 'Data Quality Center', nav: 'Quality Center', group: 'Operate', icon: Icons.quality, live: true },
  { route: 'monitoring', label: 'System Monitoring', nav: 'Monitoring', group: 'Operate', icon: Icons.monitoring, live: true },
  { route: 'catalog', label: 'Data Catalog', nav: 'Catalog', group: 'Trust', icon: Icons.catalog, live: true },
]

/** `#forecasting?model=ses` is the Forecasting Lab: a workspace may keep its selection after `?`. */
export const routeFromHash = (hash: string): Route => WORKSPACES.find((w) => `#${w.route}` === hash.split('?')[0])?.route ?? 'overview'

/** A ridge under a low sun: the Horizon mark. The near crest is a sales curve, the far one its forecast. */
export function BrandMark({ size = 28 }: { size?: number }) {
  const id = `bm-${useSvgId()}`
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden className="shrink-0">
      <defs><linearGradient id={id} x1="0" y1="0" x2="0" y2="1"><stop offset="0" style={{ stopColor: 'var(--bm-1)' }} /><stop offset="1" style={{ stopColor: 'var(--bm-2)' }} /></linearGradient></defs>
      <rect width="32" height="32" rx="9" fill={`url(#${id})`} />
      <circle cx="20.5" cy="12.5" r="3.6" style={{ fill: 'var(--bm-sun)' }} />
      <path d="M3 23.5l5.5-6.2 3.8 2.8 5.6-7.1 3.9 4.6 7.2-3.4V32H3z" fill="#f2f4f5" opacity=".42" />
      <path d="M3 26.6l6.4-4.3 4.6 1.9 5.8-4.6 9.2 3.6V32H3z" fill="#f2f4f5" />
      <rect width="32" height="32" rx="9" fill="none" stroke="#fff" strokeOpacity=".14" />
    </svg>
  )
}

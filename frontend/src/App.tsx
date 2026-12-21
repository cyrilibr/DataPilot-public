import { lazy, Suspense, useEffect, useSyncExternalStore } from 'react'
import type { CatalogApi } from './api/catalog-types'
import type { CopilotApi } from './api/copilot-types'
import type { LabApi } from './api/lab-types'
import type { OperationsApi } from './api/operations-types'
import type { QualityApi } from './api/quality-types'
import type { AnalyticsApi } from './api/types'
import { Catalog } from './components/Catalog'
import { Copilot } from './components/Copilot'
import { LabView } from './components/Lab'
import { Overview } from './components/Overview'
import { routeFromHash, Shell } from './components/Shell'
import { WORKSPACES } from './components/workspaces'
import { EvidenceProvider } from './state/evidence'
import { useLab } from './state/useLab'
import { useTheme } from './state/useTheme'

const Quality = lazy(() => import('./components/Quality').then((m) => ({ default: m.Quality })))
const Engineering = lazy(() => import('./components/Engineering').then((m) => ({ default: m.Engineering })))
const Monitoring = lazy(() => import('./components/Monitoring').then((m) => ({ default: m.Monitoring })))

const subscribe = (cb: () => void) => {
  window.addEventListener('hashchange', cb)
  window.addEventListener('popstate', cb)
  return () => {
    window.removeEventListener('hashchange', cb)
    window.removeEventListener('popstate', cb)
  }
}
const route = () => routeFromHash(window.location.hash)

function Lab({ api, mode }: { api: LabApi; mode: 'mock' | 'real' }) {
  return <LabView lab={useLab(api)} synthetic={mode === 'mock'} />
}

/** `catalog`, `quality`, and `operations` are absent only where no client is wired (older tests); each workspace then says so and sends nothing. `copilot` is absent unless a Copilot is connected; absent means the workspace says it is not enabled and sends nothing. */
export default function App({ api, lab, catalog, quality, operations, mode, copilot }: { api: AnalyticsApi; lab: LabApi; catalog?: CatalogApi; quality?: QualityApi; operations?: OperationsApi; mode: 'mock' | 'real'; copilot?: CopilotApi }) {
  const { theme, toggle } = useTheme()
  const current = useSyncExternalStore(subscribe, route)
  useEffect(() => { document.title = `${WORKSPACES.find((w) => w.route === current)!.label} · DataPilot` }, [current])
  return (
    <EvidenceProvider>
      <Shell route={current} theme={theme} onToggleTheme={toggle} copilotStatus={copilot?.origin === 'fixture' ? 'fixture' : 'not_connected'}>
        {current === 'overview' ? (
          <Overview api={api} mode={mode} />
        ) : current === 'forecasting' ? (
          <Lab api={lab} mode={mode} />
        ) : current === 'copilot' ? (
          <Copilot api={api} copilot={copilot} mode={mode} />
        ) : current === 'catalog' ? (
          <Catalog api={catalog} mode={mode} />
        ) : current === 'quality' ? (
          <Suspense fallback={<div role="status" className="text-[14px] text-ink3">Loading Data Quality Center…</div>}>
            <Quality api={quality} mode={mode} />
          </Suspense>
        ) : current === 'engineering' ? (
          <Suspense fallback={<div role="status" className="text-[14px] text-ink3">Loading Data Engineering Studio…</div>}>
            <Engineering api={operations} mode={mode} />
          </Suspense>
        ) : (
          <Suspense fallback={<div role="status" className="text-[14px] text-ink3">Loading System Monitoring…</div>}>
            <Monitoring api={operations} mode={mode} />
          </Suspense>
        )}
      </Shell>
    </EvidenceProvider>
  )
}

import { createContext, useCallback, useContext, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react'

/**
 * How a fact was obtained. Drawn as a line style and always named in words: solid for the API, dashed for
 * documentation, dotted for browser observations, violet dashed for model proposals, accent dotted for the mock API.
 */
export type Provenance = 'api' | 'mock' | 'docs' | 'browser' | 'proposed'

export interface EvidenceItem {
  id: string
  /** What kind of object is inspected: "Metric", "Category", "Workspace scope". */
  kind: string
  title: string
  value?: string
  /** Layer 1, what is selected, in one sentence. */
  summary: string
  /** Layer 2, why: the definition or rule behind it. */
  why?: string
  /** Layer 3, evidence: inputs, interval and dataset facts. */
  facts: { label: string; value: string }[]
  /** Layer 4, raw: the requests that produced it. */
  raw?: string[]
  provenance: Provenance
}

export interface EvidenceSource { scope: EvidenceItem; items: Record<string, EvidenceItem> }

/**
 * The panel pins beside the canvas only where the canvas keeps room for the analysis: sidebar 256 + panel 372 +
 * at least 772 px of canvas = 1400 px. Narrower layouts open it as a modal sheet on demand.
 */
export const WIDE = '(min-width: 87.5rem)'
/** Where the canvas still keeps 972 px beside the pinned panel, it starts open; elsewhere it waits for an inspection. */
export const ROOMY = '(min-width: 100rem)'

export function useMedia(query: string) {
  return useSyncExternalStore(
    (cb) => { const m = window.matchMedia(query); m.addEventListener('change', cb); return () => m.removeEventListener('change', cb) },
    () => window.matchMedia(query).matches,
  )
}

interface Ctx {
  source?: EvidenceSource
  setSource: (s: EvidenceSource | undefined) => void
  clear: () => void
  selectedId?: string
  /** Make `id` the evidence subject. `show` opens the panel; without it an open panel follows and a closed one stays closed. */
  inspect: (id: string, show?: boolean) => void
  open: boolean
  setOpen: (v: boolean) => void
  wide: boolean
}
const EvidenceContext = createContext<Ctx | null>(null)

export function EvidenceProvider({ children }: { children: ReactNode }) {
  const wide = useMedia(WIDE)
  const [source, setSource] = useState<EvidenceSource>()
  const [selectedId, setSelectedId] = useState<string>()
  const [pinned, setPinned] = useState(() => window.matchMedia(ROOMY).matches)
  const [sheet, setSheet] = useState(false)
  // The sheet belongs to narrow layouts: crossing the breakpoint dismisses it so it never reappears unasked.
  const [wasWide, setWasWide] = useState(wide)
  if (wide !== wasWide) { setWasWide(wide); setSheet(false) }
  const open = wide ? pinned : sheet
  const setOpen = useCallback((v: boolean) => (wide ? setPinned(v) : setSheet(v)), [wide])
  const inspect = useCallback((id: string, show = true) => { setSelectedId(id); if (show) setOpen(true) }, [setOpen])
  const clear = useCallback(() => { setSource(undefined); setSelectedId(undefined); setSheet(false) }, [])
  const value = useMemo(() => ({ source, setSource, clear, selectedId, inspect, open, setOpen, wide }), [source, clear, selectedId, inspect, open, setOpen, wide])
  return <EvidenceContext.Provider value={value}>{children}</EvidenceContext.Provider>
}

export function useEvidence() {
  const c = useContext(EvidenceContext)
  if (!c) throw new Error('useEvidence needs an EvidenceProvider')
  return c
}

/**
 * A workspace registers what its panel can explain. Pass a memoized source. A transient undefined (loading) keeps the
 * selection so it survives a filter change; leaving the workspace clears everything.
 */
export function useEvidenceSource(source: EvidenceSource | undefined) {
  const { setSource, clear } = useEvidence()
  useEffect(() => { setSource(source) }, [source, setSource])
  useEffect(() => clear, [clear])
}

/** The item on show: the selection while it still exists in the current data, otherwise the workspace scope. */
export function current(source: EvidenceSource | undefined, selectedId: string | undefined) {
  return source && ((selectedId && source.items[selectedId]) || source.scope)
}

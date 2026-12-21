import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, normalize } from 'node:path'

// Each route is its own chunk: / must not reach the workspace shell, the Lab, the Copilot or the app entry, and the
// entry (main.tsx) must reach neither route statically. Imports are read from source; npm test runs from frontend/.
const resolve = (from: string, spec: string) => {
  const base = normalize(join(dirname(from), spec))
  return [base, base + '.ts', base + '.tsx', join(base, 'index.ts'), join(base, 'index.tsx')].find((f) => existsSync(f) && /\.tsx?$/.test(f))
}
const imports = (file: string, dynamic: boolean) => {
  const src = readFileSync(file, 'utf8')
  const re = dynamic ? /(?:from\s*|import\()\s*'(\.[^']+)'/g : /(?:^|\n)\s*(?:import|export)[^'\n]*?from\s*'(\.[^']+)'|(?:^|\n)\s*import\s*'(\.[^']+)'/g
  return [...src.matchAll(re)].map((m) => resolve(file, m[1] ?? m[2])).filter((f): f is string => !!f)
}
const reach = (root: string, dynamic: boolean) => {
  const seen = new Set<string>(); const go = (f: string) => { if (seen.has(f)) return; seen.add(f); imports(f, dynamic).forEach(go) }; go(root)
  return [...seen].map((f) => f.replace(/\\/g, '/').replace(/^(?:.*\/)?src\//, ''))
}

describe('route chunks', () => {
  it('the landing reaches no workspace-only module, statically or lazily', () => {
    const files = reach('src/landing/Landing.tsx', true)
    for (const only of [
      'App.tsx',
      'AppRoot.tsx',
      'components/Shell.tsx',
      'components/Lab.tsx',
      'components/LabCharts.tsx',
      'components/Copilot.tsx',
      'components/Catalog.tsx',
      'components/Quality.tsx',
      'components/QualitySummary.tsx',
      'components/QualityChecks.tsx',
      'components/QualityCheckDetail.tsx',
      'components/QualityEvidence.tsx',
      'components/Engineering.tsx',
      'components/EngineeringSummary.tsx',
      'components/EngineeringRuns.tsx',
      'components/EngineeringRunDetail.tsx',
      'components/EngineeringDbtEvidence.tsx',
      'components/Monitoring.tsx',
      'components/MonitoringOverview.tsx',
      'components/MonitoringSections.tsx',
      'components/OperationsMarks.tsx',
      'components/OperationsPanels.tsx',
      'state/useQuality.ts',
      'state/useOperations.ts',
      'lib/qualityEvidence.ts',
      'lib/qualityLabels.ts',
      'lib/operationsEvidence.ts',
      'lib/operationsLabels.ts',
      'mock/quality.ts',
      'mock/operations.ts',
      'components/CommandPalette.tsx',
      'components/EvidencePanel.tsx',
    ]) {
      expect(files, only).not.toContain(only)
    }
  })

  it('the entry loads each route lazily, not by a static import', () => {
    const files = reach('src/main.tsx', false)
    for (const route of ['App.tsx', 'AppRoot.tsx', 'landing/Landing.tsx']) expect(files, route).not.toContain(route)
    expect(readFileSync('src/main.tsx', 'utf8')).toMatch(/import\('\.\/AppRoot'\)[\s\S]*import\('\.\/landing\/Landing'\)/)
  })

  it('App lazy-loads Quality components and mock/quality lazy-loads its inventory JSON', () => {
    const staticApp = reach('src/App.tsx', false)
    for (const mod of [
      'components/Quality.tsx',
      'components/QualitySummary.tsx',
      'components/QualityChecks.tsx',
      'components/QualityCheckDetail.tsx',
      'components/QualityEvidence.tsx',
      'state/useQuality.ts',
      'lib/qualityEvidence.ts',
    ]) {
      expect(staticApp, mod).not.toContain(mod)
    }
    expect(readFileSync('src/App.tsx', 'utf8')).toMatch(/lazy\(\(\) => import\('\.\/components\/Quality'\)/)

    const mockSrc = readFileSync('src/mock/quality.ts', 'utf8')
    expect(mockSrc).not.toMatch(/^\s*import[^'\n]*quality\.inventory\.json/m)
    expect(mockSrc).toMatch(/import\('\.\/quality\.inventory\.json'\)/)
  })

  it('App lazy-loads Engineering and Monitoring independently without cross-workspace coupling', () => {
    const staticApp = reach('src/App.tsx', false)
    for (const mod of [
      'components/Engineering.tsx',
      'components/EngineeringSummary.tsx',
      'components/EngineeringRuns.tsx',
      'components/EngineeringRunDetail.tsx',
      'components/EngineeringDbtEvidence.tsx',
      'components/Monitoring.tsx',
      'components/MonitoringOverview.tsx',
      'components/MonitoringSections.tsx',
      'components/OperationsMarks.tsx',
      'components/OperationsPanels.tsx',
      'state/useOperations.ts',
      'lib/operationsEvidence.ts',
      'lib/operationsLabels.ts',
    ]) {
      expect(staticApp, mod).not.toContain(mod)
    }
    const appSrc = readFileSync('src/App.tsx', 'utf8')
    expect(appSrc).toMatch(/lazy\(\(\) => import\('\.\/components\/Engineering'\)/)
    expect(appSrc).toMatch(/lazy\(\(\) => import\('\.\/components\/Monitoring'\)/)

    const engReach = reach('src/components/Engineering.tsx', true)
    for (const mon of ['components/Monitoring.tsx', 'components/MonitoringOverview.tsx', 'components/MonitoringSections.tsx']) {
      expect(engReach, `Engineering -> ${mon}`).not.toContain(mon)
    }

    const monReach = reach('src/components/Monitoring.tsx', true)
    for (const eng of [
      'components/Engineering.tsx',
      'components/EngineeringSummary.tsx',
      'components/EngineeringRuns.tsx',
      'components/EngineeringRunDetail.tsx',
      'components/EngineeringDbtEvidence.tsx',
      'components/QualitySummary.tsx',
      'mock/quality.ts',
    ]) {
      expect(monReach, `Monitoring -> ${eng}`).not.toContain(eng)
    }
  })

  it('unrelated workspaces do not import Quality, Engineering, or Monitoring components or fixtures', () => {
    for (const workspace of [
      'src/components/Overview.tsx',
      'src/components/Lab.tsx',
      'src/components/Copilot.tsx',
      'src/components/Catalog.tsx',
    ]) {
      const files = reach(workspace, true)
      expect(files, `${workspace} -> Quality.tsx`).not.toContain('components/Quality.tsx')
      expect(files, `${workspace} -> mock/quality.ts`).not.toContain('mock/quality.ts')
      expect(files, `${workspace} -> Engineering.tsx`).not.toContain('components/Engineering.tsx')
      expect(files, `${workspace} -> Monitoring.tsx`).not.toContain('components/Monitoring.tsx')
      expect(files, `${workspace} -> mock/operations.ts`).not.toContain('mock/operations.ts')
    }
  })
})

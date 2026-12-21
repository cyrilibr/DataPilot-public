import { createHttpApi, createHttpCatalogApi, createHttpLabApi, createHttpOperationsApi, createHttpQualityApi } from './http'
import { validated } from './validate'
import { validatedLab } from './lab-validate'
import { validatedCatalog } from './catalog-validate'
import { validatedOperations } from './operations-validate'
import { validatedQuality } from './quality-validate'
import { createMockCatalogApi, type CatalogScenario } from '../mock/catalog'
import type { CatalogApi } from './catalog-types'
import { createMockLabApi, type LabScenario } from '../mock/lab'
import { createMockOperationsApi, OPERATIONS_SCENARIOS, type OperationsScenario } from '../mock/operations'
import { createMockQualityApi, QUALITY_SCENARIOS, type QualityScenario } from '../mock/quality'
import { createMockApi, type Scenario } from '../mock/api'
import type { AnalyticsApi } from './types'
import type { LabApi } from './lab-types'
import type { OperationsApi } from './operations-types'
import type { QualityApi } from './quality-types'
import type { CopilotApi } from './copilot-types'
import { createFixtureCopilotApi } from '../mock/copilot'

export interface ApiSetup {
  api: AnalyticsApi
  lab: LabApi
  catalog: CatalogApi
  quality: QualityApi
  operations: OperationsApi
  mode: 'mock' | 'real'
  copilot?: CopilotApi
}

const parseQualityScenario = (raw: string | null): QualityScenario | undefined =>
  raw !== null && (QUALITY_SCENARIOS as readonly string[]).includes(raw) ? (raw as QualityScenario) : undefined

const parseOperationsScenario = (raw: string | null): OperationsScenario | undefined =>
  raw !== null && (OPERATIONS_SCENARIOS as readonly string[]).includes(raw) ? (raw as OperationsScenario) : undefined

/** VITE_API_MODE=mock (default) | real. In mock mode `?scenario=...` forces a demo/test state; real mode ignores scenario params and never falls back to fixtures. */
export function createApi(env: Record<string, string | undefined> = import.meta.env, search = window.location.search): ApiSetup {
  if (env.VITE_API_MODE === 'real') {
    const base = env.VITE_API_BASE_URL || 'http://localhost:8000'
    return {
      mode: 'real',
      api: validated(createHttpApi(base)),
      lab: validatedLab(createHttpLabApi(base)),
      catalog: validatedCatalog(createHttpCatalogApi(base)),
      quality: validatedQuality(createHttpQualityApi(base)),
      operations: validatedOperations(createHttpOperationsApi(base)),
    }
  }
  const params = new URLSearchParams(search)
  const scenario = params.get('scenario')
  // The Lab mock understands error | unavailable | slow; the empty scenario only affects the Overview. The Catalog also understands empty | truncated | unresolved.
  // Quality understands all seven availability states plus retained_runtime_failed | invalid_identity | error | service_unavailable | slow.
  // Operations understands all DP-06E backend state scenarios plus disabled | validation_error | method_not_allowed | internal_error | slow.
  // The Copilot is off unless `?copilot=fixture` asks for the recorded-response replay. Real mode never connects one: no Copilot transport exists.
  const copilot = params.get('copilot') === 'fixture' ? createFixtureCopilotApi() : undefined
  return {
    mode: 'mock',
    api: validated(createMockApi((scenario as Scenario | null) ?? undefined)),
    lab: validatedLab(createMockLabApi((scenario as LabScenario | null) ?? undefined)),
    catalog: validatedCatalog(createMockCatalogApi((scenario as CatalogScenario | null) ?? undefined)),
    quality: validatedQuality(createMockQualityApi(parseQualityScenario(scenario))),
    operations: validatedOperations(createMockOperationsApi(parseOperationsScenario(scenario))),
    copilot,
  }
}

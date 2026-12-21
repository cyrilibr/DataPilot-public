// Contract parity: the frontend's production parsers run over every response example of the authoritative backend contract.
// Input is generated, never copied: CI runs `python3 tools/contract_examples.py "$RUNNER_TEMP/contract-examples.json"`
// (yaml.safe_load of contracts/openapi.yaml, the backend's own reader) and points DATAPILOT_CONTRACT_EXAMPLES at it.
// Mandatory in CI (CI=true fails without the file); skipped locally unless the variable is set.
// Request arguments (dates, page, IDs, grain) are taken from each example body because the contract has no parameter
// examples, so those echo checks are consistent by construction; every other field goes through the real parser.
import { readFileSync } from 'node:fs'
import { parseCategories, parseDataset, parseSummary, parseTimeseries } from './validate'
import { parseDetail, parseLineage, parseList, parseSummary as parseCatalogSummary } from './catalog-validate'
import { parseQualityCheckDetail, parseQualityCheckList, parseQualityEvidence, parseQualitySummary } from './quality-validate'
import { parseOperationsError, parseOperationsHealth, parseOperationsPipeline } from './operations-validate'
import { createGet } from './http'
import { ApiError } from './errors'
import { CONTRACT_EXAMPLES } from '../mock/copilot'
import type { DateRange, Grain } from './types'
import type { Direction } from './catalog-types'

type Body = Record<string, unknown>
type Check = (body: Body) => void | Promise<void>

const file = process.env.DATAPILOT_CONTRACT_EXAMPLES
const range = (b: Body): DateRange => ({ start_date: b.start_date as string, end_date: b.end_date as string })
const page = (b: Body) => [b.page as number, b.page_size as number] as const

/** A non-success example goes through the shared GET transport, which every analytics, Catalog and Quality call uses. */
const viaTransport = (status: number): Check => async (body) => {
  const get = createGet('http://api.test', () => Promise.resolve(new Response(JSON.stringify(body), { status })))
  const error = (body.error ?? {}) as Body
  const thrown = await get('x', {}).then(() => undefined, (e: unknown) => e)
  expect(thrown).toBeInstanceOf(ApiError)
  expect(thrown).toMatchObject({ status, code: error.code, message: error.message, requestId: error.request_id })
}

const analyticsErrors = (route: string): Record<string, Check> =>
  Object.fromEntries([422, 500, 503].map((s) => [`GET /api/v1/${route} ${s} example`, viaTransport(s)]))

const quality = (route: 'quality' | 'quality/evidence', parse: (v: unknown) => unknown): Record<string, Check> =>
  Object.fromEntries(
    ['retained_synthetic', 'historical_olist', 'not_installed', 'observation_unavailable', 'invalid_evidence'].map((n) => [
      `GET /api/v1/${route} 200 ${n}`,
      (b: Body) => void parse(b),
    ]),
  )

/** Every key the contract may contain. A key here and not in the contract fails, and so does the reverse. */
const CHECKS: Record<string, Check> = {
  'GET /api/v1/dataset 200 example': (b) => void parseDataset(b),
  'GET /api/v1/summary 200 example': (b) => expect(parseSummary(b, range(b)).metrics.cancellation_rate_pct).toBe('50.00'),
  'GET /api/v1/timeseries 200 example': (b) => void parseTimeseries(b, range(b), b.grain as Grain),
  'GET /api/v1/categories 200 example': (b) => void parseCategories(b, range(b), ...page(b)),
  ...analyticsErrors('dataset'),
  ...analyticsErrors('summary'),
  ...analyticsErrors('timeseries'),
  ...analyticsErrors('categories'),

  'GET /api/v1/catalog 200 example': (b) => void parseCatalogSummary(b),
  'GET /api/v1/catalog/objects 200 example': (b) => {
    const [p, size] = page(b)
    parseList(b, { filter: {}, page: p, pageSize: size })
  },
  'GET /api/v1/catalog/objects/{object_id} 200 example': (b) => void parseDetail(b, (b.object as Body).id as string),
  'GET /api/v1/catalog/objects/{object_id} 404 example': viaTransport(404),
  'GET /api/v1/catalog/lineage 200 example': (b) =>
    void parseLineage(b, { id: b.focus as string, direction: b.direction as Direction, depth: b.depth as number }),

  ...quality('quality', parseQualitySummary),
  ...quality('quality/evidence', parseQualityEvidence),
  'GET /api/v1/quality/checks 200 example': (b) => {
    const [p, size] = page(b)
    parseQualityCheckList(b, { filter: {}, page: p, pageSize: size })
  },
  'GET /api/v1/quality/checks/{check_id} 200 example': (b) =>
    void parseQualityCheckDetail(b, (b.definition as Body).id as string),
  'GET /api/v1/quality/checks/{check_id} 404 example': viaTransport(404),

  // These replace the hand-copied examples that operations.test.ts and validate.test.ts used to pin (same assertions).
  'GET /api/v1/operations/health 200 example': (b) => expect(parseOperationsHealth(b).quality.declared).toBe(59),
  'GET /api/v1/operations/pipeline 200 example': (b) =>
    expect(parseOperationsPipeline(b).dbt_evidence.last_run?.models.success).toBe(22),
  'GET /api/v1/operations/health 404 example': (b) => expect(parseOperationsError(b).error.code).toBe('NOT_FOUND'),
  'GET /api/v1/operations/pipeline 404 example': (b) => expect(parseOperationsError(b).error.code).toBe('NOT_FOUND'),

  // No Copilot response validator or transport exists (docs/COPILOT_WORKSPACE.md). The mock-mode replay fixtures are
  // copies of these examples, so parity here means the copies still equal the contract exactly.
  'POST /api/v1/copilot/turns 200 answered': (b) => expect(CONTRACT_EXAMPLES.answeredAov).toEqual(b),
  'POST /api/v1/copilot/turns 200 clarification': (b) => expect(CONTRACT_EXAMPLES.clarification).toEqual(b),
  'POST /api/v1/copilot/turns 200 emptyEligibility': (b) => expect(CONTRACT_EXAMPLES.emptyEligibility).toEqual(b),
  'POST /api/v1/copilot/turns 200 rejected': (b) => expect(CONTRACT_EXAMPLES.rejected).toEqual(b),
}
// The Forecasting Lab routes carry no response examples in the contract, so they have no key here; lab-validate.test.ts
// covers their parsers with its own fixtures.

if (!file) {
  test.skipIf(process.env.CI !== 'true')('contract examples were generated (mandatory in CI)', () => {
    throw new Error('Set DATAPILOT_CONTRACT_EXAMPLES to the output of tools/contract_examples.py')
  })
} else {
  const doc = JSON.parse(readFileSync(file, 'utf8')) as { contract: string; examples: Record<string, Body> }

  describe(`contract parity with ${doc.contract}`, () => {
    test('every contract example has a parity check and every check has an example', () => {
      expect(Object.keys(doc.examples).sort()).toEqual(Object.keys(CHECKS).sort())
    })
    test.each(Object.keys(CHECKS).sort())('%s', async (key) => {
      expect(doc.examples).toHaveProperty([key])
      await CHECKS[key](doc.examples[key])
    })
  })
}

import { ApiError } from './errors'
import type { AnalyticsApi, Categories, Dataset, DateRange, Grain, Summary, Timeseries } from './types'
import type { CatalogTransport } from './catalog-types'
import type { LabTransport } from './lab-types'
import { OPERATIONS_HEALTH_PATH, OPERATIONS_PIPELINE_PATH, OPERATIONS_REQUEST_DEADLINE_MS, type OperationsTransport } from './operations-types'
import { parseOperationsError, recordOperationsResponseRequestId } from './operations-validate'
import type { QualityTransport } from './quality-types'

/** Shared JSON GET against `${baseUrl}/api/v1/`. Errors become ApiError; aborts propagate untouched. */
export function createGet(baseUrl: string, fetchImpl: typeof fetch = fetch) {
  const root = baseUrl.replace(/\/+$/, '')

  return async function get<T>(path: string, params: Record<string, string | number>, signal?: AbortSignal): Promise<T> {
    const qs = new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)])).toString()
    let res: Response
    try {
      res = await fetchImpl(`${root}/api/v1/${path}${qs ? `?${qs}` : ''}`, { headers: { Accept: 'application/json' }, signal })
    } catch (e) {
      if (signal?.aborted) throw e
      throw new ApiError(0, 'NETWORK_ERROR', 'Cannot reach the DataPilot API.')
    }
    const requestId = res.headers.get('X-Request-ID') ?? undefined
    let body: unknown
    try { body = await res.json() } catch { body = undefined }
    if (res.ok) {
      if (body && typeof body === 'object') return body as T
      throw new ApiError(res.status, 'BAD_RESPONSE', 'The API returned an unreadable response.', requestId)
    }
    // The body is unknown upstream data: keep only usable strings, so a malformed envelope can never reach a React child.
    const env = body && typeof body === 'object' ? (body as { error?: unknown }).error : undefined
    const err: Record<string, unknown> | undefined = env && typeof env === 'object' && !Array.isArray(env) ? (env as Record<string, unknown>) : undefined
    const text = (v: unknown) => (typeof v === 'string' && v.trim() ? v : undefined)
    // METHOD_NOT_ALLOWED is the Catalog and Quality error contract's answer to a non-GET request; it is kept only with the 405 that carries it.
    const code = err?.code === 'VALIDATION_ERROR' || err?.code === 'DATA_UNAVAILABLE' || err?.code === 'INTERNAL_ERROR' || err?.code === 'NOT_FOUND' || (err?.code === 'METHOD_NOT_ALLOWED' && res.status === 405) ? err.code : 'INTERNAL_ERROR'
    throw new ApiError(res.status, code, text(err?.message) ?? 'The API request failed.', text(err?.request_id) ?? requestId)
  }
}

export function createHttpApi(baseUrl: string, fetchImpl: typeof fetch = fetch): AnalyticsApi {
  const get = createGet(baseUrl, fetchImpl)
  return {
    getDataset: (s) => get<Dataset>('dataset', {}, s),
    getSummary: (r: DateRange, s) => get<Summary>('summary', { ...r }, s),
    getTimeseries: (r: DateRange, grain: Grain, s) => get<Timeseries>('timeseries', { ...r, grain }, s),
    getCategories: (r: DateRange, page, page_size, s) => get<Categories>('categories', { ...r, page, page_size }, s),
  }
}

export function createHttpLabApi(baseUrl: string, fetchImpl: typeof fetch = fetch): LabTransport {
  const get = createGet(baseUrl, fetchImpl)
  return {
    getComparison: (s) => get<unknown>('forecasting-lab/comparison', {}, s),
    getBacktest: (run_id, model, split, s) => get<unknown>('forecasting-lab/backtest', { run_id, model, split }, s),
  }
}

export function createHttpCatalogApi(baseUrl: string, fetchImpl: typeof fetch = fetch): CatalogTransport {
  const get = createGet(baseUrl, fetchImpl)
  return {
    getSummary: (s) => get<unknown>('catalog', {}, s),
    // Absent filters are not sent: the server rejects unknown or duplicate parameters.
    listObjects: (f, page, page_size, s) => get<unknown>('catalog/objects', { ...(f.layer ? { layer: f.layer } : {}), ...(f.type ? { type: f.type } : {}), page, page_size }, s),
    getObject: (id, s) => get<unknown>(`catalog/objects/${encodeURIComponent(id)}`, {}, s),
    getLineage: (id, direction, depth, s) => get<unknown>('catalog/lineage', { ...(id ? { object_id: id } : {}), direction, depth }, s),
  }
}

export function createHttpQualityApi(baseUrl: string, fetchImpl: typeof fetch = fetch): QualityTransport {
  const get = createGet(baseUrl, fetchImpl)
  return {
    getSummary: (s) => get<unknown>('quality', {}, s),
    // Absent filters are omitted so the server receives only active query parameters.
    listChecks: (f, page, page_size, s) =>
      get<unknown>(
        'quality/checks',
        {
          ...(f.dimension ? { dimension: f.dimension } : {}),
          ...(f.status ? { status: f.status } : {}),
          ...(f.kind ? { kind: f.kind } : {}),
          ...(f.object_id ? { object_id: f.object_id } : {}),
          page,
          page_size,
        },
        s,
      ),
    getCheck: (id, s) => get<unknown>(`quality/checks/${encodeURIComponent(id)}`, {}, s),
    getEvidence: (s) => get<unknown>('quality/evidence', {}, s),
  }
}

const abortError = () => new DOMException('Aborted', 'AbortError')

/**
 * HTTP transport for the two DP-06E read-only Operations GET routes (`/api/v1/operations/health` and
 * `/api/v1/operations/pipeline`). Sends no query parameters, preserves `X-Request-ID` and structured
 * `OperationsErrorBody` errors (including the default-disabled backend's `404 NOT_FOUND`), and drops
 * responses arriving after cancellation. Each request has its own OPERATIONS_REQUEST_DEADLINE_MS over headers and body: expiry
 * aborts it and throws REQUEST_TIMEOUT, whereas a caller abort stays an AbortError. Only Operations is bounded.
 */
export function createHttpOperationsApi(baseUrl: string, fetchImpl: typeof fetch = fetch): OperationsTransport {
  const root = baseUrl.replace(/\/+$/, '')

  async function get(
    path: typeof OPERATIONS_HEALTH_PATH | typeof OPERATIONS_PIPELINE_PATH,
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (signal?.aborted) throw abortError()
    const ctl = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => { timedOut = true; ctl.abort() }, OPERATIONS_REQUEST_DEADLINE_MS)
    const relay = () => ctl.abort()
    signal?.addEventListener('abort', relay, { once: true })
    try {
      return await request(path, ctl.signal, () => timedOut, signal)
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', relay)
    }
  }

  async function request(
    path: typeof OPERATIONS_HEALTH_PATH | typeof OPERATIONS_PIPELINE_PATH,
    stop: AbortSignal,
    timedOut: () => boolean,
    signal?: AbortSignal,
  ): Promise<unknown> {
    // Races every await against the deadline/cancel signal, so a transport that ignores its signal still unwinds.
    const stopped = new Promise<never>((_, reject) => stop.addEventListener('abort', () => reject(abortError()), { once: true }))
    stopped.catch(() => {})
    const guard = <T,>(p: Promise<T>) => Promise.race([p, stopped])
    const timeout = () => new ApiError(0, 'REQUEST_TIMEOUT', `Operations did not respond within ${OPERATIONS_REQUEST_DEADLINE_MS / 1000} seconds. The request was stopped; retry to ask again.`)
    let res: Response
    try {
      res = await guard(fetchImpl(`${root}${path}`, { headers: { Accept: 'application/json' }, signal: stop }))
    } catch (e) {
      if (signal?.aborted) throw e
      if (timedOut()) throw timeout()
      throw new ApiError(0, 'NETWORK_ERROR', 'Cannot reach the DataPilot Operations API.')
    }
    if (signal?.aborted) throw abortError()
    const rawHeaderId = res.headers.get('X-Request-ID')?.trim()
    const headerRequestId = rawHeaderId ? rawHeaderId : undefined
    let body: unknown
    try {
      body = await guard(res.json())
    } catch {
      body = undefined
    }
    if (signal?.aborted) throw abortError()
    if (timedOut()) throw timeout()
    if (res.ok) {
      if (body && typeof body === 'object' && !Array.isArray(body)) {
        recordOperationsResponseRequestId(body, headerRequestId)
        return body
      }
      throw new ApiError(res.status, 'BAD_RESPONSE', 'The Operations API returned an unreadable response.', headerRequestId)
    }
    try {
      const parsed = parseOperationsError(body)
      const code = parsed.error.code === 'METHOD_NOT_ALLOWED' && res.status !== 405 ? 'INTERNAL_ERROR' : parsed.error.code
      throw new ApiError(res.status, code, parsed.error.message, parsed.error.request_id || headerRequestId)
    } catch (e) {
      if (e instanceof ApiError && e.code !== 'BAD_RESPONSE') throw e
    }
    const rawRequestId = (body as { error?: { request_id?: unknown } } | undefined)?.error?.request_id
    const trimmedBodyId = typeof rawRequestId === 'string' ? rawRequestId.trim() : ''
    const requestId = trimmedBodyId || headerRequestId
    if (res.status === 404) {
      throw new ApiError(404, 'NOT_FOUND', 'Operations route returned 404 NOT_FOUND; routes may be disabled, request headers may have been refused, or the route may not exist on this server.', requestId)
    }
    if (res.status === 405) {
      throw new ApiError(405, 'METHOD_NOT_ALLOWED', 'Only GET is supported on Operations routes.', requestId)
    }
    if (res.status === 422) {
      throw new ApiError(422, 'VALIDATION_ERROR', 'Operations routes accept no query parameters.', requestId)
    }
    throw new ApiError(res.status, 'INTERNAL_ERROR', 'The Operations API request failed.', requestId)
  }

  return {
    getHealth: (s) => get(OPERATIONS_HEALTH_PATH, s),
    getPipeline: (s) => get(OPERATIONS_PIPELINE_PATH, s),
  }
}

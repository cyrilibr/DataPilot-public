import { useCallback, useEffect, useState } from 'react'
import { ApiError } from '../api/errors'

export interface Resource<T> {
  /** Result for the CURRENT key only. Never data from an earlier selection. */
  data: T | undefined
  error: ApiError | undefined
  loading: boolean
  /** Last successful result for any key, for chrome such as filter bounds. Never show it as the current metrics. */
  last: T | undefined
  reload: () => void
}

interface State<T> { key: string; data?: T; error?: ApiError; last?: T }

/** Runs `load` whenever `key` changes (null = idle). A response from a superseded request is dropped. */
export function useResource<T>(load: ((signal: AbortSignal) => Promise<T>) | null, key: string): Resource<T> {
  const [state, setState] = useState<State<T>>({ key: '' })
  const [tick, setTick] = useState(0)
  const fullKey = `${key}#${tick}`

  useEffect(() => {
    if (!load) return
    const ctl = new AbortController()
    load(ctl.signal).then(
      (data) => { if (!ctl.signal.aborted) setState({ key: fullKey, data, last: data }) },
      (e: unknown) => {
        if (ctl.signal.aborted) return
        setState((s) => ({ key: fullKey, last: s.last, error: e instanceof ApiError ? e : new ApiError(0, 'NETWORK_ERROR', 'Something went wrong.') }))
      },
    )
    return () => ctl.abort()
    // `load` is a fresh closure each render; `key` identifies its inputs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fullKey])

  const reload = useCallback(() => setTick((t) => t + 1), [])
  const settled = state.key === fullKey
  return { data: settled ? state.data : undefined, error: settled ? state.error : undefined, loading: !!load && !settled, last: state.last, reload }
}

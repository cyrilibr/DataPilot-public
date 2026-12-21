import { useCallback, useEffect, useRef, useState } from 'react'
import { CopilotError, FixtureMiss, type CopilotApi, type CopilotResponse, type CopilotTurnRequest } from '../api/copilot-types'

export type Outcome =
  | { kind: 'pending' }
  | { kind: 'turn'; response: CopilotResponse }
  | { kind: 'error'; error: CopilotError }
  | { kind: 'miss' }
  | { kind: 'cancelled' }

export interface Entry { id: number; question: string; request: CopilotTurnRequest; outcome: Outcome }

export const HISTORY = 5

/**
 * The question history, in memory only (nothing is stored or put in the URL). One question runs at a time. A failed or
 * cancelled turn never keeps a previous answer, and a turn is only repeated when the user asks again.
 * Without an `api` nothing can be asked: `ask` returns false and sends nothing.
 */
export function useCopilot(api: CopilotApi | undefined) {
  const [entries, setEntries] = useState<Entry[]>([])
  const running = useRef<{ id: number; ctl: AbortController } | null>(null) // one object per execution: identity, not entry id, says which is current
  const next = useRef(1)

  const settle = useCallback((id: number, outcome: Outcome) => setEntries((es) => es.map((e) => (e.id === id ? { ...e, outcome } : e))), [])

  const run = useCallback((id: number, request: CopilotTurnRequest) => {
    if (!api || running.current) return false
    const ctl = new AbortController()
    const mine = { id, ctl }
    running.current = mine
    settle(id, { kind: 'pending' })
    api.ask(request, ctl.signal).then(
      (response) => { if (!ctl.signal.aborted) settle(id, { kind: 'turn', response }) }, // an aborted execution is settled by cancel() and never speaks again
      (e: unknown) => {
        if (ctl.signal.aborted) return
        settle(id, e instanceof FixtureMiss ? { kind: 'miss' } : { kind: 'error', error: e instanceof CopilotError ? e : new CopilotError(0, 'INTERNAL_ERROR', 'The Copilot could not be reached.') })
      },
    ).finally(() => { if (running.current === mine) running.current = null })
    return true
  }, [api, settle])

  const ask = useCallback((request: CopilotTurnRequest) => {
    if (!api || running.current) return false
    const id = next.current++
    setEntries((es) => [{ id, question: request.question, request, outcome: { kind: 'pending' } as Outcome }, ...es].slice(0, HISTORY))
    return run(id, request)
  }, [api, run])

  const retry = useCallback((id: number) => {
    const e = entries.find((x) => x.id === id)
    return !!e && run(id, e.request)
  }, [entries, run])

  const cancel = useCallback(() => {
    const r = running.current
    if (!r) return
    r.ctl.abort()
    running.current = null
    settle(r.id, { kind: 'cancelled' })
  }, [settle])

  useEffect(() => () => running.current?.ctl.abort(), [])
  return { entries, ask, retry, cancel, busy: entries.some((e) => e.outcome.kind === 'pending') }
}

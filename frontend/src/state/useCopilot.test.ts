import { act, renderHook } from '@testing-library/react'
import type { CopilotApi, CopilotResponse, CopilotTurnRequest } from '../api/copilot-types'
import { CopilotError } from '../api/copilot-types'
import { CONTRACT_EXAMPLES } from '../mock/copilot'
import { useCopilot } from './useCopilot'

const req: CopilotTurnRequest = { question: 'Show GMV', expected_dataset_version: 'v1', range: { start_date: '2018-01-01', end_date: '2018-01-08' } }

/** An api whose every call is a promise the test settles by hand. It ignores the abort signal, as a slow transport may. */
function manual() {
  const calls: { resolve: (r: CopilotResponse) => void; reject: (e: unknown) => void }[] = []
  const api: CopilotApi = { origin: 'fixture', ask: () => new Promise((resolve, reject) => { calls.push({ resolve, reject }) }) }
  return { api, calls }
}
const flush = () => act(async () => { await Promise.resolve() })

test('a response arriving after cancel does not overwrite the cancelled outcome', async () => {
  const { api, calls } = manual()
  const { result } = renderHook(() => useCopilot(api))
  act(() => { result.current.ask(req) })
  act(() => result.current.cancel())
  expect(result.current.entries[0].outcome.kind).toBe('cancelled')
  calls[0].resolve(CONTRACT_EXAMPLES.rejected)
  await flush()
  expect(result.current.entries[0].outcome.kind).toBe('cancelled')
})

test('an obsolete execution finishing after a retry neither settles nor frees the newer one', async () => {
  const { api, calls } = manual()
  const { result } = renderHook(() => useCopilot(api))
  act(() => { result.current.ask(req) })
  const id = result.current.entries[0].id
  act(() => result.current.cancel())
  act(() => { result.current.retry(id) }) // a second execution of the same entry
  expect(calls).toHaveLength(2)
  expect(result.current.entries[0].outcome.kind).toBe('pending')

  calls[0].reject(new CopilotError(504, 'TURN_TIMEOUT', 'late')) // the first one ends late
  await flush()
  expect(result.current.entries[0].outcome.kind).toBe('pending')
  let accepted = true
  act(() => { accepted = result.current.ask({ ...req, question: 'Show freight' }) })
  expect(accepted).toBe(false) // the newer execution still holds the slot

  calls[0].resolve(CONTRACT_EXAMPLES.rejected) // a late success of the first one is ignored too
  await flush()
  expect(result.current.entries[0].outcome.kind).toBe('pending')

  calls[1].resolve(CONTRACT_EXAMPLES.rejected)
  await flush()
  expect(result.current.entries[0].outcome.kind).toBe('turn')
  act(() => { accepted = result.current.ask({ ...req, question: 'Show freight' }) })
  expect(accepted).toBe(true)
})

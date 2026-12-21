import { OPERATIONS_REQUEST_DEADLINE_MS } from './api/operations-types'

/**
 * Tracks Operations deadline timers (the ones set with OPERATIONS_REQUEST_DEADLINE_MS) under fake timers: `pending()` is how many
 * were set and neither cleared nor fired. Unrelated timers, such as jsdom's 16 ms frame scheduler, are ignored on purpose.
 * Call after vi.useFakeTimers(); vi.useRealTimers() restores the spies' targets.
 */
export function trackDeadlineTimers() {
  const live = new Set<unknown>()
  const set = globalThis.setTimeout, clear = globalThis.clearTimeout
  vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, delay?: number, ...args: unknown[]) => {
    const id: unknown = set(() => { live.delete(id); fn() }, delay, ...args)
    if (delay === OPERATIONS_REQUEST_DEADLINE_MS) live.add(id)
    return id
  }) as typeof setTimeout)
  vi.spyOn(globalThis, 'clearTimeout').mockImplementation(((id: unknown) => { live.delete(id); clear(id as never) }) as typeof clearTimeout)
  return { pending: () => live.size }
}

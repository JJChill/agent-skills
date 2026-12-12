import { AsyncLocalStorage } from 'node:async_hooks'

/**
 * The rule call a judge is running in, when that call was started
 * before the engine reached its rule ({@link concurrentJudges}).
 *
 * Why its own module: a judge needs to know whether its call is still
 * wanted and when its state may be written, not how calls are
 * scheduled, so it imports this and not the scheduler.
 */
export type Call = { signal: AbortSignal; reached: boolean; writes: (() => void)[] }

const calls = new AsyncLocalStorage<Call>()

/** Runs `body` as `call`, so the judges it asks see that call's signal and writes. */
export function runInCall<T>(call: Call, body: () => T): T {
  return calls.run(call, body)
}

/** Aborts when the rule running now was started early and is no longer wanted. */
export function judgeCancelSignal(): AbortSignal | undefined {
  return calls.getStore()?.signal
}

/**
 * Whether the judge asking now runs in a call {@link concurrentJudges}
 * made, the first rule's included. The debug log needs it: with the
 * option on, Probity can file a call under another rule, and only the
 * call itself knows it ran there.
 */
export function inConcurrentJudges(): boolean {
  return calls.getStore() !== undefined
}

/**
 * Runs `write` now, or, in a rule started early, once the engine
 * reaches that rule, and never if the call is cancelled first. For
 * state a later hook call reads: a call the serial engine would not
 * have made leaves none, and the writes land in preset order.
 */
export function whenReached(write: () => void): void {
  const call = calls.getStore()
  if (!call || call.reached) write()
  else if (!call.signal.aborted) call.writes.push(write)
}

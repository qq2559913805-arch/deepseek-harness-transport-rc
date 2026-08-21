/**
 * In-worker regression for the hardened loader's fail-closed boundary.
 *
 * A real external Undici never changes the process dispatcher state after the
 * bootstrap fetch, so the pollution path cannot be exercised against the real
 * module in this process. This suite mocks `undici` with a build that writes
 * the dispatcher slots on import — the exact failure mode a future Undici
 * release could introduce — and verifies the hardened provider fails closed
 * instead of silently accepting a changed global dispatcher. The dispatcher
 * values/descriptors themselves are covered by the fresh-process probe
 * (`dispatcher-isolation.spec.ts`), which this mock cannot falsify.
 */

import { afterEach, describe, expect, it, vi } from 'vitest'

// The mock factory runs on the first `undici` import in this worker — inside
// `loadUndici`, after its bootstrap — and unconditionally rewrites both
// dispatcher slots. Assigning `undefined` keeps the slot values identical
// (absent before, undefined after) while materializing the property, so the
// loader's descriptor comparison — not the value comparison — must detect the
// change and fail closed. The `undici` import here is the first in this
// worker, so nothing can mask the first-load behavior.
vi.mock('undici', () => {
  const target = globalThis as unknown as Record<symbol, unknown>
  for (const slot of [Symbol.for('undici.globalDispatcher.1'), Symbol.for('undici.globalDispatcher.2')]) {
    target[slot] = undefined
  }
  return {
    Agent: class {
      close(): Promise<void> { return Promise.resolve() }
    },
    fetch: async () => { throw new Error('polluted mock fetch should never be reached') },
  }
})

import { PiAiHttpClientManager, PiAiTransportError } from '../src/http-client.ts'
import type { ResolvedPiAiHttpClientConfig } from '../src/http-client.ts'

afterEach(() => {
  vi.unstubAllGlobals()
})

function settings(): ResolvedPiAiHttpClientConfig {
  return Object.freeze({
    enabled: true,
    maxConnections: 1,
    connectTimeoutMs: 1_000,
    firstTokenTimeoutMs: 1_000,
    keepAliveTimeoutMs: 5_000,
    retry: Object.freeze({ maxRetries: 0 }),
    debugMetrics: false,
  })
}

describe('hardened loader fail-closed boundary', () => {
  it('fails closed when the external runtime would change the dispatcher state', async () => {
    // Keep Node's own dispatcher slots uninitialized through the bootstrap:
    // the stub must not construct a `Response`, because Node's first
    // `Response` construction initializes the slots on its own, which would
    // mask the pollution this test exists to provoke.
    vi.stubGlobal('fetch', async () => ({ status: 200, ok: true }) as unknown as Response)

    const config = settings()
    const manager = new PiAiHttpClientManager(undefined)
    manager.reconcile(new Map([['wawapi', config]]))
    const lease = manager.acquire('wawapi', config)
    if (lease === undefined) throw new Error('missing hardened client')

    const error = await lease.fetch('https://unused.test').catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(PiAiTransportError)
    if (!(error instanceof PiAiTransportError)) throw new Error('missing transport error')
    expect(error).toMatchObject({ kind: 'transport' })
    const cause = error.cause
    expect(cause instanceof Error ? cause.message : String(cause))
      .toBe('external Undici changed the process dispatcher state')

    // The failed load resets its cache: a retry re-runs the check against the
    // now-stable baseline and reaches the provider runtime.
    const retried = await lease.fetch('https://unused.test').catch((caught: unknown) => caught)
    expect(retried).toBeInstanceOf(PiAiTransportError)
    if (!(retried instanceof PiAiTransportError)) throw new Error('missing retried transport error')
    expect(String(retried.cause)).toContain('polluted mock fetch')

    lease.release()

    // Non-hardened bookkeeping is unaffected in the same process.
    const legacy = new PiAiHttpClientManager(undefined)
    legacy.reconcile(new Map([['legacy', undefined]]))
    await legacy.close()
    await manager.close()
  })
})

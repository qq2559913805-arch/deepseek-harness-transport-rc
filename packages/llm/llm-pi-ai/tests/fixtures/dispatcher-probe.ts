/**
 * Fresh-process probe for provider-scoped transport hardening.
 *
 * Runs under plain `node --import tsx/esm` so the probe starts with a truly
 * empty import graph. It must not import `undici` (or anything that does)
 * before recording the process dispatcher state, otherwise the very behavior
 * under test — that hardened initialization leaves Undici's global dispatcher
 * untouched — would be masked by the test harness itself. `node:http` is
 * imported dynamically, after the first snapshot, because merely loading it
 * initializes Node's own internal dispatcher slots.
 *
 * Modes:
 * - `hardened`: snapshot the true startup state, initialize Node's own
 *   dispatcher through a bootstrap fetch, snapshot again, then trigger a real
 *   hardened pool fetch (which lazily loads external Undici and creates a
 *   provider Agent). The second snapshot must be identical to the third:
 *   external Undici's import and the provider Agent change no global state.
 *   Then verify Node default fetch, external Undici default fetch, and the
 *   hardened explicit-Agent fetch all still work.
 * - `legacy`: never trigger hardened initialization. The dispatcher slots
 *   must remain absent — external Undici creates them on import, so their
 *   absence proves the external module was never loaded.
 */

import { PiAiHttpClientManager } from '../../src/http-client.ts'
import type { ResolvedPiAiHttpClientConfig } from '../../src/http-client.ts'

const mode = process.argv[2] ?? 'hardened'
const target = globalThis as unknown as Record<symbol, unknown>
const slots = [
  Symbol.for('undici.globalDispatcher.1'),
  Symbol.for('undici.globalDispatcher.2'),
]

function snapshot(): { value: unknown; descriptor: PropertyDescriptor | null }[] {
  return slots.map(slot => ({
    value: target[slot],
    descriptor: Object.getOwnPropertyDescriptor(target, slot) ?? null,
  }))
}

function sameDescriptor(
  left: PropertyDescriptor | null,
  right: PropertyDescriptor | null,
): boolean {
  if (left === null || right === null) return left === right
  return left.configurable === right.configurable
    && left.enumerable === right.enumerable
    && left.writable === right.writable
    && Object.is(left.value, right.value)
    // String-keyed reads: the accessor functions are the compared values.
    && Object.is(Reflect.get(left, 'get'), Reflect.get(right, 'get'))
    && Object.is(Reflect.get(left, 'set'), Reflect.get(right, 'set'))
}

function config(): ResolvedPiAiHttpClientConfig {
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

function serialize(entries: { value: unknown; descriptor: PropertyDescriptor | null }[]): unknown {
  return entries.map(entry => ({
    present: entry.value !== undefined,
    kind: entry.value === undefined ? 'undefined' : typeof entry.value,
    descriptor: entry.descriptor === null
      ? null
      : {
        configurable: entry.descriptor.configurable,
        enumerable: entry.descriptor.enumerable,
        writable: entry.descriptor.writable,
        hasValue: 'value' in entry.descriptor,
        hasGet: entry.descriptor.get !== undefined,
        hasSet: entry.descriptor.set !== undefined,
      },
  }))
}

const report: Record<string, unknown> = {
  mode,
  nodeVersion: process.version,
}

async function main(): Promise<void> {
  // True startup state: nothing has imported external Undici or touched fetch.
  const startup = snapshot()
  report.startup = serialize(startup)

  if (mode === 'legacy') {
    // Transport import and pool bookkeeping must not load external Undici.
    // Its import would create the dispatcher slots; their continued absence
    // proves it was never loaded.
    const manager = new PiAiHttpClientManager(undefined)
    manager.reconcile(new Map([['legacy', undefined]]))
    await manager.close()
    const after = snapshot()
    report.sameValues = startup.every((entry, index) => Object.is(entry.value, after[index]?.value))
    report.sameDescriptors = startup.every((entry, index) =>
      sameDescriptor(entry.descriptor, after[index]?.descriptor ?? null))
    report.slotsStillAbsent = after.every(entry => entry.value === undefined)
    console.log(`DSH_PROBE_REPORT ${JSON.stringify(report)}`)
    return
  }

  if (mode === 'polluted') {
    // Simulate an environment where the bootstrap cannot pre-initialize
    // Node's dispatcher slots (a stubbed fetch that bypasses Node's internal
    // machinery). The stub must not construct a `Response`: Node's first
    // `Response` construction initializes the dispatcher slots on its own,
    // which would mask the pollution this mode exists to provoke. The
    // bootstrap result is ignored, so a plain object suffices. External
    // Undici's import then has to create the slots — which the hardened
    // loader must detect and fail closed on.
    globalThis.fetch = async () => ({ status: 200, ok: true }) as unknown as Response
    const manager = new PiAiHttpClientManager(undefined)
    const hardenedConfig = config()
    manager.reconcile(new Map([['probe', hardenedConfig]]))
    const lease = manager.acquire('probe', hardenedConfig)
    if (lease === undefined) throw new Error('missing hardened client')
    let firstCause = 'unexpected-success'
    const outcome = await lease.fetch('data:text/plain,unused')
      .then(() => 'unexpected-success')
      .catch((error: unknown) => {
        const cause: unknown = error instanceof Error ? error.cause : undefined
        firstCause = cause instanceof Error ? cause.message : String(cause)
        return String(error)
      })
    report.firstFetchOutcome = outcome
    report.firstFetchCause = firstCause
    const after = snapshot()
    report.slotsChangedByUndici = after.some(entry => entry.value !== undefined)
    // The failed load resets its cache; a second attempt re-runs the check
    // against the now-stable baseline.
    const second = await lease.fetch('data:text/plain,unused')
      .then(() => 'unexpected-success')
      .catch((error: unknown) => String(error))
    report.secondFetchOutcome = second
    lease.release()
    // Non-hardened bookkeeping stays usable in the same process.
    const legacy = new PiAiHttpClientManager(undefined)
    legacy.reconcile(new Map([['legacy', undefined]]))
    await legacy.close()
    await manager.close()
    report.legacyManagerStillWorks = true
    console.log(`DSH_PROBE_REPORT ${JSON.stringify(report)}`)
    return
  }

  // Initialize Node's own dispatcher through a real default fetch, exactly as
  // `loadUndici` does before importing external Undici.
  report.bootstrapFetch = await (await globalThis.fetch('data:text/plain,dsh-undici-bootstrap')).text()
  const beforeHardened = snapshot()
  report.beforeHardened = serialize(beforeHardened)

  // Trigger hardened initialization: lazily loads external Undici, creates a
  // provider Agent, and dispatches a real local request through it.
  const { createServer } = await import('node:http')
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/plain' })
    response.end('hardened-ok')
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('probe server did not bind')

  const hardenedConfig = config()
  const manager = new PiAiHttpClientManager(undefined)
  manager.reconcile(new Map([['probe', hardenedConfig]]))
  const lease = manager.acquire('probe', hardenedConfig)
  if (lease === undefined) throw new Error('missing hardened client')
  report.hardenedFetch = await (await lease.fetch(`http://127.0.0.1:${address.port}/`)).text()
  lease.release()
  await manager.close()
  await new Promise<void>(resolve => server.close(() => { resolve() }))

  const afterHardened = snapshot()
  report.afterHardened = serialize(afterHardened)
  report.sameValues = beforeHardened.every((entry, index) =>
    Object.is(entry.value, afterHardened[index]?.value))
  report.sameDescriptors = beforeHardened.every((entry, index) =>
    sameDescriptor(entry.descriptor, afterHardened[index]?.descriptor ?? null))
  // Node's own bootstrap is the only permitted initialization: startup (slots
  // absent) must differ from beforeHardened exactly by Node's own creation.
  report.startupToBootstrapChangedOnlyByNode = startup.every((entry, index) => {
    const afterEntry = beforeHardened[index]
    if (afterEntry === undefined) return false
    if (entry.value === undefined && afterEntry.value !== undefined) {
      const descriptor = afterEntry.descriptor
      return descriptor !== null
        && descriptor.configurable === false
        && descriptor.writable === true
        && descriptor.enumerable === false
    }
    return Object.is(entry.value, afterEntry.value)
  })

  // Node's own default fetch must still work.
  report.nodeDefaultFetch = await (await globalThis.fetch('data:text/plain,node-default-ok')).text()

  // External Undici's default (global) fetch must still work.
  const undiciModule = await import('undici')
  report.undiciDefaultFetch = await (await undiciModule.fetch('data:text/plain,undici-default-ok')).text()

  console.log(`DSH_PROBE_REPORT ${JSON.stringify(report)}`)
}

main().catch((error: unknown) => {
  console.error(`DSH_PROBE_FAILURE ${String(error)}`)
  process.exitCode = 1
})

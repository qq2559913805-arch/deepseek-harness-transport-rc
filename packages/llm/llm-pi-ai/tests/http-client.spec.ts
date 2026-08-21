import { createServer } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  classifyPiAiTransportFailure,
  isPiAiRetryEligible,
  PiAiHttpClientManager,
  PiAiTransportError,
} from '../src/http-client.ts'
import type {
  PiAiHttpRuntime,
  PiAiTransportMetric,
  ResolvedPiAiHttpClientConfig,
} from '../src/http-client.ts'

const resources: { manager?: PiAiHttpClientManager; server?: Server }[] = []

afterEach(async () => {
  await Promise.all(resources.splice(0).map(async ({ manager, server }) => {
    await manager?.close()
    if (server !== undefined) await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
  }))
})

function settings(overrides: Partial<ResolvedPiAiHttpClientConfig> = {}): ResolvedPiAiHttpClientConfig {
  return Object.freeze({
    enabled: true,
    maxConnections: 2,
    connectTimeoutMs: 1_000,
    firstTokenTimeoutMs: 1_000,
    keepAliveTimeoutMs: 5_000,
    retry: Object.freeze({ maxRetries: 0 }),
    debugMetrics: false,
    ...overrides,
  })
}

async function localServer(delayMs = 0): Promise<{
  server: Server
  url: string
  ports: number[]
  connections: string[]
  readonly maxActive: number
}> {
  const ports: number[] = []
  const connections: string[] = []
  let active = 0
  let maxActive = 0
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    ports.push(request.socket.remotePort ?? -1)
    connections.push(request.headers.connection ?? '')
    active += 1
    maxActive = Math.max(maxActive, active)
    const finish = (): void => {
      response.writeHead(200, { 'content-type': 'text/plain' })
      response.end('ok')
      active -= 1
    }
    if (delayMs > 0) setTimeout(finish, delayMs)
    else finish()
  })
  resources.push({ server })
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('local server did not bind')
  return {
    server,
    url: `http://127.0.0.1:${address.port}`,
    ports,
    connections,
    get maxActive() { return maxActive },
  }
}

function managerFor(
  profiles: ReadonlyMap<string, ResolvedPiAiHttpClientConfig | undefined>,
  observe?: (metric: PiAiTransportMetric) => void,
  runtime?: () => PiAiHttpRuntime,
): PiAiHttpClientManager {
  const manager = new PiAiHttpClientManager(observe, runtime)
  resources.push({ manager })
  manager.reconcile(profiles)
  return manager
}

/** A fake runtime whose Agent counts constructions and whose fetch records calls. */
function countingRuntime(): {
  close: ReturnType<typeof vi.fn>
  constructed: () => number
  fakeFetch: ReturnType<typeof vi.fn>
  runtime: () => PiAiHttpRuntime
} {
  const close = vi.fn(() => Promise.resolve())
  let constructed = 0
  class FakeAgent {
    constructor() { constructed += 1 }
    close = close
  }
  const fakeFetch = vi.fn(async () => new Response('ok'))
  return {
    close,
    constructed: () => constructed,
    fakeFetch,
    runtime: (): PiAiHttpRuntime => ({
      Agent: FakeAgent as unknown as PiAiHttpRuntime['Agent'],
      fetch: fakeFetch as unknown as PiAiHttpRuntime['fetch'],
    }),
  }
}

/** A fake runtime whose Agent constructor always throws, counting each attempt. */
function failingRuntime(): {
  constructed: () => number
  fakeFetch: ReturnType<typeof vi.fn>
  runtime: () => PiAiHttpRuntime
} {
  let constructed = 0
  const fakeFetch = vi.fn(async () => new Response('ok'))
  return {
    constructed: () => constructed,
    fakeFetch,
    runtime: (): PiAiHttpRuntime => ({
      Agent: class {
        constructor() {
          constructed += 1
          throw new Error('agent construction failed')
        }

        close(): Promise<void> { return Promise.resolve() }
      } as unknown as PiAiHttpRuntime['Agent'],
      fetch: fakeFetch as unknown as PiAiHttpRuntime['fetch'],
    }),
  }
}

/** A fake runtime whose Agent is inert and whose fetch is the supplied mock. */
function stubRuntime(fakeFetch: ReturnType<typeof vi.fn>): () => PiAiHttpRuntime {
  class FakeAgent {
    close = vi.fn(() => Promise.resolve())
  }
  return () => ({
    Agent: FakeAgent,
    fetch: fakeFetch,
  }) as unknown as PiAiHttpRuntime
}

function expectPreparationFailure(error: unknown): asserts error is PiAiTransportError {
  expect(error).toBeInstanceOf(PiAiTransportError)
  if (!(error instanceof PiAiTransportError)) throw new Error('missing transport error')
  expect(error).toMatchObject({ kind: 'transport' })
  expect(error.message).toContain('transport preparation failed')
}

describe('provider-scoped Undici pools', () => {
  it('preserves the process global dispatchers while creating a provider agent', () => {
    const target = globalThis as unknown as Record<symbol, unknown>
    const slots = [
      Symbol.for('undici.globalDispatcher.1'),
      Symbol.for('undici.globalDispatcher.2'),
    ]
    const before = slots.map(slot => target[slot])
    const config = settings()

    managerFor(new Map([['wawapi', config]]))

    expect(slots.map(slot => target[slot])).toEqual(before)
  })

  it('keeps a provider connection alive and reuses it', async () => {
    const target = await localServer()
    const config = settings({ maxConnections: 1 })
    const manager = managerFor(new Map([['wawapi', config]]))
    const lease = manager.acquire('wawapi', config)
    if (lease === undefined) throw new Error('missing hardened client')

    await (await lease.fetch(target.url)).text()
    await (await lease.fetch(target.url)).text()
    lease.release()

    expect(target.ports).toHaveLength(2)
    expect(new Set(target.ports).size).toBe(1)
    expect(target.connections).toEqual(['keep-alive', 'keep-alive'])
  })

  it('enforces the provider maximum connection count', async () => {
    const target = await localServer(40)
    const config = settings({ maxConnections: 1 })
    const manager = managerFor(new Map([['wawapi', config]]))
    const lease = manager.acquire('wawapi', config)
    if (lease === undefined) throw new Error('missing hardened client')

    await Promise.all([
      lease.fetch(target.url).then(response => response.text()),
      lease.fetch(target.url).then(response => response.text()),
    ])
    lease.release()

    expect(target.maxActive).toBe(1)
    expect(new Set(target.ports).size).toBe(1)
  })

  it('never shares a pool between provider routes', async () => {
    const target = await localServer()
    const wawapi = settings()
    const other = settings()
    const manager = managerFor(new Map([
      ['wawapi', wawapi],
      ['wkapi', other],
    ]))
    const wawLease = manager.acquire('wawapi', wawapi)
    const otherLease = manager.acquire('wkapi', other)
    if (wawLease === undefined || otherLease === undefined) throw new Error('missing clients')

    await (await wawLease.fetch(target.url)).text()
    await (await otherLease.fetch(target.url)).text()
    wawLease.release()
    otherLease.release()

    expect(new Set(target.ports).size).toBe(2)
  })

  it('keeps a retired pool alive until its captured request releases it', async () => {
    const target = await localServer()
    const oldConfig = settings({ maxConnections: 1 })
    const newConfig = settings({ maxConnections: 2 })
    const manager = managerFor(new Map([['wawapi', oldConfig]]))
    const oldLease = manager.acquire('wawapi', oldConfig)
    if (oldLease === undefined) throw new Error('missing old client')

    manager.reconcile(new Map([['wawapi', newConfig]]))
    await (await oldLease.fetch(target.url)).text()
    const newLease = manager.acquire('wawapi', newConfig)
    if (newLease === undefined) throw new Error('missing new client')
    await (await newLease.fetch(target.url)).text()
    oldLease.release()
    newLease.release()

    expect(new Set(target.ports).size).toBe(2)
  })

  it('closes a retired pool after its leases drain', async () => {
    const fake = countingRuntime()
    const oldConfig = settings({ maxConnections: 1 })
    const newConfig = settings({ maxConnections: 2 })
    const manager = managerFor(new Map([['wawapi', oldConfig]]), undefined, fake.runtime)
    const oldLease = manager.acquire('wawapi', oldConfig)
    if (oldLease === undefined) throw new Error('missing old client')
    await oldLease.prepare()
    expect(fake.constructed()).toBe(1)
    expect(fake.close).not.toHaveBeenCalled()

    manager.reconcile(new Map([['wawapi', newConfig]]))
    expect(fake.close).not.toHaveBeenCalled()
    oldLease.release()
    await vi.waitFor(() => { expect(fake.close).toHaveBeenCalledTimes(1) })
  })

  it('reuses the live pool when the same operational settings are republished', async () => {
    const fake = countingRuntime()
    const first = settings()
    const second = settings()
    const manager = managerFor(new Map([['wawapi', first]]), undefined, fake.runtime)
    const lease = manager.acquire('wawapi', first)
    if (lease === undefined) throw new Error('missing client')
    await lease.prepare()
    lease.release()

    manager.reconcile(new Map([['wawapi', second]]))
    const next = manager.acquire('wawapi', second)
    if (next === undefined) throw new Error('missing reused client')
    await next.prepare()
    next.release()

    expect(fake.constructed()).toBe(1)
    expect(fake.close).not.toHaveBeenCalled()
  })

  it('closes managed transport on adapter shutdown', async () => {
    const fake = countingRuntime()
    const config = settings()
    const manager = managerFor(new Map([['wawapi', config]]), undefined, fake.runtime)
    const lease = manager.acquire('wawapi', config)
    if (lease === undefined) throw new Error('missing client')
    await lease.prepare()
    lease.release()

    await manager.close()
    expect(fake.close).toHaveBeenCalledTimes(1)
  })

  it('defends snapshot, duplicate release, and closed-manager boundaries', async () => {
    const config = settings()
    const other = settings({ maxConnections: 1 })
    const manager = managerFor(new Map([
      ['wawapi', config],
      ['disabled', undefined],
    ]))
    manager.reconcile(new Map([['wawapi', config]]))

    expect(manager.acquire('disabled', undefined)).toBeUndefined()
    expect(() => manager.acquire('missing', config)).toThrow(/not current/)
    expect(() => manager.acquire('wawapi', other)).toThrow(/not current/)
    const lease = manager.acquire('wawapi', config)
    if (lease === undefined) throw new Error('missing client')
    lease.release()
    lease.release()
    manager.reconcile(new Map())

    await manager.close()
    await manager.close()
    expect(() => { manager.reconcile(new Map()) }).toThrow(/manager is closed/)
  })

  it('creates exactly one agent under concurrent first fetches', async () => {
    const fake = countingRuntime()
    const config = settings()
    const manager = managerFor(new Map([['wawapi', config]]), undefined, fake.runtime)
    const first = manager.acquire('wawapi', config)
    const second = manager.acquire('wawapi', config)
    if (first === undefined || second === undefined) throw new Error('missing clients')

    await Promise.all([
      (await first.fetch('https://unused.test')).text(),
      (await second.fetch('https://unused.test')).text(),
    ])
    first.release()
    second.release()

    expect(fake.constructed()).toBe(1)
    expect(fake.fakeFetch).toHaveBeenCalledTimes(2)
    expect(fake.close).not.toHaveBeenCalled()
  })

  it('prepares the provider runtime exactly once without dispatching anything', async () => {
    const fake = countingRuntime()
    const config = settings()
    const manager = managerFor(new Map([['wawapi', config]]), undefined, fake.runtime)
    const first = manager.acquire('wawapi', config)
    const second = manager.acquire('wawapi', config)
    if (first === undefined || second === undefined) throw new Error('missing clients')

    // Sequential and concurrent preparation all resolve to the one Agent.
    await first.prepare()
    await first.prepare()
    await Promise.all([first.prepare(), second.prepare()])
    first.release()
    second.release()

    // Preparation loads the runtime and creates exactly one Agent, sends no
    // request, and leaves the pool open for later dispatch.
    expect(fake.constructed()).toBe(1)
    expect(fake.fakeFetch).not.toHaveBeenCalled()
    expect(fake.close).not.toHaveBeenCalled()
  })

  it('wraps a preparation failure as a transport error', async () => {
    const runtime = () => ({
      Agent: class {
        constructor() { throw new Error('agent construction failed') }
        close(): Promise<void> { return Promise.resolve() }
      },
      fetch: async () => { throw new Error('should never be reached') },
    }) as unknown as PiAiHttpRuntime
    const config = settings()
    const manager = managerFor(new Map([['wawapi', config]]), undefined, runtime)
    const lease = manager.acquire('wawapi', config)
    if (lease === undefined) throw new Error('missing hardened client')

    const error = await lease.prepare().catch((caught: unknown) => caught)
    lease.release()

    expect(error).toBeInstanceOf(PiAiTransportError)
    if (!(error instanceof PiAiTransportError)) throw new Error('missing transport error')
    expect(error).toMatchObject({ kind: 'transport' })
    expect(error.message).toContain('transport preparation failed')
  })

  it('retries Agent construction on the same lease after a preparation failure', async () => {
    const fake = failingRuntime()
    const config = settings()
    const manager = managerFor(new Map([['wawapi', config]]), undefined, fake.runtime)
    const lease = manager.acquire('wawapi', config)
    if (lease === undefined) throw new Error('missing hardened client')

    const first = await lease.prepare().catch((caught: unknown) => caught)
    const second = await lease.prepare().catch((caught: unknown) => caught)
    const dispatched = await lease.fetch('https://unused.test').catch((caught: unknown) => caught)
    lease.release()
    await expect(manager.close()).resolves.toBeUndefined()

    expectPreparationFailure(first)
    expectPreparationFailure(second)
    expect(dispatched).toBeInstanceOf(PiAiTransportError)
    if (!(dispatched instanceof PiAiTransportError)) throw new Error('missing transport error')
    expect(dispatched).toMatchObject({ kind: 'transport' })
    expect(fake.constructed()).toBe(3)
    expect(fake.fakeFetch).not.toHaveBeenCalled()
  })

  it('retries a shared failed entry for later leases without dispatching', async () => {
    const fake = failingRuntime()
    const config = settings()
    const manager = managerFor(new Map([['wawapi', config]]), undefined, fake.runtime)
    const leaseA = manager.acquire('wawapi', config)
    const leaseB = manager.acquire('wawapi', config)
    if (leaseA === undefined || leaseB === undefined) throw new Error('missing hardened clients')

    const first = await leaseA.prepare().catch((caught: unknown) => caught)
    const second = await leaseB.prepare().catch((caught: unknown) => caught)
    const concurrent = await Promise.all([
      leaseA.prepare().catch((caught: unknown) => caught),
      leaseB.prepare().catch((caught: unknown) => caught),
    ])
    const afterShared = await leaseA.prepare().catch((caught: unknown) => caught)
    leaseA.release()
    leaseB.release()
    await expect(manager.close()).resolves.toBeUndefined()

    for (const error of [first, second, ...concurrent, afterShared]) expectPreparationFailure(error)
    // Two sequential attempts, one shared concurrent attempt, then one retry.
    expect(fake.constructed()).toBe(4)
    expect(fake.fakeFetch).not.toHaveBeenCalled()
  })

  it('recovers on a later prepare without replaying a POST', async () => {
    let constructed = 0
    class FakeAgent {
      close = vi.fn(() => Promise.resolve())
      constructor() {
        constructed += 1
        if (constructed === 1) throw new Error('agent construction failed')
      }
    }
    const fakeFetch = vi.fn(async (_input: unknown, init?: { dispatcher?: unknown }) => {
      expect(init?.dispatcher).toBeInstanceOf(FakeAgent)
      return new Response('ok')
    })
    const runtime = (): PiAiHttpRuntime => ({
      Agent: FakeAgent as unknown as PiAiHttpRuntime['Agent'],
      fetch: fakeFetch as unknown as PiAiHttpRuntime['fetch'],
    })
    const config = settings()
    const manager = managerFor(new Map([['wawapi', config]]), undefined, runtime)
    const lease = manager.acquire('wawapi', config)
    if (lease === undefined) throw new Error('missing hardened client')

    const first = await lease.prepare().catch((caught: unknown) => caught)
    expectPreparationFailure(first)
    expect(fakeFetch).not.toHaveBeenCalled()

    await lease.prepare()
    await (await lease.fetch('https://unused.test')).text()
    lease.release()

    expect(constructed).toBe(2)
    expect(fakeFetch).toHaveBeenCalledTimes(1)
  })

  it('swallows an agent close rejection and still removes the pool', async () => {
    const close = vi.fn(() => Promise.reject(new Error('agent close failed')))
    class FakeAgent {
      close = close
    }
    const runtime = () => ({
      Agent: FakeAgent,
      fetch: vi.fn(async () => new Response('ok')),
    }) as unknown as PiAiHttpRuntime
    const config = settings()
    const manager = managerFor(new Map([['wawapi', config]]), undefined, runtime)
    const lease = manager.acquire('wawapi', config)
    if (lease === undefined) throw new Error('missing client')
    await (await lease.fetch('https://unused.test')).text()
    lease.release()

    await expect(manager.close()).resolves.toBeUndefined()
    expect(close).toHaveBeenCalledTimes(1)
    // Closing again is a no-op even after the rejected close.
    await expect(manager.close()).resolves.toBeUndefined()
  })
})

describe('transport classification and observations', () => {
  it('classifies connect timeouts through nested fetch causes', () => {
    expect(classifyPiAiTransportFailure({
      cause: { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } },
    })).toBe('connect-timeout')
    expect(classifyPiAiTransportFailure({ cause: { code: 'ETIMEDOUT' } })).toBe('connect-timeout')
    expect(classifyPiAiTransportFailure({ cause: { code: 'ECONNRESET' } })).toBe('transport')
    expect(classifyPiAiTransportFailure({ code: 'ETIMEDOUT' })).toBe('connect-timeout')
    expect(classifyPiAiTransportFailure('plain failure')).toBe('transport')
    const circular: { cause?: unknown } = {}
    circular.cause = circular
    expect(classifyPiAiTransportFailure(circular)).toBe('transport')
    const retained = new PiAiTransportError('transport', 'retained', { cause: circular })
    expect(retained).toMatchObject({ name: 'PiAiTransportError', kind: 'transport', message: 'retained' })
  })

  it('keeps metrics off by default and emits only sanitized fields when enabled', async () => {
    const target = await localServer()
    const observe = vi.fn<(metric: PiAiTransportMetric) => void>()
    const quiet = settings()
    const noisy = settings({ debugMetrics: true })
    const manager = managerFor(new Map([
      ['quiet', quiet],
      ['noisy', noisy],
    ]), observe)
    const quietLease = manager.acquire('quiet', quiet)
    const noisyLease = manager.acquire('noisy', noisy)
    if (quietLease === undefined || noisyLease === undefined) throw new Error('missing clients')

    await (await quietLease.fetch(target.url)).text()
    await (await noisyLease.fetch(target.url)).text()
    quietLease.release()
    noisyLease.release()

    const noisyEvents = observe.mock.calls.map(call => call[0])
    expect(noisyEvents.some(metric => metric.event === 'response-headers')).toBe(true)
    const headers = noisyEvents.find(metric => metric.event === 'response-headers')
    expect(headers).toMatchObject({
      provider: 'noisy', event: 'response-headers', status: 200,
    })
    expect(Object.keys(headers ?? {}).sort()).toEqual([
      'elapsedMs', 'event', 'provider', 'status',
    ])
    expect(noisyEvents.every(metric => metric.provider === 'noisy')).toBe(true)
  })

  it('emits sanitized pool counters from proven agent connection events', async () => {
    const listeners = new Map<string, Array<() => void>>()
    class FakeAgent {
      close = vi.fn(() => Promise.resolve())
      on(event: string, callback: () => void): this {
        listeners.set(event, [...listeners.get(event) ?? [], callback])
        return this
      }
    }
    const fakeFetch = vi.fn(async () => {
      for (const callback of listeners.get('connect') ?? []) callback()
      for (const callback of listeners.get('disconnect') ?? []) callback()
      for (const callback of listeners.get('connectionError') ?? []) callback()
      return new Response('ok')
    })
    const runtime = (): PiAiHttpRuntime => ({
      Agent: FakeAgent as unknown as PiAiHttpRuntime['Agent'],
      fetch: fakeFetch as unknown as PiAiHttpRuntime['fetch'],
    })
    const observe = vi.fn<(metric: PiAiTransportMetric) => void>()
    const config = settings({ debugMetrics: true })
    const manager = managerFor(new Map([['wawapi', config]]), observe, runtime)
    const lease = manager.acquire('wawapi', config)
    if (lease === undefined) throw new Error('missing client')

    await (await lease.fetch('https://unused.test')).text()
    lease.release()

    const pool = observe.mock.calls.map(call => call[0]).filter(metric => metric.event === 'pool')
    expect(pool).toEqual([
      { provider: 'wawapi', event: 'pool', connect: 1, disconnect: 0, error: 0 },
      { provider: 'wawapi', event: 'pool', connect: 1, disconnect: 1, error: 0 },
      { provider: 'wawapi', event: 'pool', connect: 1, disconnect: 1, error: 1 },
    ])
    expect(Object.keys(pool[0] ?? {}).sort()).toEqual([
      'connect', 'disconnect', 'error', 'event', 'provider',
    ])
  })

  it('does not replace a caller abort with a transport error', async () => {
    const target = await localServer(100)
    const config = settings()
    const manager = managerFor(new Map([['wawapi', config]]))
    const lease = manager.acquire('wawapi', config)
    if (lease === undefined) throw new Error('missing client')
    const controller = new AbortController()
    const pending = lease.fetch(target.url, { signal: controller.signal })
    controller.abort('caller stopped')

    const error = await pending.catch((caught: unknown) => caught)
    lease.release()

    expect(error).not.toBeInstanceOf(PiAiTransportError)
    expect(controller.signal.aborted).toBe(true)
  })

  it.each([
    ['connect-timeout', { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } }],
    ['transport', { cause: { code: 'ECONNRESET' } }],
  ] as const)('retains a %s failure at the custom fetch boundary', async (kind, failure) => {
    const fakeFetch = vi.fn(() => Promise.reject(new Error('fake fetch failed', { cause: failure })))
    const observe = vi.fn<(metric: PiAiTransportMetric) => void>()
    const config = settings({ debugMetrics: true })
    const manager = managerFor(new Map([['wawapi', config]]), observe, stubRuntime(fakeFetch))
    const lease = manager.acquire('wawapi', config)
    if (lease === undefined) throw new Error('missing client')

    const error = await lease.fetch('https://unused.test').catch((caught: unknown) => caught)
    lease.release()

    expect(error).toBeInstanceOf(PiAiTransportError)
    if (!(error instanceof PiAiTransportError)) throw new Error('missing transport error')
    expect(error).toMatchObject({ kind })
    if (kind === 'connect-timeout') {
      expect(error.message).toContain('connect timeout')
      expect(observe).toHaveBeenCalledWith(expect.objectContaining({
        provider: 'wawapi', event: 'timeout', phase: 'connect',
      }))
      expect(observe).toHaveBeenCalledWith(expect.objectContaining({
        provider: 'wawapi',
        event: 'failure',
        classification: { kind: 'timeout', phase: 'connect' },
        retryEligible: true,
      }))
    } else {
      expect(error.message).toContain('network transport failure')
      expect(observe).toHaveBeenCalledWith(expect.objectContaining({
        provider: 'wawapi',
        event: 'failure',
        classification: { kind: 'transport' },
        retryEligible: true,
      }))
    }
  })

  it('reads an abort signal from a Request and tolerates a throwing or absent observer', async () => {
    const close = vi.fn(() => Promise.resolve())
    const failure = new Error('aborted request')
    class FakeAgent {
      close = close
    }
    const runtime = () => ({
      Agent: FakeAgent,
      fetch: vi.fn(() => Promise.reject(failure)),
    }) as unknown as PiAiHttpRuntime
    const throwing = vi.fn(() => { throw new Error('metrics sink failed') })
    const config = settings({ debugMetrics: true })
    const manager = managerFor(new Map([['wawapi', config]]), throwing, runtime)
    const lease = manager.acquire('wawapi', config)
    if (lease === undefined) throw new Error('missing client')
    const controller = new AbortController()
    controller.abort('caller stopped')

    const caught = await lease.fetch(new Request('https://unused.test', {
      signal: controller.signal,
    })).catch((error: unknown) => error)
    manager.metric(config, { provider: 'wawapi', event: 'first-token', elapsedMs: 1 })
    lease.release()

    expect(caught).toBe(failure)
    expect(throwing).toHaveBeenCalledOnce()

    const quietManager = managerFor(new Map([['quiet', config]]), undefined, runtime)
    quietManager.metric(config, { provider: 'quiet', event: 'stream-end', elapsedMs: 1 })
  })

  it.each([
    [{ kind: 'transport' }, true],
    [{ kind: 'timeout', phase: 'connect' }, true],
    [{ kind: 'timeout', phase: 'first-token' }, true],
    [{ kind: 'timeout', phase: 'stream-idle' }, true],
    [{ kind: 'http', status: 408 }, true],
    [{ kind: 'http', status: 500 }, true],
    [{ kind: 'http', status: 599 }, true],
    [{ kind: 'http', status: 400 }, false],
    [{ kind: 'http', status: 401 }, false],
    [{ kind: 'http', status: 403 }, false],
    [{ kind: 'http', status: 404 }, false],
    [{ kind: 'http', status: 409 }, false],
    [{ kind: 'http', status: 422 }, false],
    [{ kind: 'http', status: 429 }, false],
    [{ kind: 'auth' }, false],
    [{ kind: 'credential' }, false],
    [{ kind: 'model' }, false],
    [{ kind: 'adapter' }, false],
    [{ kind: 'config' }, false],
    [{ kind: 'caller-abort' }, false],
  ] as const)('classifies future retry candidate %j as %s', (failure, expected) => {
    expect(isPiAiRetryEligible(failure, false)).toBe(expected)
    expect(isPiAiRetryEligible(failure, true)).toBe(false)
  })

  it.each(['text-delta', 'reasoning-delta', 'tool-call-delta'] as const)(
    'makes every failure retry-ineligible after a %s',
    (_delta) => {
      expect(isPiAiRetryEligible({ kind: 'transport' }, true)).toBe(false)
      expect(isPiAiRetryEligible({ kind: 'timeout', phase: 'stream-idle' }, true)).toBe(false)
      expect(isPiAiRetryEligible({ kind: 'http', status: 503 }, true)).toBe(false)
    },
  )

  it('emits HTTP failure classification without retrying the POST', async () => {
    const fakeFetch = vi.fn(async () => new Response('no', { status: 503 }))
    const observe = vi.fn<(metric: PiAiTransportMetric) => void>()
    const config = settings({ debugMetrics: true })
    const manager = managerFor(new Map([['wawapi', config]]), observe, stubRuntime(fakeFetch))
    const lease = manager.acquire('wawapi', config)
    if (lease === undefined) throw new Error('missing client')

    const response = await lease.fetch('https://unused.test')
    lease.release()

    expect(response.status).toBe(503)
    expect(fakeFetch).toHaveBeenCalledTimes(1)
    expect(observe).toHaveBeenCalledWith(expect.objectContaining({
      provider: 'wawapi',
      event: 'failure',
      classification: { kind: 'http', status: 503 },
      retryEligible: true,
    }))
  })
})

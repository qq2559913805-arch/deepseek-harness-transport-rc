/**
 * Provider-scoped HTTP transport for explicitly hardened pi-ai routes.
 *
 * Every route owns a separate Undici Agent. Nothing in this module changes
 * Undici's global dispatcher, so an opted-in gateway cannot alter connection
 * reuse, pooling, or timeouts for any other provider.
 *
 * @module dsh-llm-pi-ai/http-client
 */

import type { Agent } from 'undici'

type UndiciModule = typeof import('undici')
/** Injectable transport runtime used to deterministically exercise failure paths. */
export type PiAiHttpRuntime = Pick<UndiciModule, 'Agent' | 'fetch'>
let undiciModule: UndiciModule | undefined
let undiciLoad: Promise<UndiciModule> | undefined

function sameDescriptor(left: PropertyDescriptor | undefined, right: PropertyDescriptor | undefined): boolean {
  if (left === undefined || right === undefined) return left === right
  return left.configurable === right.configurable
    && left.enumerable === right.enumerable
    && left.writable === right.writable
    && Object.is(left.value, right.value)
    // String-keyed reads: the descriptor's accessor functions are the very
    // values under comparison, so referencing them as methods would be wrong.
    && Object.is(Reflect.get(left, 'get'), Reflect.get(right, 'get'))
    && Object.is(Reflect.get(left, 'set'), Reflect.get(right, 'set'))
}

/** Load the external Undici runtime without changing process dispatcher state. */
async function loadUndici(): Promise<UndiciModule> {
  if (undiciModule !== undefined) return undiciModule
  undiciLoad ??= (async () => {
    // Native fetch lazily initializes these slots. Do that without network I/O,
    // then retain descriptors as well as values before importing external Undici.
    await globalThis.fetch('data:text/plain,dsh-undici-bootstrap')
    const target = globalThis as unknown as Record<symbol, unknown>
    const slots = [Symbol.for('undici.globalDispatcher.1'), Symbol.for('undici.globalDispatcher.2')]
    const before = slots.map(slot => ({ value: target[slot], descriptor: Object.getOwnPropertyDescriptor(target, slot) }))
    const loaded = await import('undici')
    const after = slots.map(slot => ({ value: target[slot], descriptor: Object.getOwnPropertyDescriptor(target, slot) }))
    for (let index = 0; index < slots.length; index += 1) {
      if (!Object.is(before[index]?.value, after[index]?.value)
        || !sameDescriptor(before[index]?.descriptor, after[index]?.descriptor)) {
        throw new Error('external Undici changed the process dispatcher state')
      }
    }
    undiciModule = loaded
    return loaded
  })()
  try {
    return await undiciLoad
  } catch (error) {
    undiciLoad = undefined
    throw error
  }
}

/** Phase-one retry declaration. Values above zero are intentionally rejected. */
export interface PiAiHttpRetryConfig {
  /** Maximum retries after the first request. Phase one supports only zero. */
  maxRetries?: number
}

/** Opt-in provider transport settings as written in one provider profile. */
export interface PiAiHttpClientConfig {
  /** Enable the provider-scoped Undici transport. Omission keeps legacy transport behavior. */
  enabled?: boolean
  /** Maximum live connections for this provider and origin. */
  maxConnections?: number
  /** Maximum time to establish a TCP/TLS connection. */
  connectTimeoutMs?: number
  /** Maximum time from dispatch until the first translated stream chunk. */
  firstTokenTimeoutMs?: number
  /** How long an unused pooled connection remains eligible for reuse. */
  keepAliveTimeoutMs?: number
  /** Reserved retry surface; phase one requires `maxRetries: 0`. */
  retry?: PiAiHttpRetryConfig
  /** Emit sanitized timing/pool observations through the adapter callback. */
  debugMetrics?: boolean
}

/** Fully validated settings for an enabled provider-scoped client. */
export interface ResolvedPiAiHttpClientConfig {
  readonly enabled: true
  readonly maxConnections: number
  readonly connectTimeoutMs: number
  readonly firstTokenTimeoutMs: number
  readonly keepAliveTimeoutMs: number
  readonly retry: Readonly<{ maxRetries: 0 }>
  readonly debugMetrics: boolean
}

/** Future retry-classifier input. No phase-one code executes the decision. */
export type PiAiRetryFailure =
  | { kind: 'transport' }
  | { kind: 'timeout'; phase: 'connect' | 'first-token' | 'stream-idle' }
  | { kind: 'http'; status: number }
  | { kind: 'auth' | 'credential' | 'model' | 'adapter' | 'config' | 'caller-abort' }

/** Sanitized observations. They deliberately contain no URLs, headers, or content. */
export type PiAiTransportMetric =
  | { provider: string; event: 'response-headers'; elapsedMs: number; status: number }
  | { provider: string; event: 'first-token'; elapsedMs: number }
  | { provider: string; event: 'stream-end'; elapsedMs: number }
  | { provider: string; event: 'timeout'; phase: 'connect' | 'first-token' | 'stream-idle'; elapsedMs: number }
  | { provider: string; event: 'pool'; connect: number; disconnect: number; error: number }
  | { provider: string; event: 'failure'; classification: PiAiRetryFailure; retryEligible: boolean }

/** Receives sanitized observations only when the owning provider enables them. */
export type PiAiTransportMetricObserver = (metric: PiAiTransportMetric) => void

/** Transport failures retained before pi-ai flattens the original cause. */
export class PiAiTransportError extends Error {
  override name = 'PiAiTransportError'

  constructor(
    readonly kind: 'connect-timeout' | 'transport',
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options)
  }
}

/**
 * Classify a future retry candidate without performing a retry.
 *
 * A response delta makes every outcome ineligible, including a later idle
 * timeout or 5xx-looking provider error, because replaying the POST could
 * duplicate text, tool calls, or billing.
 * @param failure - the classified failure under consideration.
 * @param outputStarted - whether any response delta has already been produced.
 * @returns whether a future retry layer may consider this failure.
 */
export function isPiAiRetryEligible(failure: PiAiRetryFailure, outputStarted: boolean): boolean {
  if (outputStarted) return false
  switch (failure.kind) {
    case 'transport':
    case 'timeout':
      return true
    case 'http':
      return failure.status === 408 || (failure.status >= 500 && failure.status <= 599)
    case 'auth':
    case 'credential':
    case 'model':
    case 'adapter':
    case 'config':
    case 'caller-abort':
      return false
  }
}

/** One in-flight operation's reference to a provider pool. */
export interface PiAiHttpClientLease {
  readonly fetch: typeof globalThis.fetch
  /**
   * Load the provider's transport runtime and create its Agent without
   * dispatching anything: no model request, no provider connection, no retry,
   * no change to the process dispatcher. Resolves once the pool is ready to
   * dispatch, so the first-token deadline can start after transport cold
   * initialization instead of racing it. A failure is this provider's alone:
   * it rejects with a `PiAiTransportError` (`kind: 'transport'`).
   */
  prepare(): Promise<void>
  release(): void
}

interface ClientEntry {
  readonly provider: string
  /** Rebound to the current snapshot when operational settings are unchanged. */
  config: ResolvedPiAiHttpClientConfig
  readonly fetch: typeof globalThis.fetch
  readonly initialize: () => Promise<PiAiHttpRuntime>
  runtime?: PiAiHttpRuntime
  agent?: Agent
  initializing?: Promise<PiAiHttpRuntime>
  active: number
  retired: boolean
  closing?: Promise<void>
}

/** Operational equality: republishing the same pool settings must not recreate it. */
function sameResolvedHttpClient(
  left: ResolvedPiAiHttpClientConfig | undefined,
  right: ResolvedPiAiHttpClientConfig,
): left is ResolvedPiAiHttpClientConfig {
  return left !== undefined
    && left.maxConnections === right.maxConnections
    && left.connectTimeoutMs === right.connectTimeoutMs
    && left.firstTokenTimeoutMs === right.firstTokenTimeoutMs
    && left.keepAliveTimeoutMs === right.keepAliveTimeoutMs
    && left.debugMetrics === right.debugMetrics
}

function errorCode(error: unknown): string | undefined {
  let candidate: unknown = error
  const visited = new Set<unknown>()
  while (typeof candidate === 'object' && candidate !== null && !visited.has(candidate)) {
    visited.add(candidate)
    const code: unknown = Reflect.get(candidate, 'code')
    if (typeof code === 'string') return code
    candidate = Reflect.get(candidate, 'cause')
  }
  return undefined
}

/**
 * Classify the retained Undici/cause chain before pi-ai flattens it.
 * @param error - the thrown value whose cause chain may carry an Undici code.
 * @returns `connect-timeout` for a connect-deadline code, otherwise `transport`.
 */
export function classifyPiAiTransportFailure(error: unknown): 'connect-timeout' | 'transport' {
  const code = errorCode(error)
  return code === 'UND_ERR_CONNECT_TIMEOUT' || code === 'ETIMEDOUT'
    ? 'connect-timeout'
    : 'transport'
}

function inputSignal(input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit): AbortSignal | undefined {
  if (init?.signal !== undefined && init.signal !== null) return init.signal
  return typeof Request !== 'undefined' && input instanceof Request ? input.signal : undefined
}

/**
 * Owns all provider pools for one adapter instance.
 *
 * Reconciliation retires a changed route's old pool. An in-flight lease keeps
 * that pool alive until its stream exits, while the next request immediately
 * uses the new route-specific pool.
 */
export class PiAiHttpClientManager {
  private readonly current = new Map<string, ClientEntry>()
  private readonly entries = new Set<ClientEntry>()
  private closed = false

  constructor(
    private readonly observe?: PiAiTransportMetricObserver,
    private readonly runtime: () => PiAiHttpRuntime | Promise<PiAiHttpRuntime> = loadUndici,
  ) {}

  private emit(config: ResolvedPiAiHttpClientConfig, metric: PiAiTransportMetric): void {
    if (!config.debugMetrics) return
    try {
      this.observe?.(metric)
    } catch (_observerFailure) {
      // Diagnostics are strictly best effort and cannot change a request.
    }
  }

  private create(provider: string, config: ResolvedPiAiHttpClientConfig): ClientEntry {
    let runtime: PiAiHttpRuntime | undefined
    // Assigned after the closures below so they can capture it; the entry's
    // identity is what the fetch/initialize closures publish to callers.
    // oxlint-disable-next-line prefer-const -- the assignment is a real reassignment the closures depend on.
    let entry: ClientEntry
    const initialize = async (): Promise<PiAiHttpRuntime> => {
      if (entry.runtime !== undefined) return entry.runtime
      if (entry.initializing !== undefined) return entry.initializing
      entry.initializing = (async () => {
        const loaded = runtime ?? await this.runtime()
        // Construct the Agent first. Publishing `entry.runtime` before that
        // would make a later prepare() treat a failed Agent as ready and
        // dispatch through `dispatcher: undefined` — the global fallback.
        const agent = new loaded.Agent({
          maxOrigins: 1,
          connections: config.maxConnections,
          connectTimeout: config.connectTimeoutMs,
          keepAliveTimeout: config.keepAliveTimeoutMs,
          keepAliveMaxTimeout: config.keepAliveTimeoutMs,
          keepAliveTimeoutThreshold: Math.min(1_000, Math.max(1, Math.floor(config.keepAliveTimeoutMs / 2))),
          headersTimeout: 0,
          bodyTimeout: 0,
          pipelining: 1,
          allowH2: false,
        })
        const pool = { connect: 0, disconnect: 0, error: 0 }
        const emitPool = (): void => {
          this.emit(entry.config, { provider, event: 'pool', ...pool })
        }
        // Fake runtimes used in unit tests may omit EventEmitter. Real Undici
        // Agents expose connect/disconnect/connectionError; those are the only
        // pool counters this layer can prove.
        if (typeof agent.on === 'function') {
          agent.on('connect', () => { pool.connect += 1; emitPool() })
          agent.on('disconnect', () => { pool.disconnect += 1; emitPool() })
          agent.on('connectionError', () => { pool.error += 1; emitPool() })
        }
        runtime = loaded
        entry.runtime = loaded
        entry.agent = agent
        return loaded
      })()
      try {
        return await entry.initializing
      } finally {
        delete entry.initializing
      }
    }
    const providerFetch: typeof globalThis.fetch = async (input, init) => {
      const started = performance.now()
      try {
        const loaded = await initialize()
        // `initialize` resolves only after the provider agent exists (it is
        // created inside the shared initialization promise), so the cast is
        // type-only and carries no runtime check.
        const response = await loaded.fetch(
          input as Parameters<typeof loaded.fetch>[0],
          { ...init, dispatcher: entry.agent as Agent, redirect: 'error' } as Parameters<typeof loaded.fetch>[1],
        )
        this.emit(entry.config, {
          provider,
          event: 'response-headers',
          elapsedMs: performance.now() - started,
          status: response.status,
        })
        if (response.status >= 400) {
          const classification: PiAiRetryFailure = { kind: 'http', status: response.status }
          this.emit(entry.config, {
            provider,
            event: 'failure',
            classification,
            retryEligible: isPiAiRetryEligible(classification, false),
          })
        }
        return response as unknown as Response
      } catch (error: unknown) {
        if (inputSignal(input, init)?.aborted === true) throw error
        const connectTimeout = classifyPiAiTransportFailure(error) === 'connect-timeout'
        const classification: PiAiRetryFailure = connectTimeout
          ? { kind: 'timeout', phase: 'connect' }
          : { kind: 'transport' }
        if (connectTimeout) {
          this.emit(entry.config, {
            provider,
            event: 'timeout',
            phase: 'connect',
            elapsedMs: performance.now() - started,
          })
        }
        this.emit(entry.config, {
          provider,
          event: 'failure',
          classification,
          retryEligible: isPiAiRetryEligible(classification, false),
        })
        if (connectTimeout) {
          throw new PiAiTransportError(
            'connect-timeout',
            `pi-ai provider "${provider}" connect timeout after ${config.connectTimeoutMs}ms`,
            { cause: error },
          )
        }
        throw new PiAiTransportError(
          'transport',
          `pi-ai provider "${provider}" network transport failure`,
          { cause: error },
        )
      }
    }
    entry = {
      provider,
      config,
      fetch: providerFetch,
      initialize,
      active: 0,
      retired: false,
    }
    this.entries.add(entry)
    return entry
  }

  private retire(entry: ClientEntry): void {
    entry.retired = true
    if (entry.active === 0) void this.beginClose(entry)
  }

  private beginClose(entry: ClientEntry): Promise<void> {
    if (entry.agent === undefined && entry.initializing === undefined) {
      this.entries.delete(entry)
      return Promise.resolve()
    }
    const initialized = entry.initializing ?? Promise.resolve(entry.runtime)
    entry.closing ??= initialized
      .then(() => entry.agent?.close())
      .catch(() => undefined)
      .then(() => { this.entries.delete(entry) })
    return entry.closing
  }

  /**
   * Publish the enabled clients for one immutable profile snapshot.
   * @param profiles - the current provider routes and their resolved HTTP clients.
   */
  reconcile(profiles: ReadonlyMap<string, ResolvedPiAiHttpClientConfig | undefined>): void {
    if (this.closed) throw new Error('pi-ai HTTP client manager is closed')
    for (const [provider, entry] of this.current) {
      const next = profiles.get(provider)
      if (sameResolvedHttpClient(next, entry.config)) {
        // Keep the live Agent and accept the new snapshot's config object so
        // the next acquire() can match by identity.
        entry.config = next
        continue
      }
      this.current.delete(provider)
      this.retire(entry)
    }
    for (const [provider, config] of profiles) {
      if (config === undefined || this.current.has(provider)) continue
      this.current.set(provider, this.create(provider, config))
    }
  }

  /**
   * Acquire the current pool for one exact resolved provider profile.
   * @param provider - the route key whose pool is requested.
   * @param config - the resolved client captured with that route, or omission for legacy transport.
   * @returns a lease on the current pool, or `undefined` when the route is not opted in.
   */
  acquire(provider: string, config: ResolvedPiAiHttpClientConfig | undefined): PiAiHttpClientLease | undefined {
    if (config === undefined) return undefined
    const entry = this.current.get(provider)
    if (entry === undefined || entry.config !== config) {
      throw new Error(`pi-ai HTTP client snapshot for provider "${provider}" is not current`)
    }
    entry.active += 1
    let released = false
    return {
      fetch: entry.fetch,
      prepare: async () => {
        try {
          await entry.initialize()
        } catch (error) {
          throw new PiAiTransportError(
            'transport',
            `pi-ai provider "${provider}" transport preparation failed`,
            { cause: error },
          )
        }
      },
      release: () => {
        if (released) return
        released = true
        entry.active -= 1
        if (entry.retired && entry.active === 0) void this.beginClose(entry)
      },
    }
  }

  /**
   * Emit an adapter-level observation through the same provider gate.
   * @param config - the resolved client that owns the observation.
   * @param metric - the sanitized timing or pool event.
   */
  metric(config: ResolvedPiAiHttpClientConfig, metric: PiAiTransportMetric): void {
    this.emit(config, metric)
  }

  /** Gracefully close every provider pool owned by this adapter. */
  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    const entries = [...this.entries]
    this.current.clear()
    for (const entry of entries) entry.retired = true
    await Promise.all(entries.map(entry => this.beginClose(entry)))
  }
}

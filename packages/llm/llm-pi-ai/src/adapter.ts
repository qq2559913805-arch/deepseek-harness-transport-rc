/**
 * Generic pi-ai-backed implementation of the Harness LLM seam.
 *
 * Each resolution produces one **immutable** snapshot — the profiles plus a
 * `Models` collection holding the `Provider` each route built — and an
 * operation captures a whole snapshot before its first `await`. A
 * configuration change builds a *new* collection rather than mutating the one
 * in use, because `Models.streamSimple()` is lazy: it resolves the provider
 * when the stream is first consumed, which is after the credential await, so a
 * mutated collection would let a request that started under one configuration
 * finish under another — or fail with a provider that no longer exists. This is
 * what makes the seam's per-step call freeze (`llm.prepareCall()`) hold all the
 * way down: switching models mid-reply takes effect on the next step, never
 * inside the one in flight.
 *
 * Credentials stay outside that collection. The harness resolves a route's key
 * through its own seam and passes it as the request's `apiKey` option, which
 * pi-ai treats as the highest-priority auth override — so `Models` never holds
 * a credential store and the harness keeps its fail-loud reference semantics.
 *
 * @module dsh-llm-pi-ai/adapter
 */

import { createModels, getSupportedThinkingLevels } from '@earendil-works/pi-ai'
import type {
  Api,
  Model,
  Models,
  ModelThinkingLevel,
  MutableModels,
  SimpleStreamOptions,
  ThinkingLevel,
} from '@earendil-works/pi-ai'
import {
  attributionHeaders,
  contentHasImage,
  LlmAdapter,
  LlmError,
  ReasoningEffortId,
} from '@deepseek-ai/dsh-llm'
import type {
  GenerateOptions,
  LlmModelInfo,
  LlmProviderInfo,
  LlmResolvedModelInfo,
  ReasoningEffortId as ReasoningEffortIdType,
  ResolvedRetryPolicy,
  StreamChunk,
} from '@deepseek-ai/dsh-llm'
import type { AttachmentStore } from '@deepseek-ai/dsh-attachment'
import { idleWatchdog, TimeoutReason, timeoutOf } from '@deepseek-ai/dsh-timeout'
import type { ResolvedPiAiProviderProfile } from './config.ts'
import { toPiContext } from './context.ts'
import { isPiAiRetryEligible, PiAiHttpClientManager } from './http-client.ts'
import type { PiAiRetryFailure, PiAiTransportMetricObserver } from './http-client.ts'
import { toStreamChunks } from './stream.ts'

const FIRST_TOKEN_TIMEOUT = 'LLM_FIRST_TOKEN_TIMEOUT'
const STREAM_IDLE_TIMEOUT = 'LLM_STREAM_IDLE_TIMEOUT'

/** One resolution's frozen view: the profiles and the collection built from them. */
interface PiAiSnapshot {
  /** The resolved profiles this collection was built from, used as its identity. */
  profiles: ReadonlyMap<string, ResolvedPiAiProviderProfile>
  /** Providers for exactly those profiles; never mutated once published. */
  models: Models
}

/** Constructor options for {@link PiAiAdapter}: the two resolution hooks the plugin owns. */
export interface PiAiAdapterOptions {
  /** Current validated profiles by provider route; called once per operation. */
  profiles: () => ReadonlyMap<string, ResolvedPiAiProviderProfile>
  /**
   * Resolve the credential for one already-resolved profile; called once per
   * stream call and frozen for that call. `undefined` defers to the route's own
   * pi-ai auth, which for an installed catalog route is its provider-native
   * ambient discovery; the plugin allows that only for a profile naming no
   * credential at all, because a named reference that misses throws `LlmError`
   * `MISSING_CREDENTIAL` rather than falling back.
   */
  resolveApiKey: (provider: string, profile: ResolvedPiAiProviderProfile) => Promise<string | undefined>
  /** Resolve the optional durable attachment service at request time. */
  resolveAttachments?: () => AttachmentStore | undefined
  /**
   * Observe one assistant history message degrading to provider-neutral
   * conversion because its stored replay state is unusable by this build.
   */
  onReplayDegrade?: (detail: { provider: string; model: string; reason: string }) => void
  /** Receive sanitized provider transport observations for routes that explicitly enable them. */
  onTransportMetric?: PiAiTransportMetricObserver
}

/** Copy profile stream knobs into pi-ai's common option vocabulary. */
function profileOptions(
  profile: ResolvedPiAiProviderProfile,
  reasoning: ModelThinkingLevel | undefined,
  apiKey: string | undefined,
): SimpleStreamOptions {
  const enabledReasoning: ThinkingLevel | undefined = reasoning === 'off' ? undefined : reasoning
  return {
    ...apiKey === undefined ? {} : { apiKey },
    ...enabledReasoning === undefined ? {} : { reasoning: enabledReasoning },
    ...profile.thinkingBudgets === undefined ? {} : { thinkingBudgets: profile.thinkingBudgets },
    ...profile.cacheRetention === undefined ? {} : { cacheRetention: profile.cacheRetention },
    ...profile.transport === undefined ? {} : { transport: profile.transport },
    // Hardened HTTP routes use separate connect/first-token/idle deadlines;
    // the SDK's broad whole-request timeout would collapse those phases.
    ...profile.timeoutMs === undefined || profile.httpClient !== undefined ? {} : { timeoutMs: profile.timeoutMs },
    ...profile.websocketConnectTimeoutMs === undefined ? {} : { websocketConnectTimeoutMs: profile.websocketConnectTimeoutMs },
    // The agent recovery layer owns visible attempts; one adapter call is one SDK attempt.
    maxRetries: 0,
  }
}

/**
 * The profile default this exact model can actually take, for DESCRIBING it.
 * A configured level the model does not support yields none rather than
 * throwing: `resolveModel` builds the model catalog, and a catalog that fails
 * takes its whole provider out of every picker — so one mis-set profile field
 * would hide every model on the route, including the ones that support the
 * level. The request path still refuses, which is where a bad configuration
 * belongs: describing what a model can do must not fail because a deployment
 * asked it for something it cannot.
 * @param model - the resolved model descriptor.
 * @param effort - the profile's configured level, if any.
 * @returns the level when this model supports it, otherwise undefined.
 */
function describableReasoningLevel(
  model: Model<Api>,
  effort: ReasoningEffortIdType | ModelThinkingLevel | undefined,
): ModelThinkingLevel | undefined {
  if (effort === undefined) return undefined
  return getSupportedThinkingLevels(model).some(level => level === effort)
    ? effort as ModelThinkingLevel
    : undefined
}

/** Validate an explicit Harness/profile effort without invoking pi-ai's clamp. */
function resolveReasoningLevel(
  model: Model<Api>,
  effort: ReasoningEffortIdType | ModelThinkingLevel | undefined,
): ModelThinkingLevel | undefined {
  if (effort === undefined) return undefined
  const supported = getSupportedThinkingLevels(model)
  if (supported.some(level => level === effort)) return effort as ModelThinkingLevel
  throw new LlmError(
    `pi-ai provider "${model.provider}" model "${model.id}" does not support reasoning effort "${effort}"`,
    'UNSUPPORTED_REASONING_EFFORT',
  )
}

/**
 * Selectable reasoning efforts for one model, or nothing at all.
 *
 * A model that carries no reasoning metadata — every hand-declared one, and
 * every catalog model pi-ai marks as non-reasoning — is reported by pi-ai as
 * supporting the single level `off`. Passing that through would offer a control
 * that cannot do what it says: `off` is translated to *omitting* the reasoning
 * option, which for such a model is byte-for-byte the same request as naming no
 * effort — so a provider whose own default is to think would keep thinking with
 * `off` selected. Omitting `reasoning` entirely is the seam's way of saying the
 * capability is unavailable, which leaves the surface offering only the
 * provider's default.
 * @param model - the resolved model descriptor.
 * @param defaultLevel - the profile's configured effort, already validated.
 * @returns the `reasoning` field, or an empty object when none can be offered.
 */
function reasoningInfo(
  model: Model<Api>,
  defaultLevel: ModelThinkingLevel | undefined,
): Pick<LlmResolvedModelInfo, 'reasoning'> | Record<string, never> {
  if (!model.reasoning) return {}
  const levels = getSupportedThinkingLevels(model)
  return {
    reasoning: {
      efforts: levels.map(level => ({
        id: ReasoningEffortId(level),
        name: `${level.charAt(0).toUpperCase()}${level.slice(1)}`,
      })),
      ...defaultLevel === undefined ? {} : { defaultEffort: ReasoningEffortId(defaultLevel) },
    },
  }
}

/** A streamed model delta permanently forbids replaying the same POST. */
function isOutputDelta(chunk: StreamChunk): boolean {
  return chunk.type === 'text-delta' || chunk.type === 'reasoning-delta' || chunk.type === 'tool-call-delta'
}

/** Merge deployment headers while removing case-insensitive attribution collisions. */
function requestHeaders(headers: Readonly<Record<string, string>> | undefined): Record<string, string> {
  const attribution = attributionHeaders()
  const reserved = new Set(Object.keys(attribution).map(name => name.toLowerCase()))
  return {
    ...Object.fromEntries(Object.entries(headers ?? {}).filter(([name]) => !reserved.has(name.toLowerCase()))),
    ...attribution,
  }
}

/** Race one lazy stream read against staged timeout or caller cancellation. */
async function nextWithSignal<T>(iterator: AsyncIterator<T>, signal: AbortSignal): Promise<IteratorResult<T>> {
  if (signal.aborted) throw signal.reason
  // `{ once: true }` removes the listener when the signal aborts; when the
  // read wins instead, the listener stays attached to a per-stream signal
  // that is discarded with the stream, and a later abort on an already-settled
  // race is a rejection Promise.race already observes.
  const aborted = new Promise<never>((_resolve, reject) => {
    signal.addEventListener('abort', () => {
      const reason: unknown = signal.reason
      // A caller abort reason may be any value; the harness vocabulary only
      // reads the signal (timeoutOf) and the caller's own signal afterwards.
      reject(reason instanceof Error ? reason : new Error(String(reason)))
    }, { once: true })
  })
  return Promise.race([iterator.next(), aborted])
}

/**
 * pi-ai-backed multi-provider adapter. Each operation reads the current
 * profiles, so a configuration change reaches the next request without a
 * restart; model descriptors come from the collection those profiles built.
 */
export class PiAiAdapter extends LlmAdapter {
  private snapshot: PiAiSnapshot | undefined
  private readonly httpClients: PiAiHttpClientManager

  constructor(private readonly config: PiAiAdapterOptions) {
    super()
    this.httpClients = new PiAiHttpClientManager(config.onTransportMetric)
  }

  /**
   * The snapshot for the current profiles. Resolution memoizes its result, so
   * an unchanged configuration is recognized by identity; a changed one gets a
   * brand-new collection, leaving any snapshot an operation already captured
   * untouched for as long as that operation holds it.
   */
  private current(): PiAiSnapshot {
    const profiles = this.config.profiles()
    if (this.snapshot?.profiles === profiles) return this.snapshot
    const models: MutableModels = createModels()
    for (const profile of profiles.values()) models.setProvider(profile.piProvider)
    this.httpClients.reconcile(new Map(
      [...profiles].map(([provider, profile]) => [provider, profile.httpClient] as const),
    ))
    this.snapshot = { profiles, models }
    return this.snapshot
  }

  /** Gracefully close every provider pool owned by this adapter instance. */
  close(): Promise<void> {
    return this.httpClients.close()
  }

  /** The profile for one route within one snapshot, or the not-owned failure. */
  private profileOf(snapshot: PiAiSnapshot, provider: string): ResolvedPiAiProviderProfile {
    const profile = snapshot.profiles.get(provider)
    if (profile === undefined) {
      throw new LlmError(`pi-ai adapter does not own provider "${provider}"`, 'NO_ADAPTER')
    }
    return profile
  }

  /** The configured descriptor for one exact route/model pair within one snapshot. */
  private modelOf(snapshot: PiAiSnapshot, provider: string, model: string): Model<Api> {
    this.profileOf(snapshot, provider)
    const resolved = snapshot.models.getModel(provider, model)
    if (resolved === undefined) {
      throw new LlmError(`pi-ai provider "${provider}" has no configured model "${model}"`, 'UNKNOWN_MODEL')
    }
    return resolved
  }

  override providerInfo(provider: string): LlmProviderInfo {
    // The configured name, not the route key: `displayName` exists so a
    // deployment can label a route, and a label only the configuration surface
    // reads would leave every selector showing the raw key.
    return { id: provider, name: this.current().profiles.get(provider)?.displayName ?? provider }
  }

  override providerRetryPolicy(provider: string): ResolvedRetryPolicy | undefined {
    return this.current().profiles.get(provider)?.retryPolicy
  }

  override listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    return Promise.resolve().then(() => {
      const snapshot = this.current()
      this.profileOf(snapshot, provider)
      return snapshot.models.getModels(provider).map(model => ({
        provider,
        id: model.id,
        name: model.name,
        inputModalities: [...model.input],
      }))
    })
  }

  override resolveModel(
    provider: string,
    model: string,
    _signal?: AbortSignal,
  ): Promise<LlmResolvedModelInfo> {
    return Promise.resolve().then(() => {
      const snapshot = this.current()
      const profile = this.profileOf(snapshot, provider)
      const resolvedModel = this.modelOf(snapshot, provider, model)
      const defaultLevel = describableReasoningLevel(resolvedModel, profile.reasoning)
      // Only a cap the deployment configured is a request default; the
      // catalog's `maxTokens` sizes the model and stops there.
      const configuredMaxTokens = profile.configuredMaxTokens.get(model)
      return {
        provider,
        id: model,
        name: resolvedModel.name,
        inputModalities: [...resolvedModel.input],
        context: { contextWindow: resolvedModel.contextWindow },
        ...configuredMaxTokens === undefined ? {} : { defaultMaxTokens: configuredMaxTokens },
        ...reasoningInfo(resolvedModel, defaultLevel),
      }
    })
  }

  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    if (options.stop !== undefined) {
      throw new LlmError('llm-pi-ai does not support GenerateOptions.stop', 'UNSUPPORTED_OPTION')
    }
    // One capture per stream call, taken before any await: the profile, the
    // model descriptor, and the collection all come from the same immutable
    // snapshot, and the credential freezes with them. A configuration change
    // mid-request builds a separate snapshot, so this request finishes under
    // the one it started with and the next call picks up the new one.
    const snapshot = this.current()
    const profile = this.profileOf(snapshot, options.provider)
    const model = this.modelOf(snapshot, options.provider, options.model)
    const reasoning = resolveReasoningLevel(
      model,
      options.reasoningEffort ?? profile.reasoning,
    )
    const httpClient = profile.httpClient
    // Acquired before the first await so a dynamic configuration swap can
    // retire, but cannot close, this snapshot's provider pool mid-request.
    const client = this.httpClients.acquire(options.provider, httpClient)
    try {
      const apiKey = await this.config.resolveApiKey(options.provider, profile)

      // A caller cancellation before pi-ai's lazy auth setup cannot reach the
      // provider parser. Terminate in Harness vocabulary here so the setup
      // wrapper cannot reclassify that cancellation as a provider error.
      if (options.signal?.aborted) {
        yield {
          type: 'finish',
          reason: {
            kind: 'aborted',
            failure: { message: 'pi-ai request aborted by caller', code: 'ABORTED' },
          },
        }
        return
      }

      const consumer = new AbortController()
      const upstream = options.signal === undefined
        ? consumer.signal
        : AbortSignal.any([options.signal, consumer.signal])
      const streamIdleTimeoutMs = profile.streamIdleTimeoutMs
      // Request conversion is not provider wait time. Keep it outside the
      // first-token deadline while preserving the existing caller-abort
      // classification for a conversion failure racing cancellation.
      const context = await (async () => {
        try {
          const containsImage = options.messages.some(message => contentHasImage(message.content))
          if (containsImage && !model.input.includes('image')) {
            throw new LlmError(`pi-ai model "${model.id}" does not support image input`, 'UNSUPPORTED_CONTENT')
          }
          const attachments = containsImage ? this.config.resolveAttachments?.() : undefined
          if (containsImage && attachments === undefined) {
            throw new LlmError('pi-ai image input requires the durable attachment service', 'UNSUPPORTED_CONTENT')
          }
          const onReplayDegrade = (reason: string): void => {
            this.config.onReplayDegrade?.({ provider: options.provider, model: options.model, reason })
          }
          return attachments === undefined
            ? toPiContext(options, undefined, onReplayDegrade)
            : await toPiContext(options, attachments, onReplayDegrade, profile.maxRequestImageBytes)
        } catch (error: unknown) {
          consumer.abort('pi-ai request conversion stopped')
          if (options.signal?.aborted) {
            throw new LlmError('pi-ai request aborted by caller', 'ABORTED', { cause: error })
          }
          throw error
        }
      })()
      // Transport preparation runs BEFORE the first-token deadline starts:
      // loading the external Undici runtime, verifying the process dispatcher
      // is untouched, and creating this provider's Agent can take tens of
      // milliseconds on a cold process, and none of that is provider wait
      // time. Preparation dispatches nothing and connects nothing; a failure
      // fails this hardened provider closed rather than the whole adapter.
      if (client !== undefined) {
        try {
          await client.prepare()
        } catch (error) {
          if (options.signal?.aborted) {
            throw new LlmError('pi-ai request aborted by caller', 'ABORTED', { cause: error })
          }
          throw new LlmError(
            `pi-ai provider "${options.provider}" transport preparation failed`,
            'TRANSPORT',
            { cause: error },
          )
        }
        // The caller may have cancelled while the transport was preparing.
        if (options.signal?.aborted) {
          yield {
            type: 'finish',
            reason: {
              kind: 'aborted',
              failure: { message: 'pi-ai request aborted by caller', code: 'ABORTED' },
            },
          }
          return
        }
      }
      // The first-token wait starts at the first read demand — never at
      // response headers: a provider that accepts the POST and then never
      // sends response headers must still hit the deadline. The timer is
      // armed only after transport preparation above, so a cold runtime
      // import cannot expire the deadline before the SDK has dispatched and
      // the SDK then refuses to send an already-aborted request. Arming on
      // the first demand keeps the deadline covering pool wait, request
      // dispatch, response headers, and the first translated output.
      const firstTokenTimer = new AbortController()
      let firstTokenTimerId: ReturnType<typeof setTimeout> | undefined
      let firstTokenArmed = false
      const armFirstTokenTimer = (): void => {
        if (firstTokenArmed || httpClient === undefined) return
        firstTokenArmed = true
        firstTokenTimerId = setTimeout(() => {
          firstTokenTimer.abort(new TimeoutReason(FIRST_TOKEN_TIMEOUT, httpClient.firstTokenTimeoutMs))
        }, httpClient.firstTokenTimeoutMs)
      }
      // Unconditional so one signal serves both hardened and legacy routes:
      // the timer never arms on legacy routes, where the deadline therefore
      // behaves exactly like the upstream cancellation signal.
      const firstTokenSignal = AbortSignal.any([upstream, firstTokenTimer.signal])
      using watchdog = idleWatchdog(
        firstTokenSignal,
        streamIdleTimeoutMs,
        STREAM_IDLE_TIMEOUT,
      )
      const requestStartedAt = performance.now()
      let outputStarted = false
      const observeFailure = (classification: PiAiRetryFailure): void => {
        if (httpClient === undefined) return
        this.httpClients.metric(httpClient, {
          provider: options.provider,
          event: 'failure',
          classification,
          retryEligible: isPiAiRetryEligible(classification, outputStarted),
        })
      }

      try {
        const events = snapshot.models.streamSimple(model, context, {
          ...profileOptions(profile, reasoning, apiKey),
          ...options.temperature === undefined ? {} : { temperature: options.temperature },
          ...options.maxTokens === undefined ? {} : { maxTokens: options.maxTokens },
          ...options.sessionId === undefined ? {} : { sessionId: String(options.sessionId) },
          signal: watchdog.signal,
          ...client === undefined ? {} : { fetch: client.fetch },
          // Profile headers are deployment-owned; attribution names are
          // Harness-owned and therefore win collisions.
          headers: requestHeaders(profile.headers),
        })
        const iterator = toStreamChunks(events, model.contextWindow)[Symbol.asyncIterator]()
        let exhausted = false
        let awaitingFirstToken = httpClient !== undefined
        try {
          while (true) {
            let result: IteratorResult<StreamChunk>
            if (awaitingFirstToken) {
              // The deadline starts at the first read demand — after transport
              // preparation — so it covers pool availability, request
              // dispatch, waiting for response headers, and the first
              // translated output, and can never expire during cold startup.
              armFirstTokenTimer()
              result = await nextWithSignal(iterator, firstTokenSignal)
            } else {
              result = await watchdog.next(iterator)
            }

            // On hardened routes the caller always wins a same-turn race with
            // either staged timeout; legacy routes retain their old ordering.
            if (httpClient !== undefined && options.signal?.aborted) {
              throw new LlmError('pi-ai request aborted by caller', 'ABORTED')
            }
            const idleTimeout = timeoutOf(watchdog.signal, STREAM_IDLE_TIMEOUT)
            if (idleTimeout !== undefined) throw idleTimeout

            if (awaitingFirstToken && httpClient !== undefined && !result.done) {
              const firstChunk = result.value
              if (firstChunk.type === 'block-start' || firstChunk.type === 'finish') {
                awaitingFirstToken = false
                clearTimeout(firstTokenTimerId)
                // A terminal event unblocks the deadline but is not a first token.
                if (firstChunk.type === 'block-start') {
                  this.httpClients.metric(httpClient, {
                    provider: options.provider,
                    event: 'first-token',
                    elapsedMs: performance.now() - requestStartedAt,
                  })
                }
              }
            }
            if (result.done) {
              exhausted = true
              return
            }
            if (isOutputDelta(result.value)) outputStarted = true
            yield result.value
          }
        } finally {
          if (!exhausted) {
            consumer.abort('pi-ai stream consumer stopped')
            // AbortSignal owns provider termination. Async-generator return can
            // otherwise wait forever on pi-ai's event-stream waiter after a
            // staged deadline wins; contain its eventual rejection without
            // delaying the public timeout/abort outcome.
            /* v8 ignore start -- pi-ai's lazy EventStream wrapper resolves abandoned
               reads rather than rejecting, so a rejecting return() is defensive
               against a future upstream change and must stay contained. */
            void iterator.return(undefined).catch(() => undefined)
            /* v8 ignore stop */
          }
        }
      } catch (error: unknown) {
        if (httpClient !== undefined && options.signal?.aborted) {
          observeFailure({ kind: 'caller-abort' })
          throw new LlmError('pi-ai request aborted by caller', 'ABORTED', { cause: error })
        }
        if (timeoutOf(watchdog.signal, FIRST_TOKEN_TIMEOUT) !== undefined && httpClient !== undefined) {
          this.httpClients.metric(httpClient, {
            provider: options.provider,
            event: 'timeout',
            phase: 'first-token',
            elapsedMs: httpClient.firstTokenTimeoutMs,
          })
          observeFailure({ kind: 'timeout', phase: 'first-token' })
          throw new LlmError(
            `pi-ai first token timeout after ${httpClient.firstTokenTimeoutMs}ms`,
            'TIMEOUT',
            { cause: error },
          )
        }
        if (timeoutOf(watchdog.signal, STREAM_IDLE_TIMEOUT) !== undefined) {
          if (httpClient !== undefined) this.httpClients.metric(httpClient, {
            provider: options.provider,
            event: 'timeout',
            phase: 'stream-idle',
            elapsedMs: streamIdleTimeoutMs,
          })
          observeFailure({ kind: 'timeout', phase: 'stream-idle' })
          throw new LlmError(`pi-ai stream idle timeout after ${streamIdleTimeoutMs}ms`, 'TIMEOUT', { cause: error })
        }
        if (options.signal?.aborted) {
          observeFailure({ kind: 'caller-abort' })
          throw new LlmError('pi-ai request aborted by caller', 'ABORTED', { cause: error })
        }
        throw error
      } finally {
        clearTimeout(firstTokenTimerId)
        consumer.abort('pi-ai stream consumer stopped')
        if (httpClient !== undefined) {
          this.httpClients.metric(httpClient, {
            provider: options.provider,
            event: 'stream-end',
            elapsedMs: performance.now() - requestStartedAt,
          })
        }
      }
    } finally {
      client?.release()
    }
  }
}

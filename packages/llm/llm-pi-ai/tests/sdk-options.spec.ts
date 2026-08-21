import { afterEach, describe, expect, it, vi } from 'vitest'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import type { SimpleStreamOptions } from '@earendil-works/pi-ai'

const streamSimple = vi.hoisted(() => vi.fn())

// A hand-declared route is built by `createProvider` over the protocol table in
// `src/provider.ts`, so the table's lazy api module is the SDK boundary this
// test can observe. A catalog route dispatches through pi-ai's own provider and
// would not see this mock.
vi.mock('@earendil-works/pi-ai/api/openai-completions.lazy', () => ({
  openAICompletionsApi: () => ({ stream: streamSimple, streamSimple }),
}))

import { PiAiAdapter } from '../src/adapter.ts'
import { resolveProfiles } from '../src/config.ts'

afterEach(() => { streamSimple.mockReset() })

/** A hand-declared OpenAI-compatible route with one fully described model. */
function gatewayAdapter(hardened = false): PiAiAdapter {
  return new PiAiAdapter({
    profiles: () => resolveProfiles({
      'local-gateway': {
        api: 'openai-completions',
        baseURL: 'http://127.0.0.1:9/v1',
        models: [{ id: 'local-model', contextWindow: 8192, maxTokens: 1024 }],
        ...hardened ? {
          timeoutMs: 60_000,
          httpClient: {
            enabled: true,
            maxConnections: 2,
            connectTimeoutMs: 1_000,
            firstTokenTimeoutMs: 1_000,
            keepAliveTimeoutMs: 5_000,
            retry: { maxRetries: 0 },
          },
        } : {},
      },
    }),
    resolveApiKey: () => Promise.resolve('test-key'),
  })
}

async function drain(adapter: PiAiAdapter, signal?: AbortSignal): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = []
  try {
    for await (const chunk of adapter.stream({
      provider: 'local-gateway',
      model: 'local-model',
      messages: [],
      ...signal === undefined ? {} : { signal },
    })) chunks.push(chunk)
    return chunks
  } finally {
    await adapter.close()
  }
}

describe('pi-ai SDK retry boundary', () => {
  it('pins one SDK attempt even when the installed provider currently defaults to zero retries', async () => {
    streamSimple.mockImplementation(() => { throw new Error('mock SDK boundary') })

    const chunks = await drain(gatewayAdapter())

    expect(streamSimple).toHaveBeenCalledOnce()
    expect(streamSimple.mock.calls[0]?.[2]).toMatchObject({ maxRetries: 0, apiKey: 'test-key' })
    // pi-ai reports a setup failure as a terminal in-stream error rather than
    // throwing, which the converter turns into the harness error finish.
    expect(chunks.at(-1)).toMatchObject({
      type: 'finish',
      reason: { kind: 'error', failure: { message: 'mock SDK boundary' } },
    })
  })

  it('dispatches a hand-declared route to the endpoint and model its configuration describes', async () => {
    streamSimple.mockImplementation(() => { throw new Error('mock SDK boundary') })

    await drain(gatewayAdapter())

    expect(streamSimple.mock.calls[0]?.[0]).toMatchObject({
      id: 'local-model',
      provider: 'local-gateway',
      api: 'openai-completions',
      baseUrl: 'http://127.0.0.1:9/v1',
      contextWindow: 8192,
      maxTokens: 1024,
    })
  })

  it('injects custom fetch only for an opted-in route and removes the broad SDK timeout', async () => {
    streamSimple.mockImplementation(() => { throw new Error('mock SDK boundary') })

    await drain(gatewayAdapter())
    expect(streamSimple.mock.calls[0]?.[2]).not.toHaveProperty('fetch')

    streamSimple.mockClear()
    await drain(gatewayAdapter(true))
    const hardenedOptions = streamSimple.mock.calls[0]?.[2] as SimpleStreamOptions | undefined
    expect(typeof hardenedOptions?.fetch).toBe('function')
    expect(hardenedOptions).toMatchObject({ maxRetries: 0 })
    expect(hardenedOptions).not.toHaveProperty('timeoutMs')
  })

  it('preserves an unknown iterator failure and gives a racing legacy caller abort priority', async () => {
    streamSimple.mockReturnValue({
      async * [Symbol.asyncIterator]() { yield { type: 'unknown-test-event' } },
    })
    await expect(drain(gatewayAdapter())).rejects.toMatchObject({ code: 'STREAM_CLOSED' })

    const controller = new AbortController()
    streamSimple.mockReturnValue({
      async * [Symbol.asyncIterator]() {
        yield { type: 'unknown-test-event' }
        controller.abort('caller raced iterator failure')
      },
    })
    await expect(drain(gatewayAdapter(), controller.signal)).rejects.toMatchObject({
      code: 'ABORTED',
    })
  })

  it('fires the first-token deadline without any response-headers hook', async () => {
    const shortAdapter = new PiAiAdapter({
      profiles: () => resolveProfiles({
        'local-gateway': {
          api: 'openai-completions',
          baseURL: 'http://127.0.0.1:9/v1',
          models: [{ id: 'local-model', contextWindow: 8192, maxTokens: 1024 }],
          httpClient: {
            enabled: true,
            maxConnections: 2,
            connectTimeoutMs: 1_000,
            firstTokenTimeoutMs: 50,
            keepAliveTimeoutMs: 5_000,
            retry: { maxRetries: 0 },
          },
        },
      }),
      resolveApiKey: () => Promise.resolve('test-key'),
    })
    streamSimple.mockReturnValue({
      [Symbol.asyncIterator]() {
        return {
          // The provider never reports response headers and never yields.
          next: () => new Promise<IteratorResult<never>>(() => {}),
          return: async () => { throw new Error('lazy stream return failed') },
        }
      },
    })

    // The deadline is armed at the first read demand, not at a response
    // hook, so it fires even though response headers never arrive, and the
    // teardown does not delay the timeout outcome.
    await expect(drain(shortAdapter)).rejects.toMatchObject({ code: 'TIMEOUT' })
  })

  it('tears down a never-terminating lazy stream without delaying the abort outcome', async () => {
    streamSimple.mockReturnValue({
      [Symbol.asyncIterator]() {
        let delivered = false
        return {
          next: async () => {
            if (!delivered) {
              delivered = true
              return { value: { type: 'unknown-test-event' }, done: false }
            }
            return new Promise<IteratorResult<never>>(() => {})
          },
          return: async () => {
            throw new Error('lazy stream return failed')
          },
        }
      },
    })
    const controller = new AbortController()
    const pending = drain(gatewayAdapter(true), controller.signal)
    setTimeout(() => { controller.abort('caller stopped the pending read') }, 5)

    // The caller abort wins the read race, and the teardown — whose
    // `iterator.return()` pi-ai's lazy stream wrapper resolves (or queues
    // behind an abandoned read) rather than rejecting — completes without
    // delaying the outcome or surfacing an unhandled rejection.
    await expect(pending).rejects.toMatchObject({ code: 'ABORTED' })
  })

  it('tears down after the stream-idle deadline wins without delaying the timeout outcome', async () => {
    const idleAdapter = new PiAiAdapter({
      profiles: () => resolveProfiles({
        'local-gateway': {
          api: 'openai-completions',
          baseURL: 'http://127.0.0.1:9/v1',
          models: [{ id: 'local-model', contextWindow: 8192, maxTokens: 1024 }],
          streamIdleTimeoutMs: 50,
          httpClient: {
            enabled: true,
            maxConnections: 2,
            connectTimeoutMs: 1_000,
            firstTokenTimeoutMs: 1_000,
            keepAliveTimeoutMs: 5_000,
            retry: { maxRetries: 0 },
          },
        },
      }),
      resolveApiKey: () => Promise.resolve('test-key'),
    })
    streamSimple.mockReturnValue({
      [Symbol.asyncIterator]() {
        let phase = 0
        return {
          next: async () => {
            if (phase === 0) {
              phase = 1
              return { value: { type: 'text_start', contentIndex: 0, partial: { content: [] } }, done: false }
            }
            if (phase === 1) {
              phase = 2
              // Deliver the next chunk only after the 50ms idle deadline has
              // already fired, so the loop's idle check — not the read race —
              // is what surfaces the timeout.
              await new Promise<void>(resolve => setTimeout(resolve, 100))
              return { value: { type: 'text_delta', contentIndex: 0, delta: 'x', partial: { content: [] } }, done: false }
            }
            return new Promise<IteratorResult<never>>(() => {})
          },
          return: async () => {
            throw new Error('lazy stream return failed')
          },
        }
      },
    })

    // The idle timeout wins while the next chunk is still in flight, and the
    // teardown completes without delaying the timeout outcome or surfacing an
    // unhandled rejection, even though the lazy stream never terminates.
    await expect(drain(idleAdapter)).rejects.toMatchObject({ code: 'TIMEOUT' })
  })
})

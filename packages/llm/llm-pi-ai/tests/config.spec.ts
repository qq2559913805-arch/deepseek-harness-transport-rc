import { describe, expect, it } from 'vitest'
import { assertServiceable, Config, resolveProfiles } from '../src/config.ts'
import type { PiAiHttpClientConfig } from '../src/config.ts'

/** Validate one hand-declared route, with the caller's fields layered onto it. */
const routeWith = (profile: Record<string, unknown>): (() => unknown) =>
  () => Config({
    providers: {
      'acme-gateway': {
        api: 'openai-completions',
        baseURL: 'https://acme.test',
        models: [{ id: 'm' }],
        ...profile,
      },
    },
  })

/** Validate that route with the caller's fields on its single model entry. */
const configWith = (model: Record<string, unknown>): (() => unknown) =>
  routeWith({ models: [{ id: 'm', ...model }] })

describe('reasoning schema boundary', () => {
  it('rejects a level pi-ai does not know at the write that produced it', () => {
    expect(configWith({ reasoningEfforts: { ultra: 'x' } })).toThrow(/"off"/)
    expect(configWith({ reasoningEfforts: { high: 42 } })).toThrow()
  })

  it('keeps false distinguishable from an absent declaration', () => {
    type Materialized = { providers: Record<string, { models?: { reasoningEfforts?: unknown }[] }> }
    const withFalse = configWith({ reasoningEfforts: false })() as Materialized
    expect(withFalse.providers['acme-gateway']?.models?.[0]?.reasoningEfforts).toBe(false)
    const absent = configWith({})() as Materialized
    expect(absent.providers['acme-gateway']?.models?.[0]?.reasoningEfforts).toBeUndefined()
  })

  it('rejects a thinking format outside the offered set', () => {
    expect(configWith({ compat: { thinkingFormat: 'quantum' } })).toThrow(/expected/)
  })
})

describe('compat schema boundary', () => {
  it('preserves supportsFinishReason false at route and model levels', () => {
    type Materialized = {
      providers: Record<string, {
        compat?: { supportsFinishReason?: boolean }
        models?: { compat?: { supportsFinishReason?: boolean } }[]
      }>
    }
    const route = routeWith({ compat: { supportsFinishReason: false } })() as Materialized
    expect(route.providers['acme-gateway']?.compat?.supportsFinishReason).toBe(false)
    const model = configWith({ compat: { supportsFinishReason: false } })() as Materialized
    expect(model.providers['acme-gateway']?.models?.[0]?.compat?.supportsFinishReason).toBe(false)
  })
})

describe('modality schema boundary', () => {
  it('rejects a modality pi-ai does not know, at either level', () => {
    expect(configWith({ input: ['audio'] })).toThrow(/expected/)
    expect(routeWith({ defaultInput: ['text', 'audio'] })).toThrow(/expected/)
  })

  it('refuses a route whose models could accept nothing', () => {
    // The pair the settings seam runs: the schema accepts the empty list as
    // well-typed, and the namespace validator is what refuses it. Asserting
    // only the schema would report this route as writable.
    expect(routeWith({ defaultInput: [] })).not.toThrow()
    expect(() => { assertServiceable(routeWith({ defaultInput: [] })() as Config) })
      .toThrow(/defaultInput must name at least one modality/)
  })

  type Materialized = {
    providers: Record<string, { defaultInput?: unknown; models?: { input?: unknown }[] }>
  }

  it('materializes an absent entry list as empty and an absent route list as text', () => {
    // The empty-list inheritance rule exists because of exactly this: an entry
    // that declares nothing reaches resolution as `[]`, not as `undefined`.
    const absent = configWith({})() as Materialized
    expect(absent.providers['acme-gateway']?.models?.[0]?.input).toEqual([])
    expect(absent.providers['acme-gateway']?.defaultInput).toEqual(['text'])
  })
})

const hardenedHttpClient = {
  enabled: true,
  maxConnections: 4,
  connectTimeoutMs: 1_000,
  firstTokenTimeoutMs: 5_000,
  keepAliveTimeoutMs: 30_000,
  retry: { maxRetries: 0 },
}

describe('provider-scoped HTTP client config', () => {
  it('defaults an omitted phase-one retry declaration to zero', () => {
    const { retry: _retry, ...withoutRetry } = hardenedHttpClient
    const profile = resolveProfiles({
      wawapi: {
        api: 'openai-completions',
        baseURL: 'https://wawapi.test/v1',
        models: [{ id: 'grok-4.6' }],
        httpClient: withoutRetry,
      },
    }).get('wawapi')

    expect(profile?.httpClient?.retry).toEqual({ maxRetries: 0 })
  })

  it('resolves only the opted-in route and defaults both retry layers to zero', () => {
    const profiles = resolveProfiles({
      wawapi: {
        api: 'openai-completions',
        baseURL: 'https://wawapi.test/v1',
        models: [{ id: 'grok-4.6' }],
        httpClient: hardenedHttpClient,
      },
      openai: {},
      wkapi: {
        api: 'openai-completions',
        baseURL: 'https://wkapi.test/v1',
        models: [{ id: 'shared' }],
      },
      subagent_grok: {
        api: 'openai-completions',
        baseURL: 'https://subagent.test/v1',
        models: [{ id: 'shared' }],
      },
    })

    expect(profiles.get('wawapi')?.httpClient).toMatchObject({
      enabled: true,
      maxConnections: 4,
      retry: { maxRetries: 0 },
      debugMetrics: false,
    })
    expect(profiles.get('wawapi')?.retryPolicy).toMatchObject({ mode: 'normal', maxRetries: 0 })
    for (const provider of ['openai', 'wkapi', 'subagent_grok']) {
      expect(profiles.get(provider)?.httpClient).toBeUndefined()
      expect(profiles.get(provider)?.retryPolicy).toMatchObject({ mode: 'normal', maxRetries: 5 })
    }
  })

  it('keeps legacy retry defaults when httpClient is missing or explicitly disabled', () => {
    const profiles = resolveProfiles({
      omitted: {
        api: 'openai-completions',
        baseURL: 'https://omitted.test/v1',
        models: [{ id: 'm' }],
      },
      disabled: {
        api: 'openai-completions',
        baseURL: 'https://disabled.test/v1',
        models: [{ id: 'm' }],
        httpClient: { enabled: false },
      },
    })

    expect(profiles.get('omitted')?.httpClient).toBeUndefined()
    expect(profiles.get('disabled')?.httpClient).toBeUndefined()
    expect(profiles.get('omitted')?.retryPolicy).toMatchObject({ mode: 'normal', maxRetries: 5 })
    expect(profiles.get('disabled')?.retryPolicy).toMatchObject({ mode: 'normal', maxRetries: 5 })
  })

  it.each([
    [{ ...hardenedHttpClient, maxConnections: undefined }, /maxConnections/],
    [{ ...hardenedHttpClient, connectTimeoutMs: undefined }, /connectTimeoutMs/],
    [{ ...hardenedHttpClient, firstTokenTimeoutMs: undefined }, /firstTokenTimeoutMs/],
    [{ ...hardenedHttpClient, keepAliveTimeoutMs: undefined }, /keepAliveTimeoutMs/],
    [{ ...hardenedHttpClient, retry: { maxRetries: 1 } }, /must be 0/],
  ])('rejects incomplete or retry-capable HTTP client config %#', (httpClient, expected) => {
    expect(() => resolveProfiles({
      wawapi: {
        api: 'openai-completions',
        baseURL: 'https://wawapi.test/v1',
        models: [{ id: 'grok-4.6' }],
        // Deliberately bypass the static shape: each row exercises runtime
        // rejection of an unvalidated settings document.
        httpClient: httpClient as unknown as PiAiHttpClientConfig,
      },
    })).toThrow(expected)
  })

  it('rejects retry-capable outer policies and non-SSE APIs on an enabled route', () => {
    expect(() => resolveProfiles({
      wawapi: {
        api: 'openai-completions',
        baseURL: 'https://wawapi.test/v1',
        models: [{ id: 'grok-4.6' }],
        httpClient: hardenedHttpClient,
        retryPolicy: { mode: 'normal', maxRetries: 1 },
      },
    })).toThrow(/retryPolicy.*maxRetries 0/)

    expect(() => resolveProfiles({
      wawapi: {
        api: 'openai-completions',
        baseURL: 'https://wawapi.test/v1',
        models: [{ id: 'grok-4.6' }],
        httpClient: hardenedHttpClient,
        retryPolicy: { mode: 'always' },
      },
    })).toThrow(/retryPolicy.*maxRetries 0/)

    expect(() => resolveProfiles({
      wawapi: {
        api: 'openai-responses',
        baseURL: 'https://wawapi.test/v1',
        models: [{ id: 'grok-4.6' }],
        httpClient: hardenedHttpClient,
      },
    })).toThrow(/only openai-completions/)

    expect(() => resolveProfiles({
      wawapi: {
        api: 'openai-completions',
        baseURL: 'https://wawapi.test/v1',
        models: [{ id: 'grok-4.6' }],
        transport: 'websocket',
        httpClient: hardenedHttpClient,
      },
    })).toThrow(/requires transport "sse"/)
  })
})

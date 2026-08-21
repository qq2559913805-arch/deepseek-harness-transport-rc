/**
 * Adapter-level regression for transport preparation failures.
 *
 * The hardened loader's fail-closed boundary (dispatcher pollution) is covered
 * in `load-undici-failclosed.spec.ts`. This suite covers the ADAPTER's
 * handling of a preparation failure — the `await client.prepare()` step that
 * now runs before the first-token deadline: the failure fails only that
 * hardened provider closed with `TRANSPORT`, and a caller abort racing the
 * preparation still wins with `ABORTED`. It mocks `undici` with a build whose
 * `Agent` constructor throws, which is a deterministic preparation failure
 * that persists across every load attempt in this worker.
 */

import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { AttachmentId, AttachmentStore } from '@deepseek-ai/dsh-attachment'
import type {
  ImageAttachmentLimits,
  ImageAttachmentRef,
  SaveImageAttachment,
  StoredImageAttachment,
} from '@deepseek-ai/dsh-attachment'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { PiAiAdapter } from '../src/adapter.ts'
import { resolveProfiles } from '../src/config.ts'
import { PiAiTransportError } from '../src/http-client.ts'

vi.mock('undici', () => ({
  Agent: class {
    constructor() { throw new Error('agent construction failed') }
    close(): Promise<void> { return Promise.resolve() }
  },
  fetch: async () => { throw new Error('polluted mock fetch should never be reached') },
}))

const hardened = {
  enabled: true,
  maxConnections: 2,
  connectTimeoutMs: 1_000,
  firstTokenTimeoutMs: 1_000,
  keepAliveTimeoutMs: 5_000,
  retry: { maxRetries: 0 },
}

function adapterWith(routes: Record<string, unknown>): PiAiAdapter {
  return new PiAiAdapter({
    profiles: () => resolveProfiles(routes as never),
    resolveApiKey: () => Promise.resolve('test-key'),
  })
}

const IMAGE_REF: ImageAttachmentRef = {
  attachmentId: AttachmentId(`sha256:${'b'.repeat(64)}`),
  mediaType: 'image/png',
  bytes: 1,
  width: 1,
  height: 1,
}

describe('hardened transport preparation failure', () => {
  it('fails only the hardened provider closed with TRANSPORT', async () => {
    const adapter = adapterWith({
      'prepare-route': {
        api: 'openai-completions',
        baseURL: 'http://127.0.0.1:9/v1',
        models: [{ id: 'prepare-model', contextWindow: 8192, maxTokens: 1024 }],
        httpClient: hardened,
      },
    })

    try {
      await expect((async () => {
        for await (const _chunk of adapter.stream({
          provider: 'prepare-route',
          model: 'prepare-model',
          messages: [],
        })) { /* drain */ }
      })()).rejects.toMatchObject({
        code: 'TRANSPORT',
        message: 'pi-ai provider "prepare-route" transport preparation failed',
      })
    } finally {
      await adapter.close()
    }
  })

  it('fails the same adapter route closed on a second independent stream', async () => {
    const adapter = adapterWith({
      'prepare-route': {
        api: 'openai-completions',
        baseURL: 'http://127.0.0.1:9/v1',
        models: [{ id: 'prepare-model', contextWindow: 8192, maxTokens: 1024 }],
        httpClient: hardened,
      },
      'legacy-route': {
        api: 'openai-completions',
        baseURL: 'http://127.0.0.1:9/v1',
        models: [{ id: 'legacy-model', contextWindow: 8192, maxTokens: 1024 }],
      },
    })

    async function drainHardened(): Promise<unknown> {
      try {
        for await (const _chunk of adapter.stream({
          provider: 'prepare-route',
          model: 'prepare-model',
          messages: [],
        })) { /* drain */ }
        return undefined
      } catch (error) {
        return error
      }
    }

    try {
      const first = await drainHardened()
      const second = await drainHardened()
      for (const error of [first, second]) {
        expect(error).toMatchObject({
          code: 'TRANSPORT',
          message: 'pi-ai provider "prepare-route" transport preparation failed',
        })
        expect((error as { cause?: unknown }).cause).toBeInstanceOf(PiAiTransportError)
      }
    } finally {
      await adapter.close()
    }
  })

  it('gives a caller abort racing the preparation priority', async () => {
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => { release = resolve })
    const readImage = vi.fn((_ref: ImageAttachmentRef): Promise<StoredImageAttachment> =>
      gate.then(() => ({ ref: IMAGE_REF, data: Uint8Array.of(1) })))
    class GatedAttachmentStore extends AttachmentStore {
      readonly imageLimits: ImageAttachmentLimits = {
        maxImageBytes: 1,
        maxImagesPerMessage: 1,
        maxMessageImageBytes: 1,
        maxImagePixels: 1,
        maxImageDimension: 2000,
        mediaTypes: ['image/png'],
      }

      validateImage(_input: SaveImageAttachment): Promise<void> {
        return Promise.reject(new Error('not used'))
      }

      saveImage(_input: SaveImageAttachment): Promise<ImageAttachmentRef> {
        return Promise.reject(new Error('not used'))
      }

      readImage(value: ImageAttachmentRef): Promise<StoredImageAttachment> {
        return readImage(value)
      }
    }
    const ctx = new Context()
    await ctx.plugin(GatedAttachmentStore)
    const adapter = new PiAiAdapter({
      profiles: () => resolveProfiles({
        'prepare-route': {
          api: 'openai-completions',
          baseURL: 'http://127.0.0.1:9/v1',
          models: [{ id: 'prepare-model', contextWindow: 8192, maxTokens: 1024, input: ['text', 'image'] }],
          httpClient: hardened,
        },
      } as never),
      resolveApiKey: () => Promise.resolve('test-key'),
      resolveAttachments: () => ctx.get('attachments'),
    })
    const controller = new AbortController()

    try {
      const pending = (async () => {
        for await (const _chunk of adapter.stream({
          provider: 'prepare-route',
          model: 'prepare-model',
          messages: [createUserMessage({
            content: [{ type: 'image', attachment: IMAGE_REF }],
            source: { kind: 'plugin', plugin: 'test' },
          })],
          signal: controller.signal,
        })) { /* drain */ }
      })()
      // Cancel while conversion awaits the attachment read, then let the
      // conversion finish: the caller abort lands before preparation and
      // must classify the outcome, not the preparation failure.
      setTimeout(() => {
        controller.abort('caller aborted during preparation')
        release?.()
      }, 10)

      const error = await pending.catch((caught: unknown) => caught)
      expect(error).toMatchObject({
        code: 'ABORTED',
        message: 'pi-ai request aborted by caller',
      })
      // The transport failure that lost the classification race stays
      // reachable as the abort's cause.
      expect((error as { cause?: unknown }).cause).toBeInstanceOf(PiAiTransportError)
      expect(readImage).toHaveBeenCalledWith(IMAGE_REF)
    } finally {
      await adapter.close()
    }
  })
})

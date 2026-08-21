/**
 * Fresh-process probe: cold transport preparation must not be charged to the
 * first-token wait.
 *
 * Runs under plain `node --import tsx/esm` in a brand-new child whose import
 * graph is empty at startup, so the external Undici runtime is genuinely cold
 * when the hardened stream first runs. pi-ai's lazy chat-completions API
 * module graph is pre-warmed by an explicit import before the timed request —
 * loading it is SDK-side setup, not transport preparation, and pre-warming it
 * isolates the cold cost to the transport, which is what the deadline must not
 * cover.
 *
 * The deadline is 20ms — far shorter than a cold Undici load (~85ms). If
 * preparation were inside the timer window, the signal would abort before the
 * SDK dispatched and no POST would ever reach the server; with preparation
 * excluded, the POST is dispatched within the window, the server receives it
 * and holds the connection without response headers, the deadline fires, and
 * the abort destroys the socket. The probe reports those observations and
 * exits with a real status.
 */

import { createServer } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import { PiAiAdapter } from '../../src/adapter.ts'
import { resolveProfiles } from '../../src/config.ts'

// Warm the SDK's lazy API implementation graph (and the OpenAI SDK it imports)
// before the timed request, so the only cold cost left is the transport.
await import('@earendil-works/pi-ai/api/openai-completions')

const report: Record<string, unknown> = { mode: 'first-token-cold-start' }

async function main(): Promise<void> {
  // Provider stand-in: receive the complete POST, record it, and never send
  // response headers — the exact "provider never answers" failure mode.
  let requestArrived = false
  let paths = 0
  let closedResponses = 0
  const server: Server = createServer((request: IncomingMessage, response: ServerResponse) => {
    response.on('close', () => { closedResponses += 1 })
    request.resume()
    request.on('end', () => {
      requestArrived = true
      paths += 1
      // No writeHead, no end: the connection stays open with no headers.
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('probe server did not bind')

  const adapter = new PiAiAdapter({
    profiles: () => resolveProfiles({
      'cold-start': {
        api: 'openai-completions',
        baseURL: `http://127.0.0.1:${address.port}/v1`,
        models: [{ id: 'cold-model', contextWindow: 8192, maxTokens: 1024 }],
        httpClient: {
          enabled: true,
          maxConnections: 1,
          connectTimeoutMs: 1_000,
          firstTokenTimeoutMs: 20,
          keepAliveTimeoutMs: 5_000,
          retry: { maxRetries: 0 },
        },
      },
    }),
    resolveApiKey: () => Promise.resolve('test-key'),
  })

  const started = performance.now()
  let outcome = 'finished'
  let failureCode: string | undefined
  let failureMessage: string | undefined
  try {
    for await (const chunk of adapter.stream({
      provider: 'cold-start',
      model: 'cold-model',
      messages: [],
    })) {
      if (chunk.type === 'finish' && chunk.reason.kind === 'error') {
        failureCode = chunk.reason.failure.code
        failureMessage = chunk.reason.failure.message
      }
    }
  } catch (error: unknown) {
    outcome = 'threw'
    failureCode = error instanceof Error && 'code' in error ? String((error as { code?: unknown }).code) : undefined
    failureMessage = error instanceof Error ? error.message : String(error)
  }
  const elapsedMs = performance.now() - started

  await adapter.close()
  await new Promise<void>(resolve => server.close(() => { resolve() }))

  report.outcome = outcome
  report.failureCode = failureCode
  report.failureMessage = failureMessage
  report.requestArrived = requestArrived
  report.paths = paths
  report.closedResponses = closedResponses
  report.elapsedMs = Math.round(elapsedMs)
  console.log(`DSH_PROBE_REPORT ${JSON.stringify(report)}`)
}

main().catch((error: unknown) => {
  console.error(`DSH_PROBE_FAILURE ${String(error)}`)
  process.exitCode = 1
})

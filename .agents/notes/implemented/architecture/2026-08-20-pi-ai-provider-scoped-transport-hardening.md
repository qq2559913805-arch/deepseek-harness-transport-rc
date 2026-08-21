# Agent Note: Provider-Scoped Transport Hardening in llm-pi-ai

Status: implemented

English | [中文](2026-08-20-pi-ai-provider-scoped-transport-hardening.zh.md)

## Problem

A private OpenAI-compatible gateway needs keep-alive reuse, a connection cap, and distinguishable connect / first-token / stream-idle failures. Node's default `fetch` and pi-ai's SDK timeout cannot provide that per route: a process-wide dispatcher would share pooling and timeouts with every other provider, including OpenAI, wkapi, and subagent routes that happen to share an origin, and the SDK's single `timeoutMs` collapses those phases into one deadline.

The same route cannot absorb a global retry either. One adapter `stream()` already maps to one durable agent step. An HTTP POST retry, an Undici retry, or a pi-ai SDK retry would duplicate that step, and any retry after a text, reasoning, or tool delta could replay billed output.

## Decision

`httpClient.enabled: true` is a route-local opt-in on `dsh-llm-pi-ai`. Resolution activates it only for that profile, only for `openai-completions`, and only for SSE (an explicit non-SSE `transport` is refused). Missing, disabled, or incomplete `httpClient` keeps the legacy fetch path, including the shared five-retry Harness default.

Each opted-in route owns a separate Undici `Agent`. The manager never calls `setGlobalDispatcher`. Loading the external `undici` module first bootstraps Node's own dispatcher with a `data:` fetch, then fails closed if the import changes either global dispatcher slot's value or property descriptor. Agent construction publishes the runtime only after `new Agent(...)` succeeds, so a failed constructor cannot dispatch through `dispatcher: undefined`. Two routes that share an origin still do not share a pool.

Operational equality reuses the live Agent: republishing the same `maxConnections`, timeouts, keep-alive, and `debugMetrics` rebinds the snapshot config object and does not recreate the pool. A changed snapshot retires the old entry immediately; in-flight leases keep that Agent until they `release()`, and only then does the manager `close()` it. Adapter disposal closes every remaining pool.

The first-token deadline starts at the first stream read, after `prepare()` has loaded Undici and created the Agent. Cold runtime import is therefore not charged as provider wait. The deadline covers pool availability, POST dispatch, waiting for response headers, and the first translated `block-start` or terminal `finish`. A provider that accepts the POST and then never sends headers still times out. After the first translated chunk, only `streamIdleTimeoutMs` remains; connect timeout stays the Agent's own `connectTimeout`. On a hardened route, an already-aborted caller signal wins over either staged timeout. The broad SDK `timeoutMs` is omitted on this path so those phases stay distinct.

Phase one performs no retries. Custom fetch sends one POST. The adapter still forces pi-ai `maxRetries: 0`. `httpClient.retry.maxRetries` must be `0`, and an enabled route's Harness `retryPolicy` must be `normal` with `maxRetries: 0` (omission defaults to that). `isPiAiRetryEligible` is an observation helper: pre-output transport failures, connect/first-token timeouts, HTTP 408, and 5xx may be marked eligible, while caller abort, configuration/model/credential/auth failures, 429, and other 4xx are not, and any text, reasoning, or tool delta makes every outcome ineligible. No code executes that decision.

`debugMetrics` defaults to false. When enabled it emits only the route id, HTTP status, timeout phase, pool counters, and elapsed timings. The metric type cannot carry a URL, header, prompt, response body, token, or credential. A throwing observer is swallowed.

## Alternatives considered

**Install one process-wide Undici dispatcher with `setGlobalDispatcher`.** That would change pooling and timeouts for every `fetch` in the process, including providers that never opted in and any later subagent or catalog route that happens to share the gateway origin.

**Key the pool by origin instead of by provider route.** Two profiles pointing at the same host would then share connection caps and keep-alive, so one overloaded gateway could stall or evict the other.

**Keep pi-ai or Undici retries, or honor `httpClient.retry.maxRetries` above zero.** One adapter stream is one durable attempt. A second POST after headers or output would duplicate work the agent-level retry layer already owns, and a replay after a delta could duplicate tool calls and billing.

**Arm the first-token timer at `stream()` entry, before transport preparation.** Loading external Undici and constructing the Agent is tens of milliseconds on a cold process. Charging that to a short first-token deadline aborts the request before dispatch, so the provider never sees the POST.

**Fall back to the global dispatcher when Agent construction fails.** A failed constructor would then send the opted-in route through the shared process pool, silently undoing isolation. Preparation and fetch both fail that route closed with `TRANSPORT` instead.

**Emit request URLs, status lines, or truncated bodies in default metrics.** Those fields are credentials, prompts, or completions in this package. The sanitized type and the default-off switch are the only metrics that can exist here.

## Consequences

- A WAWAPI/Grok 4.6-style gateway can opt into keep-alive, a per-route cap, and staged timeouts without changing OpenAI, wkapi, or any other provider.
- Phase one cannot recover a dropped connect or 5xx by itself; that recovery stays with a later, separately designed retry layer, and only while no output has been produced.
- First-token, connect, and stream-idle failures remain distinct codes and metric phases on a hardened route; a racing caller abort remains `ABORTED`.
- The [wire-compat surface](../feature/2026-08-18-pi-ai-wire-compat-surface.md) still owns `supportsFinishReason`; transport hardening does not change that fallback.
- **Deferred, not closed:** executing `isPiAiRetryEligible`, supporting protocols other than `openai-completions` over SSE, and sharing nothing more than sanitized timings with operators.

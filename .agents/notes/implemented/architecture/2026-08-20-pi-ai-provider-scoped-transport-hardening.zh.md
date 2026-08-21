# Agent Note: Provider-Scoped Transport Hardening in llm-pi-ai

Status: implemented

[English](2026-08-20-pi-ai-provider-scoped-transport-hardening.md) | 中文

## Problem

私有 OpenAI 兼容网关需要 keep-alive 复用、连接上限，以及可区分的连接／首 token／流空闲失败。Node 默认 `fetch` 与 pi-ai SDK 超时无法按路由提供这些：进程级 dispatcher 会把连接池与超时共享给每一个提供方，包括碰巧共用同一 origin 的 OpenAI、wkapi 与 subagent 路由；而 SDK 单一的 `timeoutMs` 会把这些阶段压成一个期限。

同一路由也不能吸收全局重试。一次适配器 `stream()` 已经对应一个持久化的 agent 步骤。HTTP POST 重试、Undici 重试或 pi-ai SDK 重试都会复制该步骤；而在 text、reasoning 或 tool delta 之后的任何重试，都可能重放已计费的输出。

## Decision

`httpClient.enabled: true` 是 `dsh-llm-pi-ai` 上仅作用于当前路由的 opt-in。解析只为该 profile 启用它，且只支持 `openai-completions` 与 SSE（显式的非 SSE `transport` 会被拒绝）。缺失、禁用或不完整的 `httpClient` 仍走既有 fetch 路径，包括共享的五次 Harness 默认重试。

每条 opt-in 路由各自拥有独立的 Undici `Agent`。管理器从不调用 `setGlobalDispatcher`。加载外部 `undici` 模块时，先用一次 `data:` fetch 引导 Node 自己的 dispatcher，若 import 改变任一全局 dispatcher 槽位的值或属性描述符，则失败关闭。Agent 构造只有在 `new Agent(...)` 成功之后才发布运行时，因此失败的构造器不能经由 `dispatcher: undefined` 派发。共用同一 origin 的两条路由仍然不共享连接池。

操作等价会复用现存 Agent：重新发布相同的 `maxConnections`、超时、keep-alive 与 `debugMetrics` 只会重绑快照配置对象，不会重建连接池。变化后的快照会立即退役旧条目；在途 lease 会把该 Agent 保留到 `release()`，管理器此后才 `close()` 它。适配器销毁会关闭所有剩余连接池。

首 token 期限在首次流读取时启动，此时 `prepare()` 已经加载 Undici 并创建了 Agent。因此冷启动导入外部运行时不会计入 provider 等待。该期限覆盖连接池可用性、POST 派发、等待响应头，以及首个翻译后的 `block-start` 或终止 `finish`。即使 provider 收到了 POST 却永远不发送响应头，也会超时。首个翻译分片之后只剩 `streamIdleTimeoutMs`；连接超时仍是 Agent 自己的 `connectTimeout`。在加固路由上，已经 abort 的调用方信号优先于任一阶段超时。该路径不再传递 SDK 的笼统 `timeoutMs`，使这些阶段保持可区分。

第一阶段不执行任何重试。自定义 fetch 只发送一次 POST。适配器仍强制 pi-ai `maxRetries: 0`。`httpClient.retry.maxRetries` 必须为 `0`，启用路由的 Harness `retryPolicy` 必须是 `normal` 且 `maxRetries: 0`（省略时默认如此）。`isPiAiRetryEligible` 只是观测辅助：尚未产生输出时的 transport 失败、连接／首 token 超时、HTTP 408 与 5xx 可以标记为具备资格；调用方 abort、配置／模型／凭据／认证失败、429 与其余 4xx 不具备资格；任何 text、reasoning 或 tool delta 都会让所有结果失去资格。没有代码执行这个决策。

`debugMetrics` 默认关闭。启用时只输出路由 id、HTTP 状态、超时阶段、连接池计数与耗时。该 metric 类型不能携带 URL、header、prompt、响应体、token 或凭据。抛错的观察者会被吞掉。

## Alternatives considered

**用 `setGlobalDispatcher` 安装一个进程级 Undici dispatcher。** 那会改变进程中每一次 `fetch` 的连接池与超时，包括从未 opt-in 的提供方，以及稍后碰巧共用该网关 origin 的 subagent 或 catalog 路由。

**按 origin 而不是按提供方路由给连接池分键。** 指向同一主机的两份 profile 就会共享连接上限与 keep-alive，于是一个过载网关可以拖垮或挤掉另一个。

**保留 pi-ai 或 Undici 重试，或接受大于零的 `httpClient.retry.maxRetries`。** 一次适配器流就是一次持久化尝试。在响应头或输出之后再发第二次 POST，会复制 agent 级重试层已经持有的工作；而在 delta 之后重放，可能复制工具调用与计费。

**在 `stream()` 入口、transport 准备之前启动首 token 计时器。** 冷进程加载外部 Undici 并构造 Agent 需要数十毫秒。把这段时间计入很短的首 token 期限，会在派发前 abort 请求，provider 永远看不到 POST。

**Agent 构造失败时回退到全局 dispatcher。** 失败的构造器就会把 opt-in 路由送进共享进程池，静默撤销隔离。准备与 fetch 都会让该路由以 `TRANSPORT` 失败关闭。

**在默认 metrics 中输出请求 URL、状态行或截断后的响应体。** 在本包里，那些字段就是凭据、prompt 或补全。脱敏类型与默认关闭开关，是这里唯一可以存在的 metrics。

## Consequences

- WAWAPI／Grok 4.6 这类网关可以 opt-in keep-alive、按路由限流与分阶段超时，而不改变 OpenAI、wkapi 或任何其他提供方。
- 第一阶段无法自行恢复断开的连接或 5xx；那份恢复留给以后单独设计的重试层，并且只有在尚未产生输出时才成立。
- 在加固路由上，首 token、连接与流空闲失败保持不同的错误码与 metric 阶段；竞态中的调用方 abort 仍为 `ABORTED`。
- [协议兼容面](../feature/2026-08-18-pi-ai-wire-compat-surface.md) 仍然拥有 `supportsFinishReason`；传输加固不改变该回退。
- **搁置而非解决：** 执行 `isPiAiRetryEligible`、支持 SSE 上 `openai-completions` 以外的协议，以及向运维公开脱敏耗时以外的任何内容。

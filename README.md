# dsh-request-gateway

DeepSeek Harness（DSH）出站模型请求的**本地网关（中间层）**：DSH → `http://127.0.0.1:18900` → 上游模型接口。
每轮请求先过钩子（可改写 `messages` / `tools` / `system`），再转发；响应（含 SSE）原样透传，顺手把 usage 交给处理器。

代理是独立子进程（由 DSH 插件拉起，watchdog 守护），网关只认识「请求 / 响应 / 钩子」，不认识上下文、base 这些业务。
业务逻辑走钩子：**处理器型**（有状态，node 模块）和 **规则型**（无状态，声明式配置）。

```
DSH ──► dsh-request-gateway（独立子进程，127.0.0.1:18900）
            │  1) 处理器钩子 onRequest
            │  2) 规则钩子（drop-tools / drop-lines）
            ▼
        上游（gateway.upstream）
            │
            └─ SSE 透传 + usage → 处理器 onResponse
```

## 安装

```bash
dsh plugin --profile web add github:xinghui0liyue/dsh-request-gateway
```

装完重启 DSH。插件会在宿主里拉起网关、把 llm provider 的运行时 `baseURL` 指向网关实际端口，并起 watchdog。

端口：默认 `18900`（被占用会往后找空闲端口并同步 baseURL；与 `dsh-context-replace` 自带的代理默认端口相同，**不要同时启用两份**，见下文「和 dsh-context-replace 的关系」）。

## 配置

文件：`$DSH_HOME/request-gateway/config.json`（UTF-8，支持 `//` 和 `/* */` 注释；可用 `DSH_REQUEST_GATEWAY_CONFIG` 或插件配置 `configPath` 覆盖）。
完整示例见 `config/config.example.json`，只写要改的字段即可。改完热读（下一轮请求生效），只有 `gateway.enabled` 改了要重启 DSH。

| 字段 | 默认 | 说明 |
|---|---|---|
| `gateway.enabled` | `true` | 网关开关；false 时插件不拉起网关（要重启 DSH） |
| `gateway.port` | `18900` | 监听端口（仅 127.0.0.1）；被占会往后找，并把 llm provider 的运行时 baseURL 跟过去 |
| `gateway.upstream` | `https://api.deepseek.com/anthropic` | 上游模型接口地址 |
| `gateway.providerLoadMode` | `llm-deepseek` | 端口变化后同步 baseURL 的 provider 链路：`llm-deepseek` / `auto` / 具体条目 id 或包名（如 `llm-pi-ai`） |
| `gateway.providerFallback` | `false` | 上面的链路失败时是否依次尝试其它 `llm-*` 链路 |
| `stateDir` | 配置文件同目录 `state/` | 网关自己的状态（`proxy.json`、`proxy.log`、`watchdog.json`、`watchdog.log`） |
| `watchdog.enabled` / `intervalMs` / `failThreshold` | `true` / `3000` / `2` | 守护进程：连续失败 N 次就重拉代理 |
| `hooks.processors` | `[{ id: "context-replace", enabled: true, config: {} }]` | 处理器型钩子列表 |
| `hooks.rules` | `[]` | 规则型钩子列表 |

## 钩子

### 一、处理器型钩子（有状态，node 模块）

配置里 `hooks.processors` 每项 `{ id?, module?, enabled?, config? }`：没给 `module` 就按 `id` 找内置处理器 `src/processors/<id>/index.mjs`；给了 `module`（相对配置文件目录或绝对路径）就加载那个模块。

模块导出 `create({ id, config, stateDir, gatewayConfig, log })`，返回：

```js
{
  async onRequest(ctx) {
    // ctx: { sid, isCompact, body, headers, config, log }
    // body 是已解析的请求 JSON（{ model, system?, messages, tools?, ... }），可就地改写
    // 返回：
    //   { changed: true, meta?: {...} }          → 请求体会重新序列化后发上游；meta 会传给 onResponse
    //   { respond: { status, body } }            → 不转发，直接以该响应返回（如 400 错误）
    //   { skipUsage: true }                      → 本轮不记 usage
    //   或 {} / { changed: false }               → 原样
  },
  onResponse({ sid, usage, status, meta, config, log }) {
    // usage: { input, output }（input 含 cache_read / cache_creation）
  },
}
```

**内置处理器 `context-replace`**：从 `dsh-context-replace` 的代理请求处理逻辑搬来。做的事：给 user 消息注入 `ctxmark` 标签；把 marker 之前整段换成 base（+ 全局设置文件）；按需追加增量提醒 / 插件提示；按 usage 记录增长量。`config` 字段与 `dsh-context-replace` 的配置同名同义（`enabled`、`passThroughOnError`、`baseDir`、`globalSettingsFiles`、`rulesFile`、`rulesApplyMode`、`processRule`、`tokenMonitor`、`nudge`、`nudgeGrowthThreshold`、`nudgeCooldownMin`、`nudgeText`、`nudgeTextNoBase`、`sessionsRoot`、`filenameWithSessionName`、`extendMatch`、`autoBackup`、`autoBackupKeep`），另外 `stateDir` 可单独指定（留空用网关的 `stateDir`）。

### 二、规则型钩子（无状态，声明式）

在处理器之后执行。每条形如 `{ id?, enabled?, type, ... }`（`enabled: false` 跳过）。

| type | 参数 | 作用 |
|---|---|---|
| `drop-tools` | `names: ["workflow", ...]` | 从请求体 `tools` 数组里删掉同名工具项 |
| `drop-lines` | `prefixes: ["..."], scope?: "both" \| "messages" \| "system"` | 按行删除文本里以这些前缀开头的行（默认 `both`） |

例子：

```json
{ "id": "drop-time-context-lines", "type": "drop-lines", "scope": "both",
  "prefixes": ["Browser time zone for this request:", "Elapsed since the preceding model-visible message:"] }
```

更多类型（如按段删 system 文本）按需再加。

## 和 dsh-context-replace 的关系

- `dsh-context-replace` 目前自带代理代码，**可独立使用**（默认模式，不依赖本网关）。
- 本网关内置了从它搬来的 `context-replace` 处理器，所以单独启用本网关也能完成整片替换。
- 后续 `dsh-context-replace` 会加一个「关联 dsh-request-gateway」的配置：设为 `true` 时它不再起自己的代理，而是用本网关（网关的 `context-replace` 处理器接管请求处理）。
  - 关联时把处理器 `config.stateDir` 指到 `$DSH_HOME/context-replace/state`（与 `ctx_*` 工具共用 tags/tokens/nudge 等状态），`baseDir` / `globalSettingsFiles` / `rulesFile` 等对齐同一份。
  - 两者默认端口都是 18900，别同时开（一个关了另一个才起得来）。
- 本仓库的 `src/processors/context-replace/` 是从 `dsh-context-replace` 搬来的一份快照；replace 里那份仍保留（用于独立模式）。

## 目录结构

```
lib/index.js                       插件入口：拉起网关、同步 baseURL、起 watchdog
src/config/index.mjs               配置默认值 / 合并 / 注释 JSON 解析
src/proxy/proxy.mjs                代理核心（HTTP server、钩子调度、SSE 透传、usage 解析）
src/proxy/loader.mjs               拉起 / 复用 / 停网关子进程，proxy.json 读写
src/proxy/watchdog.mjs             守护进程
src/proxy/endpoint.mjs             把 llm provider 的运行时 baseURL 改到网关端口
src/hooks/processors.mjs           处理器钩子加载
src/hooks/rules.mjs                规则型钩子
src/processors/context-replace/    内置 context-replace 处理器（搬自 dsh-context-replace）
config/config.example.json         配置示例
test/run.mjs                       自测（node test/run.mjs）
```

## 自测

```bash
node test/run.mjs     # 11/11 pass
```

覆盖：配置合并与注释解析、规则 drop-tools / drop-lines、处理器 marker 替换 / 缺 marker 报错 / passThroughOnError / disabled / isCompact、usage 解析、端到端代理（处理器 + 规则同时改写，usage 触发 onResponse）。

## 限制

- 只解析 Anthropic 协议的 messages 端点（`/v1/messages`、`/anthropic/v1/messages`）；其它路径原样转发不解析。
- 规则型目前只有 `drop-tools` 和 `drop-lines`。
- 网关接口没有鉴权：只监听 `127.0.0.1`，与 `dsh-context-replace` 的代理一致（本机其它程序可访问）。

## License

MIT

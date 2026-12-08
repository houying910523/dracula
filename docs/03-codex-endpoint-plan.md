# Codex App Server 与 Endpoint 改造计划

日期：2026-11-30

> 2026-12-08 状态更新：本文保留为历史计划。当前 `CodexEndpoint` 采用 `connect/disconnect/isConnected/sendFrame` 传输接口，`RpcEndpoint` 基类复用公共逻辑，stdio/WebSocket 子类实现传输差异。RpcEngine 负责握手、请求编号、响应匹配、超时和上层业务方法。下文关于 RpcEngine 管理连接/协议状态的早期设想与当前边界存在历史差异，以 `src/codex/codex-endpoint.ts` 和 `src/codex/codex-rpc-engine.ts` 为准。

本文只定义 `src/codex/codex-app-server.ts`、`src/codex/codex-rpc-engine.ts` 以及调用方的改造目标和技术方案。它不是完整 v1 方案，也不覆盖飞书、会话、任务调度和卡片渲染。

## 1. 背景

当前代码里有两个事实：

- `CodexRpcEngine` 内部已有一套 WebSocket endpoint，实现了连接、初始化、pending request、超时和重连。
- `CodexAppServer` 还是空壳，但文档要求它负责启动和管理 Codex app-server 子进程。

这次目标是把边界先收窄：AppServer 只管进程，RpcEngine 只管协议，Endpoint 管连接和数据传输。

## 2. 改造目标

需要支持两类 Codex app-server 连接方式：

| 模式 | app-server 启动方式 | Endpoint 传输 | 用途 |
| --- | --- | --- | --- |
| stdio | `codex app-server --listen stdio://` 或等价 stdio 参数 | 子进程 `stdin/stdout` 按行 JSON | 默认方案，符合当前技术设计 |
| websocket | `codex app-server --listen ws://127.0.0.1:<port>` | WebSocket 文本消息 | 保留当前测试和已有实现基础，方便本地验证 |

公共接口只覆盖传输能力，不覆盖进程生命周期：

- 连接/断开 endpoint。
- 发送一帧 JSON 字符串。
- 收到一帧 JSON 字符串时回调 RpcEngine。
- 连接关闭时让 RpcEngine 失败 pending request。

不在本次做的事情：

- 不实现 thread/turn 业务方法。
- 不接入 EventDispatcher。
- 不做任务恢复、审批、会话调度。
- 不新增多后端插件系统。
- 不把 stdio 和 websocket 的生命周期强行做成同一个父类。

## 3. 文件改动范围

本次实现最多触达这些位置：

| 文件 | 目标 |
| --- | --- |
| `src/config.ts` | 增加最小传输配置，默认 `stdio` |
| `src/app.ts` | 按配置创建 AppServer 和 RpcEngine，并按顺序启动/停止 |
| `src/codex/codex-app-server.ts` | 启动/停止 Codex app-server 子进程，产出 endpoint 配置 |
| `src/codex/codex-rpc-engine.ts` | 抽出公共 RPC 协议逻辑，按 endpoint 配置选择 stdio/ws transport |
| `src/codex/codex-rpc-engine.test.ts` | 保留现有 WebSocket 行为测试，按新接口微调 |
| 新增 `src/codex/codex-app-server.test.ts` | 只测 AppServer 生命周期中最关键的进程启动/停止和 endpoint 输出 |

不改 store、session、worker、lark 目录。

## 4. 配置形状

配置只表达用户能选择的模式，不暴露内部实现细节：

```ts
export type CodexTransportMode = 'stdio' | 'websocket';

export type Config = {
  // existing fields...
  codexBin: string;
  codexTransport?: CodexTransportMode;
};
```

默认值为 `stdio`。如果配置为 `websocket`，使用 `ws://127.0.0.1:0` 让 Codex 分配本机临时端口，不把端口作为用户配置项。

## 5. 接口边界

### 5.1 CodexAppServer

`CodexAppServer` 只负责子进程生命周期和 endpoint 描述：

```ts
export type CodexEndpointConfig =
  | {
      kind: 'stdio';
      stdin: NodeJS.WritableStream;
      stdout: NodeJS.ReadableStream;
      serverEpoch: string;
    }
  | {
      kind: 'websocket';
      url: string;
      serverEpoch: string;
    };

export class CodexAppServer {
  constructor(config: Config) {}
  start(): Promise<void>;
  stop(): Promise<void>;
  endpoint(): CodexEndpointConfig;
}
```

约束：

- `start()` / `stop()` 按顺序 await；完成后的重复调用幂等，操作进行时拒绝其他启停调用。
- `start()` 只表示子进程和传输入口已准备好，不做 RPC initialize。
- `endpoint()` 只能在 `start()` 成功后调用，否则抛错。
- `stop()` 幂等；关闭子进程并清理资源。
- AppServer 不接收 RpcEngine 回调，不调用 `connect()`，不保存 pending RPC 状态。

### 5.2 CodexEndpoint

这里的 endpoint 是传输接口，不是公共业务父类：

```ts
type CodexEndpoint = {
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  sendFrame(frame: string): Promise<void>;
};
```

`WebSocketEndpoint` 和 `StdioEndpoint` 都实现这三个方法，并通过构造参数接收：

```ts
type EndpointCallbacks = {
  onFrame(frame: string): void;
  onClose(error: Error): void;
};
```

约束：

- Endpoint 不生成 RPC id。
- Endpoint 不理解 `initialize`、`thread/start` 等 method。
- Endpoint 不做业务重试。
- Endpoint 可以处理自身传输重连，但不能重发已经发送过的 RPC 请求。

### 5.3 CodexRpcEngine

`CodexRpcEngine` 按 endpoint config 创建具体 endpoint，并保留 RPC 协议职责：

```ts
export class CodexRpcEngine {
  constructor(endpoint: () => CodexEndpointConfig) {}
  connect(): Promise<void>;
  disconnect(): Promise<void>;
}
```

`connect()` 流程：

1. 调用 `endpoint()` 取得当前 AppServer 的 endpoint config。
2. 根据 `kind` 创建 `StdioEndpoint` 或 `WebSocketEndpoint`。
3. 连接传输。
4. 发送 `initialize`。
5. 发送 `initialized` 通知。
6. 标记 ready。

RpcEngine 保留：

- request id 分配。
- pending request map。
- request timeout。
- 协议错误转换。
- initialize 顺序。
- 收到响应时 resolve/reject 对应 promise。
- 收到 notification/request 时进入 `onMessage`，后续再接 EventDispatcher。

RpcEngine 不负责：

- spawn 子进程。
- kill 子进程。
- 分配 websocket 端口。
- 回收进程组。
- 任务恢复。

## 6. 依赖方向

目标依赖方向如下：

```text
App
 ├─ CodexAppServer
 └─ CodexRpcEngine
      └─ CodexEndpoint interface
           ├─ StdioEndpoint
           └─ WebSocketEndpoint
```

运行顺序：

```text
App.start()
  -> appServer.start()
  -> rpcEngine.connect()

App.stop()
  -> rpcEngine.disconnect()
  -> appServer.stop()
```

AppServer 不持有 RpcEngine，RpcEngine 不调用 AppServer 的生命周期方法。二者只通过 `endpoint()` 这个只读配置函数连接。

## 7. 分阶段实现

### 阶段一：保留 WebSocket 行为，先抽传输接口

改动：

- 把当前 `CodexEndpoint` 改成 `WebSocketEndpoint`。
- 增加 `CodexEndpoint` interface。
- `CodexRpcEngine` 根据 `{kind:'websocket', url}` 创建 WebSocketEndpoint。
- 现有 WebSocket 测试只做接口适配，不改测试语义。

验证：

```sh
node --import tsx --test src/codex/codex-rpc-engine.test.ts
node node_modules/typescript/bin/tsc -p tsconfig.json --noEmit
```

### 阶段二：补 StdioEndpoint

改动：

- 增加 stdout 行分帧。
- 增加 stdin 单帧写入和背压处理。
- StdioEndpoint 只处理传输错误，不解析 RPC。

验证：

- 单测用 `PassThrough` 模拟 stdin/stdout。
- 覆盖半包、多行、非法关闭时 pending request 失败。

### 阶段三：补 CodexAppServer

改动：

- `stdio` 模式启动 Codex，并返回 stdio endpoint config。
- `websocket` 模式启动 Codex，并返回 ws url endpoint config。
- 支持幂等 start/stop。

验证：

- 用可控测试子进程或 node fixture 验证参数、endpoint、stop 清理。
- 不在单测里依赖真实 Codex CLI。

### 阶段四：接回 App

改动：

- `App.start()` 保持先启动 AppServer，再连接 RpcEngine。
- `App.stop()` 反向停止。

验证：

- 类型检查。
- 一条最小集成自检可选：真实 Codex CLI 能完成 initialize/initialized。

## 8. 成功标准

- 默认配置下走 stdio。
- 配置为 websocket 时，现有 WebSocket 连接、初始化、并发 connect、超时、断开行为不退化。
- AppServer 和 RpcEngine 没有循环依赖。
- AppServer 不包含 RPC method 字符串。
- Endpoint 不包含子进程 kill/restart 逻辑。
- RpcEngine 不包含 `spawn()`。
- 测试不靠访问大量 private 字段证明设计正确；private 字段检查只保留在必要的回归点。

## 9. 已知取舍

- 本次只把连接层做好，不实现业务 RPC 方法。这样可以先稳定生命周期和传输边界。
- AppServer 的异常重启、backoff、epoch 生命周期事件按 `02-technical-design.md` 后续补，不塞进第一版 endpoint 抽象。
- WebSocket 模式保留是为了兼容现有代码和测试；首版产品默认仍应使用 stdio。

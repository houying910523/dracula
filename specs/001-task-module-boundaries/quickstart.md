# Quickstart: 任务模块边界

## 前置条件

- Node.js 24
- 已安装项目依赖
- 已配置 Codex 可执行文件

## 验证步骤

1. 启动服务：

```sh
pnpm dev
```

2. 在两个不同会话中分别发送任务输入。
3. 观察两个会话的任务状态和输出，确认互不干扰。

4. 在同一会话中依次发送：

```text
任务输入
/stop
```

5. 确认任务先处理输入，再进入停止。

6. 触发一次 Codex response、approval request 或 notification。
7. 确认数据按以下方向流动：

```text
Codex -> TaskRunner -> TaskManager -> EventDispatcher -> Lark
```

8. 确认 Lark 收到对应内容。

## 预期结果

- 每个任务输入只路由到其所属会话。
- 同一会话内事件按发送顺序处理。
- 不同会话互不阻塞。
- Codex response / approval request / notification 会从 Codex 发出，经 TaskRunner 汇总到 TaskManager，再交给 EventDispatcher，最后由 Lark 发出。

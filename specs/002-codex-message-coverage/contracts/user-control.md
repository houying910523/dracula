# User Control Contract

## 文本命令

所有命令要求来自用户文本消息；群聊必须 @ bot。

### 停止任务

```text
/stop
```

成功结果：

```text
任务已停止
```

失败/边界结果：

- 无活动任务：`当前会话没有可停止的任务`
- 任务已结束：`任务已结束，无法停止`

### 回答问题

```text
/answer <requestId> <questionId> <answer>
```

约束：

- `requestId` 和 `questionId` 来自问答卡片。
- `answer` 可以包含空格，不能为空。
- 请求已处理或过期时返回对应提示，不再次回传 Codex。

## 卡片动作

### 审批

审批卡片展示请求内容，并提供“批准”和“拒绝”按钮。按钮 value 必须包含：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `action` | `task_request` | 控制动作类别 |
| `sessionId` | 正整数 | 目标会话 |
| `requestId` | 字符串或整数 | Codex 请求身份 |
| `decision` | `approve` 或 `deny` | 用户选择 |

### 选项问答

问答卡片展示 request id、question id、问题文本和每个选项的说明。每个选项按钮 value 必须包含：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `action` | `task_answer` | 控制动作类别 |
| `sessionId` | 正整数 | 目标会话 |
| `requestId` | 字符串或整数 | Codex 请求身份 |
| `questionId` | 字符串 | 问题身份 |
| `answer` | 非空字符串 | 选项文本 |

自由文本问答卡片展示 `/answer` 格式，不渲染按钮。

## 系统事件

`MessageRouter` 将上述命令和卡片动作转换为 `task.control` 事件。`TaskManager` 是唯一消费者，并按 `sessionId` 路由到 runner。

事件 payload 必须包含：

```json
{
  "seq": 1,
  "sessionId": 1,
  "action": "approve",
  "requestId": "request-1",
  "questionId": null,
  "answer": null,
  "responderId": "open-1",
  "sourceMessageId": "message-1"
}
```

校验失败必须返回：

```text
无效的<命令或卡片动作>：<字段或规则>
```

示例：

```text
无效的 /answer：questionId 不能为空
```

## 用户反馈

每个控制动作必须返回一条用户可读结果：

- 停止成功/失败
- 审批已提交/请求不存在/已处理
- 答案已提交/请求不存在/已处理
- 协议应答失败的可定位错误

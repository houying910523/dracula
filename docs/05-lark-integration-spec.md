# Lark 对接 Spec v1

日期：2026-12-04

本文定义 Dracula 与飞书 Bot 的基础对接边界。目标是把飞书文字输入稳定、可去重地转成内部触发事件，并提供后续卡片发送与更新所需的最小 Lark 能力。本文不假设当前代码实现一定正确；实现时应以本文业务边界为准，再决定是否复用、调整或替换现有类型与模块。

## 1. 目标

本阶段实现：

- 飞书长连接接收消息。
- 启动时获取当前 Bot 身份，用于判断群消息是否 @Bot。
- 归一化飞书文字输入。
- 判断一次消息是否构成 `LarkTrigger`。
- 持久化输入并按 `message_id` 去重。
- 新输入进入内部事件流。
- 提供基础卡片发送与更新能力。

本阶段不实现：

- 完整 Codex run 状态机。
- 完整命令系统。
- 审批 / 澄清协议处理。
- 卡片投递 worker 的合并刷新、限流、重试、替代卡片。
- 图片、音频、文件输入。
- 业务卡片按钮回调；当前会话列表卡片包含分页按钮，`card.action.trigger` 仅记录日志。
- 用户白名单、管理员权限、多租户权限体系。
- 多 devbox 或多实例调度。

## 2. 配置与 Bot 身份

必需环境变量：

```text
LARK_APP_ID
LARK_APP_SECRET
```

明确不引入以下配置项：

```text
LARK_BOT_OPEN_ID
LARK_OWNER_OPEN_ID
```

当前 Bot 的 `open_id` 必须通过飞书 API 获取，不要求用户手填。服务启动流程：

```text
start service
  -> init Lark Client
  -> fetch current bot identity
  -> cache botOpenId in memory
  -> start Lark WS client
```

`botOpenId` 用途：

- 判断群聊消息是否 @ 当前 Bot。
- 从文本中移除当前 Bot 的 mention 占位符。
- 避免通过 Bot 名称判断 mention；名称不可靠。

如果启动时无法获取 `botOpenId`，服务应启动失败，不降级运行。当前实现采用飞书标准接口 `GET /open-apis/bot/v3/info` 获取 `bot.open_id`。

私聊不限制 owner。任何能和 Bot 私聊的用户都可以触发服务。权限体系如后续需要，应作为产品级能力设计，而不是在 Lark 接入层硬编码单个用户。

## 3. 核心概念

### 3.1 LarkRawMessage

飞书 SDK 回调中的原始消息事件。它只作为边界输入，不直接进入业务层。

### 3.2 LarkInput

归一化后的飞书用户输入：

```ts
type LarkInput = {
  tenantKey: string;
  messageId: string;
  eventId?: string;

  senderOpenId: string;
  chatId: string;
  chatType: 'p2p' | 'group';

  messageType: 'text';
  text: string;
  actionValue: Record<string, unknown> | null;

  rootMessageId?: string;
  parentMessageId?: string;
  threadId?: string;

  mentionedBot: boolean;
  receivedAt: number;
};
```

### 3.3 LarkTrigger

一条 `LarkInput` 在业务上触发系统处理的位置与方式：

```ts
type LarkTrigger =
  | {
      kind: 'p2p_message';
      tenantKey: string;
      chatId: string;
      senderOpenId: string;
      messageId: string;
    }
  | {
      kind: 'group_topic_message';
      tenantKey: string;
      chatId: string;
      senderOpenId: string;
      messageId: string;
      rootMessageId: string;
      threadId?: string;
      mentionedBot: boolean;
    };
```

### 3.4 Conversation

Codex 会话不属于 Lark 层。Lark 层只负责提供 `LarkTrigger`，后续由业务路由决定是否创建或复用 Conversation。

## 4. 消息接收流程

```text
Lark WS event
  -> validate raw event
  -> ensure runtime botOpenId exists
  -> normalize to LarkInput
  -> decide whether input creates a LarkTrigger
  -> persist input with message_id dedupe
  -> if new and triggerable: dispatch internal input event
```

接收阶段必须尽量短，不做 Codex 调用，不执行任务，不渲染复杂卡片。

## 5. 接收过滤规则

接受：

- `sender.sender_type === 'user'`。
- `message.message_type === 'text'`。
- `message.chat_type === 'p2p' | 'group'`。
- 能解析出 `sender.open_id`。
- 能解析出文本内容。

忽略：

- Bot 自己发送的消息。
- 系统消息。
- 非文本消息。
- 无发送人 open_id 的消息。
- 无法解析文本 content 的消息。

非文本消息后续可以回复“不支持”，但不属于本阶段必做项。

## 6. 文本归一化

飞书文本 content 解析规则：

```text
JSON.parse(message.content).text
```

处理规则：

- 保留用户原始文本语义。
- 只删除当前 Bot 的 mention key。
- 不删除其他人的 mention。
- 最后做 trim。
- 不把文本当 shell 或系统指令处理。

判断是否 @Bot：

```text
message.mentions[].id.open_id === runtime.botOpenId
```

## 7. 输入与路由规则

### 7.1 私聊

私聊文本消息总是进入内部输入队列：

```text
p2p text message
  -> LarkTrigger(kind='p2p_message')
```

不限制发送人。不同私聊天然由 `chatId` 区分；`senderOpenId` 记录用于审计和展示。

### 7.2 群聊

群聊按“话题”路由，不把整个群聊当成一个共享会话。

规则：

1. LarkTransport 接收合法文本消息后只归一化、去重、入库并投递 `input.received`，不判断话题是否已绑定。
2. Router 消费 `input.received` 时，根据 `mentionedBot`、`rootMessageId` 和已有 Conversation 绑定决定创建、继续或忽略。
3. 群聊根消息如果 @Bot，Router 可以创建或绑定一个新群话题 Conversation。
4. 群聊话题回复如果该话题已经绑定 Conversation，Router 可以把普通文字路由给该 Conversation。
5. 群聊话题回复如果该话题尚未绑定 Conversation，Router 只有在 @Bot 时才创建或绑定。
6. 未 @Bot 且未绑定过 Conversation 的群消息由 Router 忽略或标记 rejected。
7. 群内其他用户都可以继续同一话题，不要求是发起人。

稳定话题 ID 优先级：

```text
rootMessageId = message.root_id
             ?? resolved parent/root message id
             ?? message.message_id for root message
```

如果事件里没有足够字段确定 `rootMessageId`，允许进入“入口解析”步骤，通过飞书消息 API 查询父消息补齐。解析失败时不应错误归入整个群；应标记该输入无法路由。

## 8. 入口解析流程

不要在飞书回调中做复杂业务绑定。推荐拆为四步：

```text
1. 接收阶段
   保存原始必要字段，完成去重。

2. 入口解析阶段
   补齐 p2p 或 group_topic 的稳定 trigger 信息；只做地址解析，不做绑定决策。
   必要时查询飞书消息 API。

3. 业务路由阶段
   Router 根据 LarkTrigger、mentionedBot 和已有绑定找到、创建、忽略或拒绝 Conversation。

4. 执行阶段
   把文本作为用户输入提交给任务系统。
```

这样做的原因：

- 飞书回调要快。
- 群话题 root 解析可能需要额外 API。
- 消息顺序应以服务接收顺序为准，不能让后来的消息越过前面的未解析消息绑定到错误会话。

## 9. 去重规则

以 `message_id` 作为主去重键。

第一次收到：

```text
insert lark_inputs
insert internal_event
dispatch
```

重复收到：

```text
return existing input seq
do not insert another event
do not dispatch again
```

`event_id` 只用于审计，不作为主去重键。

## 10. 持久化数据要求

至少保存：

```text
message_id
event_id
tenant_key
sender_open_id
chat_id
chat_type
text
root_message_id
parent_message_id
raw/envelope json
state
received_at
```

Router 需要判断绑定时，可以由输入派生 `trigger_key`：

```text
p2p:
  tenant:{tenantKey}:p2p:{chatId}

group topic:
  tenant:{tenantKey}:group:{chatId}:root:{rootMessageId}
```

## 11. 内部事件

归一化并去重后，进入内部事件流：

当前事件采用统一 `XEvent` 形状：

```ts
const event = {
  eventType: EventType['input.received'],
  payload: {
    seq: inputSeq,
    ...input,
  },
};
```

只要消息被 LarkTransport 接收并通过基础校验，就 dispatch 该内部事件。是否进入业务、创建 Conversation、继续已绑定话题或忽略，由 Router 在处理该事件时决定。

## 12. 发送消息

提供基础发送能力：

```ts
send(trigger, card, idempotencyKey): Promise<SentLarkMessage>;
```

私聊：

```text
client.im.message.create
receive_id_type = chat_id
receive_id = trigger.chatId
msg_type = interactive
content = JSON.stringify(card)
uuid = idempotencyKey
```

群话题：

```text
client.im.message.reply
path.message_id = trigger.rootMessageId
reply_in_thread = true
msg_type = interactive
content = JSON.stringify(card)
uuid = idempotencyKey
```

返回：

```ts
type SentLarkMessage = {
  messageId: string;
  threadId?: string;
};
```

## 13. 更新消息

提供基础 patch：

```ts
patch(messageId, card): Promise<void>;
```

使用飞书卡片消息更新接口：

```text
client.im.message.patch
path.message_id = messageId
content = JSON.stringify(card)
```

本阶段不处理 patch 失败后的重试或替代卡片。

## 14. 错误处理

接收侧：

- Bot 身份获取失败：启动失败。
- Store 写失败：接收处理失败，允许飞书重投。
- 重复消息：不报错，不重复 dispatch。
- 非文本消息：忽略或记录，不进入任务。
- 无法解析群话题 root：标记无法路由，不错误绑定。
- dispatch 失败：记录为内部处理失败，不能重复创建输入。

发送侧：

- 飞书 API 返回失败：抛给调用方。
- 返回缺少 `message_id`：视为失败。
- 不在 Lark 层吞错或重试；重试策略属于后续投递 worker。

## 15. 安全边界

- Lark 层不做 Codex 调用。
- Lark 层不执行 shell。
- Lark 层不解析 `/approve` 等业务命令。
- 所有用户都能使用，不做单 owner 限制。
- 群聊只有 Router 判定 @Bot 或已绑定话题后才进入业务。
- 普通文本不能隐式作为审批。
- 不记录 `LARK_APP_SECRET`、access token。
- 不依赖 Bot 名称判断 mention。
- 不把整个群聊默认为一个 Conversation。

## 16. 测试要求

纯逻辑测试：

- p2p 文本生成 `LarkInput`，并可派生 `p2p_message` trigger。
- group 根消息可生成 `LarkInput`，并可派生 `group_topic_message` trigger。
- group 未 @Bot 也会进入内部输入事件，后续由 Router 决定是否忽略。
- Router 层覆盖未绑定不触发、已绑定可继续的业务规则。
- 只删除当前 Bot mention，不删除其他 mention。
- 非文本消息忽略。
- bot/system 消息忽略。
- 重复 `message_id` 不重复 dispatch。
- 缺 root 且无法解析时标记无法路由。

发送测试：

- p2p send 调用 `message.create` 参数正确。
- group topic send 调用 `message.reply` 参数正确。
- patch 调用 `message.patch` 参数正确。
- API 返回缺少 `message_id` 时抛错。

## 17. 验收标准

完成本阶段后：

- 服务启动时能获取当前 Bot open_id。
- 服务能通过飞书长连接接收文本消息。
- 任意用户私聊 Bot 都能触发输入事件。
- 群聊只有 Router 判定 @Bot 或已绑定话题后才进入业务。
- 同一飞书消息重投不会重复触发。
- 后续业务层能拿到稳定的 `LarkTrigger`。
- 能发送和更新基础卡片。
- 单测覆盖上述触发和去重规则。
- 不引入 owner 白名单配置。

## 18. 待确认项

- 群聊事件中 `root_id`、`parent_id`、`thread_id` 在真实话题场景下的字段组合。
- 未进入业务的群消息是否标记 rejected、handled，还是保留 pending。
- 非文本消息是否立即回复“不支持”。

import { randomUUID } from 'node:crypto';
import type { CardActionEvent } from '@larksuiteoapi/node-sdk';
import * as Lark from '@larksuiteoapi/node-sdk';
import type { Config } from '../config';
import type { EventDispatcher } from '../event/event-dispatcher';
import { EventType, type CardPatchEvent, type ReactionEvent, type XEvent } from '../event/types';
import type { Store } from '../store/store';
import type * as LarkCardRenderer from './lark-card-renderer';
import type { Card } from './lark-card-renderer';
import type {
  InboxEvent,
  LarkClient,
  LarkInput,
  LarkMessageEvent,
  LarkWsClient,
  OutboxEvent,
  ReplyTarget,
  SentMessage,
} from './types';
import { pino } from 'pino';

export class LarkTransport {
  private readonly logger: pino.Logger = pino({ name: 'lark-transport', level: 'debug' });
  private readonly client: LarkClient;
  private readonly wsClient: LarkWsClient;
  private botOpenId?: string;
  private readonly reactions = new Map<string, string>();
  private readonly cardMessageIds = new Map<string, string>();

  constructor(
    config: Config,
    private readonly store: Store,
    private readonly dispatcher: EventDispatcher,
    private readonly renderer: typeof LarkCardRenderer,
    sdk?: { client?: LarkClient; wsClient?: LarkWsClient },
  ) {
    const sdkConfig = {
      appId: config.larkAppId,
      appSecret: config.larkAppSecret,
      domain: config.larkHost,
    };
    this.client =
      sdk?.client ??
      (new Lark.Client({
        ...sdkConfig,
        disableTokenCache: false,
      }) as LarkClient);

    this.wsClient =
      sdk?.wsClient ??
      (new Lark.WSClient({
        ...sdkConfig,
        loggerLevel: Lark.LoggerLevel.info,
        source: 'dracula',
      }) as LarkWsClient);
  }

  async start(): Promise<void> {
    this.botOpenId = await this.fetchBotOpenId();
    const eventDispatcher = new Lark.EventDispatcher({}).register({
      'im.message.receive_v1': async (data) => {
        await this.acceptMessage(data);
      },
      'card.action.trigger': async (data: CardActionEvent) => {
        await this.acceptCardAction(data);
      },
    });
    await this.wsClient.start({ eventDispatcher });

    this.dispatcher.handle(EventType['lark.output'], (event) => this.onOutputEvent(event));
    this.dispatcher.handle(EventType['task.output'], (event) => this.onOutputEvent(event));
    this.dispatcher.handle(EventType['lark.reaction'], (event) => this.onReactionEvent(event));
    this.dispatcher.handle(EventType['lark.card.patch'], (event) => this.onCardPatchEvent(event));
  }

  async stop(): Promise<void> {
    this.wsClient.close({ force: true });
  }

  async onReactionEvent(event: XEvent): Promise<void> {
    const { messageId, add, remove } = event.payload as ReactionEvent;
    if (remove !== undefined) {
      const key = `${messageId}:${remove}`;
      const reactionId = this.reactions.get(key);
      if (reactionId !== undefined) {
        await this.client.im.messageReaction.delete({
          path: { message_id: messageId, reaction_id: reactionId },
        });
        this.reactions.delete(key);
      }
    }
    if (add !== undefined) {
      const response = await this.client.im.messageReaction.create({
        path: { message_id: messageId },
        data: { reaction_type: { emoji_type: add } },
      });
      const reactionId = response.data?.reaction_id;
      if (reactionId === undefined) {
        this.logger.warn({ messageId, add, code: response.code }, 'add reaction failed');
        return;
      }
      this.reactions.set(`${messageId}:${add}`, reactionId);
    }
  }

  async onOutputEvent(event: XEvent): Promise<void> {
    const payload = event.payload as OutboxEvent;
    const cards = [];
    if (payload.content) {
      cards.push(...this.renderer.renderText({ title: 'Dracula', text: payload.content }));
    }
    if (payload.card) {
      cards.push(payload.card);
    }
    for (const card of cards) {
      const sent = await this.send(payload.replyTarget, card, randomUUID());
      if (payload.cardKey !== undefined && card === payload.card) {
        this.cardMessageIds.set(payload.cardKey, sent.messageId);
      }
    }
  }

  async onCardPatchEvent(event: XEvent): Promise<void> {
    const { cardKey, card } = event.payload as CardPatchEvent;
    const messageId = this.cardMessageIds.get(cardKey);
    if (messageId === undefined) {
      // After a restart the sent card is unknown; the next turn sends a fresh card.
      this.logger.warn({ cardKey }, 'card patch target unknown, patch dropped');
      return;
    }
    await this.patch(messageId, card as Card);
  }

  async send(target: ReplyTarget, card: Card, uuid: string): Promise<SentMessage> {
    const content = JSON.stringify(card);
    const response =
      target.kind === 'group_reply' || target.kind === 'p2p_topic'
        ? await this.client.im.message.reply({
            path: {
              message_id:
                target.kind === 'group_reply' ? target.parentMessageId : target.rootMessageId,
            },
            data: { msg_type: 'interactive', content, uuid, reply_in_thread: true },
          })
        : await this.client.im.message.create({
            params: { receive_id_type: 'chat_id' },
            data: { receive_id: target.chatId, msg_type: 'interactive', content, uuid },
          });
    const message = response.data;
    if (!message?.message_id) {
      throw new Error('Lark send response missing message_id');
    }
    return { messageId: message.message_id, threadId: message.thread_id };
  }

  async patch(messageId: string, card: Card): Promise<void> {
    await this.client.im.message.patch({
      path: { message_id: messageId },
      data: { content: JSON.stringify(card) },
    });
  }

  async acceptCardAction(action: CardActionEvent): Promise<void> {
    const actionValue = cardActionValue(action.action.value);
    if (!actionValue) {
      this.logger.warn({ messageId: action.messageId }, 'invalid card action value');
      return;
    }
    // Card 2.0 form submit carries inputs in form_value, keyed by input name.
    const formValue = cardActionValue((action.action as { form_value?: unknown }).form_value);
    const input: LarkInput = {
      tenantKey: '',
      messageId: `${action.messageId}`,
      senderOpenId: action.operator.openId,
      chatId: action.chatId,
      chatType: 'card_action',
      messageType: 'text',
      text: '',
      actionValue: formValue ? { ...actionValue, ...formValue } : actionValue,
      mentionedBot: false,
      receivedAt: Date.now(),
    };
    await this.appendAndDispatchInput(input);
  }

  async acceptMessage(data: LarkMessageEvent): Promise<void> {
    if (!this.botOpenId) {
      throw new Error('Lark bot identity is not initialized');
    }
    const input = normalizeLarkMessage(this.botOpenId, data);
    if (!input) {
      return;
    }
    await this.appendAndDispatchInput(input);
  }

  private async appendAndDispatchInput(input: LarkInput): Promise<void> {
    const result = this.store.appendInput(input);
    if (!result.accepted || !result.eventSeq) {
      this.logger.warn(result, 'appendInput not accepted');
      return;
    }
    const event = {
      eventType: EventType['input.received'],
      payload: {
        seq: result.inputSeq,
        ...input,
      } as InboxEvent,
    };
    this.dispatcher.dispatch(event);
  }

  private async fetchBotOpenId(): Promise<string> {
    const response = await this.client.request({ url: '/open-apis/bot/v3/info', method: 'GET' });
    const openId = response.bot?.open_id;
    if (!openId) {
      throw new Error('Lark bot/v3/info response missing bot.open_id');
    }
    return openId;
  }
}

export function normalizeLarkMessage(
  botOpenId: string,
  data: LarkMessageEvent,
  now = Date.now(),
): LarkInput | undefined {
  if (data.sender.sender_type !== 'user') {
    return undefined;
  }
  if (data.message.message_type !== 'text') {
    return undefined;
  }

  const chatType = data.message.chat_type;
  if (chatType !== 'p2p' && chatType !== 'group') {
    return undefined;
  }

  const senderOpenId = data.sender.sender_id?.open_id;
  if (!senderOpenId) {
    return undefined;
  }

  const text = parseTextContent(data.message.content);
  if (text === undefined) {
    return undefined;
  }

  const botMentionKeys = (data.message.mentions ?? [])
    .filter((mention) => mention.id.open_id === botOpenId)
    .map((mention) => mention.key);

  return {
    tenantKey: data.tenant_key ?? data.sender.tenant_key ?? '',
    messageId: data.message.message_id,
    eventId: data.event_id,
    senderOpenId,
    chatId: data.message.chat_id,
    chatType,
    messageType: 'text',
    text: stripMentionKeys(text, botMentionKeys).trim(),
    rootMessageId: data.message.root_id ?? rootMessageIdForRawMessage(data),
    parentMessageId: data.message.parent_id,
    threadId: data.message.thread_id,
    mentionedBot: botMentionKeys.length > 0,
    receivedAt: now,
    actionValue: null,
  };
}

export function createReplyTarget(input: LarkInput): ReplyTarget | undefined {
  if (input.chatType === 'card_action') {
    return {
      kind: 'p2p',
      chatId: input.chatId,
    };
  }

  if (input.chatType === 'p2p') {
    const rootMessageId = input.rootMessageId ?? input.parentMessageId;
    if (rootMessageId) {
      return {
        kind: 'p2p_topic',
        chatId: input.chatId,
        rootMessageId,
        threadId: input.threadId,
      };
    }
    return {
      kind: 'p2p',
      chatId: input.chatId,
    };
  }

  if (input.parentMessageId) {
    return {
      kind: 'group_reply',
      chatId: input.chatId,
      parentMessageId: input.parentMessageId,
    };
  }

  if (!input.rootMessageId) {
    return undefined;
  }

  return {
    kind: 'group_reply',
    chatId: input.chatId,
    parentMessageId: input.rootMessageId,
  };
}

function rootMessageIdForRawMessage(data: LarkMessageEvent): string | undefined {
  if (data.message.chat_type !== 'group') {
    return undefined;
  }
  if (data.message.parent_id) {
    return undefined;
  }
  return data.message.message_id;
}

function parseTextContent(content: string): string | undefined {
  try {
    const parsed = JSON.parse(content) as { text?: unknown };
    return typeof parsed.text === 'string' ? parsed.text : undefined;
  } catch {
    return undefined;
  }
}

function stripMentionKeys(text: string, keys: string[]): string {
  return keys.reduce((current, key) => current.replaceAll(key, ''), text);
}

function cardActionValue(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

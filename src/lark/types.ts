import type * as Lark from '@larksuiteoapi/node-sdk';
import type { Card } from './lark-card-renderer';

export type LarkInput = {
  tenantKey: string;
  messageId: string;
  eventId?: string;
  senderOpenId: string;
  chatId: string;
  chatType: 'p2p' | 'group' | 'card_action';
  messageType: 'text';
  text: string;
  actionValue: Record<string, unknown> | null;
  rootMessageId?: string;
  parentMessageId?: string;
  threadId?: string;
  mentionedBot: boolean;
  receivedAt: number;
};

export type ReplyTarget =
  | { kind: 'p2p'; chatId: string }
  | { kind: 'p2p_topic'; chatId: string; rootMessageId: string; threadId?: string }
  | { kind: 'group'; chatId: string }
  | { kind: 'group_reply'; chatId: string; parentMessageId: string };

export type InboxEvent = { seq: number } & LarkInput;

export type OutboxEvent = {
  replyTarget: ReplyTarget;
  title: string;
  content?: string;
  card?: Card;
  /** Stable key of a card that is patched in place later via lark.card.patch. */
  cardKey?: string;
};

export type SentMessage = {
  messageId: string;
  threadId?: string;
};

export type LarkMessageEvent = Parameters<
  NonNullable<Lark.EventHandles['im.message.receive_v1']>
>[0];

type BotInfoResponse = {
  bot?: {
    open_id?: string;
  };
};

export type LarkClient = {
  request(payload: { url: string; method: string }): Promise<BotInfoResponse>;
  im: {
    message: {
      create(payload: {
        params: { receive_id_type: 'chat_id' };
        data: { receive_id: string; msg_type: 'interactive'; content: string; uuid: string };
      }): Promise<{ data?: { message_id?: string; thread_id?: string } }>;
      reply(payload: {
        path: { message_id: string };
        data: {
          msg_type: 'interactive';
          content: string;
          uuid: string;
          reply_in_thread: true;
        };
      }): Promise<{ data?: { message_id?: string; thread_id?: string } }>;
      patch(payload: { path: { message_id: string }; data: { content: string } }): Promise<unknown>;
    };
    messageReaction: {
      create(payload: {
        path: { message_id: string };
        data: { reaction_type: { emoji_type: string } };
      }): Promise<{ code?: number; data?: { reaction_id?: string } }>;
      delete(payload: {
        path: { message_id: string; reaction_id: string };
      }): Promise<{ code?: number }>;
    };
  };
};

export type LarkWsClient = {
  start(params: { eventDispatcher: Lark.EventDispatcher }): Promise<void>;
  close(params?: { force?: boolean }): void;
};

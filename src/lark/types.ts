import type * as Lark from '@larksuiteoapi/node-sdk';
export type LarkInput = {
  tenantKey: string;
  messageId: string;
  eventId?: string;
  senderOpenId: string;
  chatId: string;
  chatType: 'p2p' | 'group';
  messageType: 'text';
  text: string;
  rootMessageId?: string;
  parentMessageId?: string;
  threadId?: string;
  mentionedBot: boolean;
  receivedAt: number;
};

export type LarkTrigger =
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

export type LarkInputReceivedEvent = {
  inputSeq: number;
  input: LarkInput;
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
  };
};

export type LarkWsClient = {
  start(params: { eventDispatcher: Lark.EventDispatcher }): Promise<void>;
  close(params?: { force?: boolean }): void;
};

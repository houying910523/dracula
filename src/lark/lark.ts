import type { Config } from '../config';
import type { EventDispatcher } from '../event/event-dispatcher';
import type { Endpoint, Store } from '../store/store';
import type * as LarkCardRenderer from './lark-card-renderer';
import type { CardJson } from './lark-card-renderer';

export type NormalizedMessage = {
  tenantKey: string;
  messageId: string;
  senderOpenId: string;
  chatId: string;
  kind: 'p2p' | 'topic';
  rootMessageId?: string;
  threadId?: string;
  mentionsBot: boolean;
  text: string;
};

// 接收时尚未完成话题解析，不能据此绑定 session/run。
export type IncomingMessage = Omit<NormalizedMessage, 'kind'> & {
  kind: 'p2p' | 'group';
  eventId?: string;
  parentMessageId?: string;
};

export type SentMessage = {
  messageId: string;
  threadId?: string;
};

export class LarkTransport {
  constructor(
    private readonly config: Config,
    private readonly store: Store,
    private readonly dispatcher: EventDispatcher,
    private readonly renderer: typeof LarkCardRenderer,
  ) {}

  async start(): Promise<void> {
    throw new Error('LarkTransport.start is not implemented');
  }

  async stop(): Promise<void> {
    throw new Error('LarkTransport.stop is not implemented');
  }

  async send(endpoint: Endpoint, card: CardJson, uuid: string): Promise<SentMessage> {
    throw new Error('LarkTransport.send is not implemented');
  }

  async patch(messageId: string, card: CardJson): Promise<void> {
    throw new Error('LarkTransport.patch is not implemented');
  }

  async resolveTopic(message: IncomingMessage): Promise<NormalizedMessage> {
    throw new Error('LarkTransport.resolveTopic is not implemented');
  }

  async flushDue(): Promise<void> {
    throw new Error('LarkTransport.flushDue is not implemented');
  }
}

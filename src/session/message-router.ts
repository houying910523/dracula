import type { InboxEvent, LarkInput } from '../lark/types';
import type { Store, Transaction } from '../store/store';
import type { EventDispatcher } from '../event/event-dispatcher';
import { EventType, type XEvent } from '../event/types';
import { pino } from 'pino';
import type { SessionManager } from './session-manager';
import type { Config } from '../config';

export type PreparedInput = {
  message: LarkInput;
  replyTarget: ReplyTarget;
};

export type ReplyTarget =
  | { kind: 'p2p'; chatId: string }
  | { kind: 'p2p_topic'; chatId: string; rootMessageId: string; threadId?: string }
  | { kind: 'group'; chatId: string }
  | { kind: 'group_reply'; chatId: string; parentMessageId: string };

export type RoutedResult = {
  targetSessionId: number | null;
} & (
  | { kind: 'current'; text: string }
  | { kind: 'new'; text?: string; projectName?: string }
  | { kind: 'list_sessions' }
  | { kind: 'select_session'; sessionId: number }
  | { kind: 'ignored'; reason: string }
  | { kind: 'rejected'; reason: string }
);

export type RoutedEvent = RoutedResult & {
  seq: number;
  replyTarget: ReplyTarget;
};

export type BotMessageBinding = {
  sessionId: number;
};

export type BotMessageBindingResolver = {
  findBotMessageBinding(messageId: string): BotMessageBinding | undefined;
};

export class MessageRouter {
  private readonly logger: pino.Logger;
  constructor(
    private readonly config: Config,
    private readonly store: Store,
    private readonly dispatcher: EventDispatcher,
    private readonly sessionManager: SessionManager,
    private readonly botMessages: BotMessageBindingResolver = {
      findBotMessageBinding: () => undefined,
    },
  ) {
    this.logger = pino({ level: 'info' });
    this.dispatcher.handle(EventType['input.received'], this.onEvent.bind(this));
  }

  async onEvent(event: XEvent): Promise<void> {
    const payload = event.payload as InboxEvent;
    const inboxMessage = this.store.getInboxEvent(payload.seq);
    if (!inboxMessage) {
      throw new Error(`Inbox message not found: ${payload.seq}`);
    }
    const prepared = await this.prepareInput(inboxMessage);
    const routed = this.store.transaction((tx) => this.routeInput(tx, prepared));
    if (routed.kind === 'rejected' || routed.kind === 'ignored') {
      this.logger.warn(routed, 'input ' + routed.kind);
    }
    this.dispatcher.dispatch({
      eventType: EventType['input.routed'],
      payload: {
        seq: payload.seq,
        replyTarget: prepared.replyTarget,
        ...routed,
      } as RoutedEvent,
    });
    this.logger.info({ inputSeq: payload.seq, routed }, 'input routed');
  }

  // 队首的有界元数据准备在事务外执行，不允许后续事件越过。
  private async prepareInput(input: InboxEvent): Promise<PreparedInput> {
    return {
      message: input,
      replyTarget: replyTargetFor(input),
    };
  }

  private routeInput(_tx: Transaction, input: PreparedInput): RoutedResult {
    const message = input.message;
    if (message.chatType === 'p2p') {
      return this.routeP2p(message, input.replyTarget);
    } else if (message.chatType === 'group') {
      return this.routeGroup(message, input.replyTarget);
    } else {
      console.error(message);
      throw new Error('unsupported chatType ' + message.chatType);
    }
  }

  private routeP2p(message: LarkInput, replyTarget: ReplyTarget): RoutedResult {
    const parsed = parseCommand(message.text);
    if (!parsed) {
      // const session = this.sessionManager.listSessions().find(session => session.kind === 'chat')
      return {
        kind: 'current',
        text: message.text,
        targetSessionId: null,
      };
    }

    this.logger.info(parsed, 'parsed command');
    if (parsed.name === 'new') {
      return {
        kind: 'new',
        targetSessionId: null,
        ...(parsed.rest ? { projectName: parsed.rest } : {}),
      };
    }
    if (parsed.name === 'sessions') {
      return {
        kind: 'list_sessions',
        targetSessionId: null,
      };
    }
    if (parsed.name === 'use') {
      const sessionId = parseSessionId(parsed.rest);
      if (sessionId === undefined) {
        return {
          kind: 'rejected',
          reason: '/use requires a numeric session id',
          targetSessionId: null,
        };
      }
      return {
        kind: 'select_session',
        sessionId,
        targetSessionId: sessionId,
      };
    }
    return {
      kind: 'rejected',
      reason: `Unknown command: /${parsed.name}`,
      targetSessionId: null,
    };
  }

  private routeGroup(message: LarkInput, replyTarget: ReplyTarget): RoutedResult {
    if (!message.mentionedBot) {
      return {
        kind: 'ignored',
        reason: 'group message did not mention bot',
        targetSessionId: null,
      };
    }

    if (!message.parentMessageId) {
      return {
        kind: 'new',
        text: message.text,
        targetSessionId: null,
      };
    }

    const binding = this.botMessages.findBotMessageBinding(message.parentMessageId);
    if (!binding) {
      return {
        kind: 'rejected',
        reason: 'replied bot message is not bound to a known session',
        targetSessionId: null,
      };
    }

    return {
      kind: 'current',
      text: message.text,
      targetSessionId: binding.sessionId,
    };
  }
}

function replyTargetFor(message: LarkInput): ReplyTarget {
  if (message.chatType === 'p2p') {
    const rootMessageId = message.rootMessageId ?? message.parentMessageId;
    if (rootMessageId) {
      return {
        kind: 'p2p_topic',
        chatId: message.chatId,
        rootMessageId,
        threadId: message.threadId,
      };
    }
    return { kind: 'p2p', chatId: message.chatId };
  }

  if (message.parentMessageId) {
    return {
      kind: 'group_reply',
      chatId: message.chatId,
      parentMessageId: message.parentMessageId,
    };
  }
  return { kind: 'group', chatId: message.chatId };
}

function parseCommand(text: string): { name: string; rest: string } | undefined {
  const trimmed = text.trim();
  if (!trimmed.startsWith('/')) {
    return undefined;
  }
  const match = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(trimmed);
  if (!match) {
    return undefined;
  }
  return { name: match[1], rest: match[2]?.trim() ?? '' };
}

function parseSessionId(value: string): number | undefined {
  if (!/^\d+$/.test(value)) {
    return undefined;
  }
  return Number(value);
}

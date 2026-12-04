import type { LarkInput, LarkInputReceivedEvent } from './lark/types';
import type { InboxMessage, Store, Transaction } from './store/store';
import type { EventDispatcher } from './event/event-dispatcher';
import { EventType, type XEvent } from './event/types';
import { pino } from 'pino';
import type { SessionManager } from './session/session-manager';

export type PreparedInput = Omit<InboxMessage, 'message'> & {
  message: LarkInput;
  replyTarget: ReplyTarget;
};

export type ReplyTarget =
  | { kind: 'p2p'; chatId: string }
  | { kind: 'p2p_topic'; chatId: string; rootMessageId: string; threadId?: string }
  | { kind: 'group'; chatId: string }
  | { kind: 'group_reply'; chatId: string; parentMessageId: string };

export type RouteIntent =
  | { kind: 'p2p_current'; text: string }
  | { kind: 'p2p_new'; projectName?: string }
  | { kind: 'p2p_sessions' }
  | { kind: 'p2p_use'; sessionId: number }
  | { kind: 'group_new'; text: string }
  | { kind: 'group_continue'; text: string; botMessageId: string; sessionId: number };

export type RouteDecision =
  | { status: 'accepted'; intent: RouteIntent; replyTarget: ReplyTarget }
  | { status: 'ignored'; reason: string; replyTarget: ReplyTarget }
  | { status: 'rejected'; reason: string; replyTarget: ReplyTarget };

export type BotMessageBinding = {
  sessionId: number;
};

export type BotMessageBindingResolver = {
  findBotMessageBinding(messageId: string): BotMessageBinding | undefined;
};

export class MessageRouter {
  private readonly logger: pino.Logger;
  constructor(
    private readonly store: Store,
    private readonly dispatcher: EventDispatcher,
    private readonly sessionManager: SessionManager,
    private readonly botMessages: BotMessageBindingResolver = {
      findBotMessageBinding: () => undefined,
    },
  ) {
    this.logger = pino({ level: 'info' });
    this.dispatcher.handle(EventType['lark.input.received'], this.onEvent);
  }

  async onEvent(event: XEvent): Promise<void> {
    const payload = event.payload as LarkInputReceivedEvent;
    const inboxMessage = this.store.getInboxMessage(payload.inputSeq);
    if (!inboxMessage) {
      throw new Error(`Inbox message not found: ${payload.inputSeq}`);
    }
    const prepared = await this.prepareInput(inboxMessage);
    const decision = this.store.transaction((tx) => this.routeInput(tx, prepared));
    this.logger.info({ inputSeq: payload.inputSeq, decision }, 'lark input routed');
  }

  // 队首的有界元数据准备在事务外执行，不允许后续事件越过。
  private async prepareInput(input: InboxMessage): Promise<PreparedInput> {
    return { ...input, replyTarget: replyTargetFor(input.message) };
  }

  private routeInput(_tx: Transaction, input: PreparedInput): RouteDecision {
    const message = input.message;
    if (message.chatType === 'p2p') {
      return this.routeP2p(message, input.replyTarget);
    } else if (message.chatType === 'group') {
      return this.routeGroup(message, input.replyTarget);
    } else {
      throw new Error('unsupported chatType ' + message.chatType);
    }
  }

  private routeP2p(message: LarkInput, replyTarget: ReplyTarget): RouteDecision {
    const parsed = parseCommand(message.text);
    if (!parsed) {
      return {
        status: 'accepted',
        intent: { kind: 'p2p_current', text: message.text },
        replyTarget,
      };
    }

    if (parsed.name === 'new') {
      return {
        status: 'accepted',
        intent: parsed.rest ? { kind: 'p2p_new', projectName: parsed.rest } : { kind: 'p2p_new' },
        replyTarget,
      };
    }
    if (parsed.name === 'sessions') {
      return {
        status: 'accepted',
        intent: { kind: 'p2p_sessions' },
        replyTarget,
      };
    }
    if (parsed.name === 'use') {
      const sessionId = parseSessionId(parsed.rest);
      if (sessionId === undefined) {
        return { status: 'rejected', reason: '/use requires a numeric session id', replyTarget };
      }
      return {
        status: 'accepted',
        intent: { kind: 'p2p_use', sessionId },
        replyTarget,
      };
    }
    return { status: 'rejected', reason: `Unknown command: /${parsed.name}`, replyTarget };
  }

  private routeGroup(message: LarkInput, replyTarget: ReplyTarget): RouteDecision {
    if (!message.mentionedBot) {
      return { status: 'ignored', reason: 'group message did not mention bot', replyTarget };
    }

    if (!message.parentMessageId) {
      return {
        status: 'accepted',
        intent: { kind: 'group_new', text: message.text },
        replyTarget,
      };
    }

    const binding = this.botMessages.findBotMessageBinding(message.parentMessageId);
    if (!binding) {
      return {
        status: 'rejected',
        reason: 'replied bot message is not bound to a known session',
        replyTarget,
      };
    }

    return {
      status: 'accepted',
      intent: {
        kind: 'group_continue',
        text: message.text,
        botMessageId: message.parentMessageId,
        sessionId: binding.sessionId,
      },
      replyTarget,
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

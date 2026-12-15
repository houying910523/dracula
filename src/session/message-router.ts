import type { InboxEvent, LarkInput, OutboxEvent, ReplyTarget } from '../lark/types';
import type { Store } from '../store/store';
import type { EventDispatcher } from '../event/event-dispatcher';
import { EventType, type XEvent } from '../event/types';
import { pino } from 'pino';
import type { SessionManager } from './session-manager';
import type { Config, Project } from '../config';
import type {
  CommandEvent,
  ParsedEvent,
  RoutedEvent,
  Session,
  SessionSummary,
  UserInputEvent,
} from './types';
import { renderSessionList } from '../lark/lark-card-renderer';
import { taskControlSchema } from '../task/types';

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
    const replyTarget = replyTargetFor(inboxMessage);
    const parsed = this.parseInput(inboxMessage);
    this.logger.info({ inputSeq: payload.seq, eventKind: parsed.kind }, 'input parsed');

    if (parsed.kind === 'error') {
      this.dispatcher.dispatch({
        eventType: EventType['lark.output'],
        payload: {
          content: parsed.msg,
          replyTarget,
        } as OutboxEvent,
      });
    }
    if (parsed.kind === 'command') {
      await this.executeCommand(parsed, replyTarget, payload.seq);
    }
    if (parsed.kind === 'user_input') {
      const routedEvent = this.parseTargetSession(parsed, replyTarget, payload.seq);
      if (!routedEvent) {
        return;
      }
      this.dispatcher.dispatch({
        eventType: EventType['lark.reaction'],
        payload: { messageId: inboxMessage.messageId, add: 'Get' },
      });
      this.logger.info(
        { inputSeq: routedEvent.seq, sessionId: routedEvent.sessionId },
        'user input event routed',
      );
      this.dispatcher.dispatch({
        eventType: EventType['input.routed'],
        payload: routedEvent,
      });
    }
  }

  private async executeCommand(
    parsed: CommandEvent,
    replyTarget: ReplyTarget,
    seq: number,
  ): Promise<void> {
    if (
      parsed.command.type === 'stop_task' ||
      parsed.command.type === 'respond_task' ||
      parsed.command.type === 'answer_task'
    ) {
      this.executeTaskControl(parsed, replyTarget, seq);
      return;
    }

    if (parsed.command.type === 'create_session') {
      const session: Omit<Session, 'id'> = {
        name: 'unknown',
        kind: 'chat',
        replyTarget,
        projectName: parsed.command.projectName ?? '',
        cwd: parsed.command.cwd ?? '',
        createdAt: Date.now(),
        codexThreadId: null,
        openId: parsed.openId,
        chatId: parsed.chatId,
        messageId: parsed.messageId,
      };
      try {
        this.sessionManager.createSession(session);
      } catch (e) {
        this.logger.error({ e }, 'create session error');
      }
      this.dispatcher.dispatch({
        eventType: EventType['lark.output'],
        payload: {
          replyTarget: replyTarget,
          content: `已基于项目 ${parsed.command.projectName} 开启新会话`,
        } as OutboxEvent,
      });
      return;
    }

    if (parsed.command.type === 'select_session') {
      const session = this.sessionManager.selectSession(parsed.command.sessionId);
      const content =
        session !== undefined
          ? `已选择会话 ${session.name ?? session.id} 开启新会话`
          : `未找到会话 ${parsed.command.sessionId}`;
      this.dispatcher.dispatch({
        eventType: EventType['lark.output'],
        payload: {
          replyTarget,
          content,
        } as OutboxEvent,
      });
      return;
    }

    if (parsed.command.type === 'list_session') {
      const sessions = this.sessionManager.listSessions(parsed.openId, parsed.chatId);
      const current = this.sessionManager.getChatCurrentSession(parsed.openId, parsed.chatId);
      this.dispatcher.dispatch({
        eventType: EventType['lark.output'],
        payload: {
          replyTarget,
          title: '',
          card: renderSessionList(
            sessions.map((session) => summarizeSession(session, session.id === current?.id)),
            parsed.command.pageNo,
            parsed.command.pageSize,
          ),
        } as OutboxEvent,
      });
    }

    if (parsed.command.type === 'list_projects') {
      const projects = [this.defaultProject(), ...this.config.projects];
      const content = projects
        .map((project) => `- ${project.name}: ${project.workspace}`)
        .join('\n');
      this.dispatcher.dispatch({
        eventType: EventType['lark.output'],
        payload: {
          replyTarget,
          content,
        } as OutboxEvent,
      });
    }
  }

  private parseTargetSession(
    parsed: UserInputEvent,
    replyTarget: ReplyTarget,
    seq: number,
  ): RoutedEvent | null {
    const getSession: () => Session | undefined = () => {
      if (parsed.chatType === 'chat') {
        const existing = this.sessionManager.getChatCurrentSession(parsed.openId, parsed.chatId);
        if (existing) {
          return existing;
        }

        const project = this.defaultProject();
        return this.sessionManager.createSession({
          name: '默认会话',
          kind: 'chat',
          replyTarget,
          projectName: project.name,
          cwd: project.workspace,
          createdAt: Date.now(),
          codexThreadId: null,
          openId: parsed.openId,
          chatId: parsed.chatId,
          messageId: parsed.messageId,
        });
      } else if (parsed.chatType === 'group' && !parsed.parentMessageId) {
        const project = this.defaultProject();
        const session = {
          name: parsed.text,
          kind: parsed.chatType,
          replyTarget,
          projectName: project.name,
          cwd: project.workspace,
          createdAt: Date.now(),
          codexThreadId: null,
          openId: parsed.openId,
          chatId: parsed.chatId,
          messageId: parsed.messageId,
        };
        return this.sessionManager.createSession(session);
      } else {
        return this.sessionManager.getGroupCurrentSession(
          parsed.chatId,
          parsed.rootMessageId ?? '',
        );
      }
    };
    const session = getSession();
    if (!session) {
      return null;
    }
    return {
      seq,
      replyTarget,
      sessionId: session.id,
      ...parsed,
    };
  }

  private parseInput(input: InboxEvent): ParsedEvent {
    if (input.chatType === 'card_action') {
      return this.parseCardAction(input);
    } else if (input.chatType === 'p2p') {
      return this.parseP2p(input);
    } else if (input.chatType === 'group') {
      return this.parseGroup(input);
    } else {
      this.logger.error(input, 'unsupported chatType');
      throw new Error('unsupported chatType ' + input.chatType);
    }
  }

  private parseP2p(message: LarkInput): ParsedEvent {
    const commonPayload = {
      chatId: message.chatId,
      openId: message.senderOpenId,
      messageId: message.messageId,
    };
    const parsed = parseCommand(message.text);
    if (!parsed) {
      return {
        kind: 'user_input',
        chatType: 'chat',
        text: message.text,
        ...commonPayload,
      };
    }

    if (parsed.name === 'new') {
      const project = this.resolveProject(parsed.rest);
      return {
        kind: 'command',
        command: {
          type: 'create_session',
          projectName: project.name,
          cwd: project.workspace,
        },
        ...commonPayload,
      };
    }
    if (parsed.name === 'sessions') {
      return {
        kind: 'command',
        command: {
          type: 'list_session',
          pageNo: (message.actionValue?.pageNo as number) ?? 1,
          pageSize: 10,
        },
        ...commonPayload,
      };
    }
    if (parsed.name === 'projects') {
      return {
        kind: 'command',
        command: { type: 'list_projects' },
        ...commonPayload,
      };
    }
    if (parsed.name === 'stop') {
      return {
        kind: 'command',
        command: { type: 'stop_task' },
        ...commonPayload,
      };
    }
    if (parsed.name === 'answer') {
      return parseAnswerCommand(parsed.rest, commonPayload);
    }
    if (parsed.name === 'use') {
      const sessionId = parseSessionId(parsed.rest);
      if (sessionId === undefined) {
        return {
          kind: 'error',
          msg: '/use requires a numeric session id',
        };
      }
      return {
        kind: 'command',
        command: {
          type: 'select_session',
          sessionId,
        },
        ...commonPayload,
      };
    }
    return {
      kind: 'error',
      msg: `Unknown command: /${parsed.name}`,
    };
  }

  private parseGroup(message: LarkInput): ParsedEvent {
    if (!message.mentionedBot) {
      return {
        kind: 'ignore',
      };
    }
    const parsed = parseCommand(message.text);
    const commonPayload = {
      chatId: message.chatId,
      openId: message.senderOpenId,
      messageId: message.messageId,
      rootMessageId: message.rootMessageId,
    };
    if (parsed?.name === 'stop') {
      return {
        kind: 'command',
        command: { type: 'stop_task' },
        ...commonPayload,
      };
    }
    if (parsed?.name === 'answer') {
      return parseAnswerCommand(parsed.rest, commonPayload);
    }
    return {
      kind: 'user_input',
      chatType: 'group',
      text: message.text,
      parentMessageId: message.parentMessageId,
      ...commonPayload,
    };
  }

  private parseCardAction(input: LarkInput): ParsedEvent {
    const action = input.actionValue?.action;
    if (action === 'task_request') {
      const sessionId = Number(input.actionValue?.sessionId);
      const requestId = parseRequestId(input.actionValue?.requestId);
      const decision = input.actionValue?.decision;
      if (!Number.isInteger(sessionId) || sessionId < 1) {
        return {
          kind: 'error',
          msg: '无效的卡片动作：sessionId 必须是正整数',
        };
      }
      if (requestId === undefined) {
        return {
          kind: 'error',
          msg: '无效的卡片动作：requestId 不能为空',
        };
      }
      if (decision !== 'approve' && decision !== 'deny') {
        return {
          kind: 'error',
          msg: '无效的卡片动作：decision 必须是 approve 或 deny',
        };
      }
      return {
        kind: 'command',
        command: {
          type: 'respond_task',
          sessionId,
          requestId,
          decision,
        },
        chatId: input.chatId,
        openId: input.senderOpenId,
        messageId: input.messageId,
      };
    }
    if (action === 'task_answer') {
      const sessionId = Number(input.actionValue?.sessionId);
      const requestId = parseRequestId(input.actionValue?.requestId);
      const questionId = input.actionValue?.questionId;
      const answer = input.actionValue?.answer;
      if (!Number.isInteger(sessionId) || sessionId < 1) {
        return {
          kind: 'error',
          msg: '无效的卡片动作：sessionId 必须是正整数',
        };
      }
      if (requestId === undefined) {
        return {
          kind: 'error',
          msg: '无效的卡片动作：requestId 不能为空',
        };
      }
      const singleAnswer =
        typeof questionId === 'string' && typeof answer === 'string'
          ? { [questionId]: answer }
          : undefined;
      const answers = singleAnswer ?? formAnswers(input.actionValue ?? {});
      if (Object.keys(answers).length === 0) {
        return {
          kind: 'error',
          msg: '无效的卡片动作：answer 不能为空',
        };
      }
      return {
        kind: 'command',
        command: {
          type: 'answer_task',
          sessionId,
          requestId,
          answers,
        },
        chatId: input.chatId,
        openId: input.senderOpenId,
        messageId: input.messageId,
      };
    }
    if (action !== 'sessions') {
      return {
        kind: 'error',
        msg: 'Unsupported card action',
      };
    }
    const pageNo = Number(input.actionValue?.pageNo);
    if (!Number.isInteger(pageNo) || pageNo < 1) {
      return {
        kind: 'error',
        msg: 'Invalid session list page',
      };
    }
    return {
      kind: 'command',
      command: {
        type: 'list_session',
        pageNo,
        pageSize: 10,
      },
      chatId: input.chatId,
      openId: input.senderOpenId,
      messageId: input.messageId,
    };
  }

  private defaultProject(): Project {
    return { name: 'default', workspace: this.config.defaultWorkspace };
  }

  private resolveProject(projectName: string): Project {
    if (!projectName) {
      return this.defaultProject();
    }
    const targetProject = this.config.projects.find((project) => project.name === projectName);
    if (!targetProject) {
      return this.defaultProject();
    }
    return targetProject;
  }

  private executeTaskControl(parsed: CommandEvent, replyTarget: ReplyTarget, seq: number): void {
    const session = this.resolveControlSession(parsed);
    if (session === undefined) {
      const content =
        parsed.command.type === 'stop_task' ? '当前会话没有可停止的任务' : '当前会话没有待处理请求';
      this.dispatcher.dispatch({
        eventType: EventType['lark.output'],
        payload: {
          replyTarget,
          content,
        } as OutboxEvent,
      });
      return;
    }

    if (parsed.command.type === 'stop_task') {
      const control = taskControlSchema.parse({
        seq,
        sessionId: session.id,
        action: 'stop',
        requestId: null,
        questionId: null,
        answer: null,
        responderId: parsed.openId,
        sourceMessageId: parsed.messageId,
      });
      this.dispatcher.dispatch({
        eventType: EventType['task.control'],
        payload: control,
      });
      return;
    }

    if (parsed.command.type === 'respond_task') {
      const control = taskControlSchema.parse({
        seq,
        sessionId: session.id,
        action: parsed.command.decision,
        requestId: parsed.command.requestId,
        questionId: null,
        answer: null,
        responderId: parsed.openId,
        sourceMessageId: parsed.messageId,
      });
      this.dispatcher.dispatch({
        eventType: EventType['task.control'],
        payload: control,
      });
      return;
    }

    if (parsed.command.type === 'answer_task') {
      const control = taskControlSchema.parse({
        seq,
        sessionId: session.id,
        action: 'answer',
        requestId: parsed.command.requestId,
        questionId: Object.keys(parsed.command.answers)[0] ?? '',
        answer: parsed.command.answers,
        responderId: parsed.openId,
        sourceMessageId: parsed.messageId,
      });
      this.dispatcher.dispatch({
        eventType: EventType['task.control'],
        payload: control,
      });
      return;
    }
  }

  private resolveControlSession(parsed: CommandEvent) {
    if (
      (parsed.command.type === 'stop_task' ||
        parsed.command.type === 'respond_task' ||
        parsed.command.type === 'answer_task') &&
      parsed.command.sessionId !== undefined
    ) {
      return this.sessionManager.getSession(parsed.command.sessionId);
    }
    if (parsed.rootMessageId !== undefined) {
      return this.sessionManager.getGroupCurrentSession(parsed.chatId, parsed.rootMessageId);
    }
    return this.sessionManager.getChatCurrentSession(parsed.openId, parsed.chatId);
  }
}

function summarizeSession(session: Session, current: boolean): SessionSummary {
  return {
    id: session.id,
    projectName: session.projectName,
    cwd: session.cwd,
    current,
  };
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
  return {
    kind: 'group_reply',
    chatId: message.chatId,
    parentMessageId: message.rootMessageId ?? message.messageId,
  };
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

function parseAnswerCommand(
  rest: string,
  commonPayload: {
    chatId: string;
    openId: string;
    messageId: string;
    rootMessageId?: string;
  },
): ParsedEvent {
  const trimmed = rest.trim();
  const parts = trimmed.split(/\s+/);
  const requestId = parts[0];
  const single = /^(\S+)\s+(\S+)\s+([\s\S]+)$/.exec(trimmed);
  if (single && !single[2].includes('=')) {
    const [, , questionId, answer] = single;
    return {
      kind: 'command',
      command: {
        type: 'answer_task',
        requestId: parseRequestId(requestId)!,
        answers: { [questionId]: answer },
      },
      ...commonPayload,
    };
  }

  const pairs = parts.slice(1);
  if (parts.length < 2) {
    return {
      kind: 'error',
      msg: '无效的 /answer：answer 不能为空',
    };
  }
  const answers: Record<string, string> = {};
  for (const pair of pairs) {
    const match = /^(\S+?)=(.+)$/.exec(pair);
    if (!match) {
      return {
        kind: 'error',
        msg: '无效的 /answer：answer 不能为空',
      };
    }
    const [, questionId, answer] = match;
    answers[questionId] = answer;
  }
  return {
    kind: 'command',
    command: {
      type: 'answer_task',
      requestId: parseRequestId(requestId)!,
      answers,
    },
    ...commonPayload,
  };
}

function parseRequestId(value: unknown): string | number | undefined {
  if (typeof value === 'number' && Number.isInteger(value)) {
    return value;
  }
  if (typeof value !== 'string' || value.length === 0) {
    return undefined;
  }
  return /^\d+$/.test(value) ? Number(value) : value;
}

/** Card 2.0 form submit merges every input (keyed by question id) into the action value. */
function formAnswers(value: Record<string, unknown>): Record<string, string> {
  const answers: Record<string, string> = {};
  for (const [key, answer] of Object.entries(value)) {
    if (
      key !== 'action' &&
      key !== 'sessionId' &&
      key !== 'requestId' &&
      typeof answer === 'string' &&
      answer.length > 0
    ) {
      answers[key] = answer;
    }
  }
  return answers;
}

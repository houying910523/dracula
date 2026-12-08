import type { ReplyTarget } from '../lark/types';

export type { ReplyTarget } from '../lark/types';

export type SessionKey =
  | { kind: 'chat'; chatId: string; openId: string }
  | { kind: 'group'; chatId: string; messageId: string };

export type Session = {
  id: number;
  key: string;
  name: string;
  chatId: string;
  openId: string;
  messageId: string;
  kind: 'chat' | 'group';
  replyTarget: ReplyTarget;
  codexThreadId: string | null;
  projectName: string;
  cwd: string;
  createdAt: number;
};

export type ErrorEvent = {
  kind: 'error';
  msg: string;
};

export type CommandEvent = {
  kind: 'command';
  chatId: string;
  openId: string;
  messageId: string;
  command:
    | { type: 'create_session'; projectName?: string; cwd?: string }
    | { type: 'select_session'; sessionId: number }
    | { type: 'list_session'; pageNo: number; pageSize: number };
};

export type UserInputEvent = {
  kind: 'user_input';
  text: string;
  chatType: 'chat' | 'group';
  openId: string;
  chatId: string;
  messageId: string;
  parentMessageId?: string;
  rootMessageId?: string;
};

export type ParsedEvent = CommandEvent | UserInputEvent | ErrorEvent | { kind: 'ignore' };

export type RoutedEvent = UserInputEvent & {
  seq: number;
  sessionId: number;
  replyTarget: ReplyTarget;
};

export type SessionSummary = {
  id: number;
  projectName: string;
  cwd: string;
  current: boolean;
};

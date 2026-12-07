import type { LarkInput, ReplyTarget } from '../lark/types';

export type { ReplyTarget } from '../lark/types';

export type SessionKey = {
  chatId: string;
  openId?: string;
  messageId?: string;
};

export type Session = {
  id: number;
  key: SessionKey;
  kind: 'chat' | 'group';
  replyTarget: ReplyTarget;
  codexThreadId: string | null;
  projectName: string;
  cwd: string;
  state: 'ready' | 'running' | 'expired';
  createdAt: number;
};

export type PreparedInput = {
  message: LarkInput;
  replyTarget: ReplyTarget;
};

export type RoutedResult = {
  targetSessionId: number | null;
} & (
  | { kind: 'current'; text: string }
  | { kind: 'new'; text?: string; projectName: string }
  | { kind: 'list_sessions'; sessions: SessionSummary[] }
  | { kind: 'select_session'; sessionId: number }
  | { kind: 'ignored'; reason: string }
  | { kind: 'rejected'; reason: string }
);

export type SessionSummary = {
  id: number;
  projectName: string;
  cwd: string;
  state: Session['state'];
  current: boolean;
};

export type RoutedEvent = RoutedResult & {
  seq: number;
  replyTarget: ReplyTarget;
};

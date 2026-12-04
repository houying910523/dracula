import type { ReplyTarget } from './message-router';

export type SessionKey = {
  openId: string;
  chatId: string;
  messageId: string | null;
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

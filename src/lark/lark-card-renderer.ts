import type { RunState } from '../task/task-runner';

export type RunView = {
  runId: number;
  sessionId: number;
  project: string;
  cwd: string;
  state: string;
  summary: string;
  progress: Array<{ itemId: string; text: string; state: string }>;
  pendingRequests: Array<{ id: number; text: string; commands: string[] }>;
  result?: string;
  error?: string;
};

export type RunSnapshot = {
  readonly runId: number;
  readonly sessionId: number;
  readonly project: string;
  readonly cwd: string;
  readonly state: RunState;
  readonly summary: string;
  readonly progress: readonly Readonly<RunView['progress'][number]>[];
  readonly requests: readonly {
    readonly id: number;
    readonly method: string;
    readonly blocking: boolean;
    readonly state: 'pending' | 'responding' | 'sent' | 'resolved' | 'expired' | 'uncertain';
    readonly payload: unknown;
  }[];
  readonly finalText?: string;
  readonly errorText?: string;
};

export type ReplyView = {
  title: string;
  text: string;
};

// 卡片布局与 Card 2.0 结构校验留待渲染实现。
export type CardJson = Readonly<Record<string, unknown>>;

export function buildRunView(snapshot: RunSnapshot): RunView {
  throw new Error('buildRunView is not implemented');
}

export function renderRun(view: RunView): CardJson[] {
  throw new Error('renderRun is not implemented');
}

export function renderReply(view: ReplyView): CardJson[] {
  return [
    {
      config: { wide_screen_mode: true },
      elements: [{ tag: 'markdown', content: view.text }],
      header: { title: { tag: 'plain_text', content: view.title } },
    },
  ];
}

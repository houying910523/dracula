import { codexNotificationSchema } from '../codex/schema';

/** One line in the collapsed process panel of the progress card. */
export type ProgressEntry =
  | { kind: 'message'; text: string }
  | { kind: 'reasoning'; text: string }
  | { kind: 'tool'; id: string; label: string; status: string | null; detail: string | null }
  | { kind: 'fileChange'; id: string; paths: string[]; status: string | null }
  | { kind: 'plan'; text: string }
  | { kind: 'notice'; level: 'info' | 'error'; text: string };

export type ProgressState = 'running' | 'completed' | 'failed' | 'stopped';

export type ProgressModel = {
  state: ProgressState;
  startedAt: number;
  endedAt: number | null;
  entries: ProgressEntry[];
  error: string | null;
};

const MAX_ENTRIES = 60;
const MAX_DETAIL_LINES = 15;
const MAX_DETAIL_CHARS = 1500;

export function newProgressModel(now: number): ProgressModel {
  return { state: 'running', startedAt: now, endedAt: null, entries: [], error: null };
}

/** Folds one Codex notification into the model; item/started and item/completed of one item merge. */
export function applyNotification(
  model: ProgressModel,
  method: string,
  params: unknown,
): ProgressModel {
  const parsed = codexNotificationSchema.safeParse({ method, params });
  if (!parsed.success || !validParams(parsed.data.method, parsed.data.params)) {
    return append(model, { kind: 'notice', level: 'error', text: `通知格式无效：${method}` });
  }
  const data = parsed.data;
  switch (data.method) {
    case 'turn/started':
      return model;
    case 'turn/plan/updated':
      return append(model, { kind: 'plan', text: planText(data.params) });
    case 'item/started':
      return applyItem(model, data.params, false);
    case 'item/completed':
      return applyItem(model, data.params, true);
    case 'serverRequest/resolved':
    case 'thread/status/changed':
      // Codex lifecycle bookkeeping; the request card itself shows the outcome.
      return model;
    case 'error':
      return append(model, {
        kind: 'notice',
        level: 'error',
        text: `${data.params.error?.message ?? ''}${data.params.willRetry ? '（将自动重试）' : ''}`,
      });
    default:
      return model;
  }
}

export function finishProgress(
  model: ProgressModel,
  state: Exclude<ProgressState, 'running'>,
  error: string | null,
  now: number,
): ProgressModel {
  return { ...model, state, error, endedAt: now };
}

export function appendProgressNotice(model: ProgressModel, text: string): ProgressModel {
  return append(model, { kind: 'notice', level: 'info', text });
}

function applyItem(model: ProgressModel, params: Record<string, unknown>, completed: boolean) {
  const item = params.item as Record<string, unknown>;
  const itemType = String(item.type ?? '');
  const id = typeof item.id === 'string' ? item.id : '';
  switch (itemType) {
    case 'agentMessage':
      return completed && typeof item.text === 'string' && item.text.length > 0
        ? append(model, { kind: 'message', text: item.text })
        : model;
    case 'userMessage':
    case 'hookPrompt':
      // The user's own input echoed back as an item.
      return model;
    case 'reasoning': {
      const summary = Array.isArray(item.summary) ? item.summary.filter(isString).join('\n') : '';
      return completed && summary.length > 0
        ? append(model, { kind: 'reasoning', text: summary })
        : model;
    }
    case 'plan':
      return completed && typeof item.text === 'string'
        ? append(model, { kind: 'plan', text: item.text })
        : model;
    case 'commandExecution':
      return upsert(model, {
        kind: 'tool',
        id,
        label: `命令 ${String(item.command ?? '')}`.trim(),
        status: completed ? optionalString(item.status) : 'inProgress',
        detail: completed ? clipDetail(String(item.aggregatedOutput ?? '')) : null,
      });
    case 'mcpToolCall':
      return upsert(model, {
        kind: 'tool',
        id,
        label: `MCP ${String(item.server ?? '')}.${String(item.tool ?? '')}`,
        status: completed ? optionalString(item.status) : 'inProgress',
        detail: completed
          ? optionalString((item.error as { message?: unknown } | null)?.message)
          : null,
      });
    case 'dynamicToolCall':
      return upsert(model, {
        kind: 'tool',
        id,
        label: `工具 ${String(item.tool ?? '')}`,
        status: completed ? optionalString(item.status) : 'inProgress',
        detail: null,
      });
    case 'fileChange': {
      const changes = Array.isArray(item.changes) ? item.changes : [];
      return upsert(model, {
        kind: 'fileChange',
        id,
        paths: changes
          .map((change) => optionalString((change as { path?: unknown }).path))
          .filter((path): path is string => path !== null),
        status: completed ? optionalString(item.status) : 'inProgress',
      });
    }
    default:
      return completed
        ? append(model, { kind: 'notice', level: 'info', text: `${itemType} 已完成。` })
        : model;
  }
}

function append(model: ProgressModel, entry: ProgressEntry): ProgressModel {
  return { ...model, entries: [...model.entries, entry].slice(-MAX_ENTRIES) };
}

/** Started and completed of one item share an id, so the line is updated instead of duplicated. */
function upsert(
  model: ProgressModel,
  entry: Extract<ProgressEntry, { kind: 'tool' | 'fileChange' }>,
): ProgressModel {
  const index = model.entries.findIndex(
    (existing) =>
      (existing.kind === 'tool' || existing.kind === 'fileChange') && existing.id === entry.id,
  );
  if (index < 0) {
    return append(model, entry);
  }
  const entries = [...model.entries];
  entries[index] = entry;
  return { ...model, entries };
}

function planText(params: Record<string, unknown>): string {
  const explanation = optionalString(params.explanation);
  const steps = Array.isArray(params.plan)
    ? params.plan
        .filter(isRecord)
        .map((step) => {
          const status = optionalString(step.status);
          return `- ${String(step.step ?? '')}${status ? `（${status}）` : ''}`;
        })
        .join('\n')
    : '';
  return [explanation, steps].filter((part) => part !== null && part.length > 0).join('\n');
}

function clipDetail(text: string): string | null {
  if (text.length === 0) {
    return null;
  }
  const lines = text.split('\n');
  let clipped = lines.slice(0, MAX_DETAIL_LINES).join('\n');
  if (clipped.length > MAX_DETAIL_CHARS) {
    clipped = `${clipped.slice(0, MAX_DETAIL_CHARS)}…`;
  }
  return lines.length > MAX_DETAIL_LINES ? `${clipped}\n…（输出已截断）` : clipped;
}

function validParams(method: string, params: Record<string, unknown>): boolean {
  if (method === 'item/completed' || method === 'item/started') {
    return isRecord(params.item) && typeof params.item.type === 'string';
  }
  if (method === 'turn/plan/updated') {
    return Array.isArray(params.plan);
  }
  if (method === 'serverRequest/resolved') {
    return params.requestId !== undefined;
  }
  if (method === 'error') {
    return isRecord(params.error) && typeof params.error.message === 'string';
  }
  if (method === 'thread/status/changed') {
    return isRecord(params.status);
  }
  return true;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isString(value: unknown): value is string {
  return typeof value === 'string';
}

function optionalString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

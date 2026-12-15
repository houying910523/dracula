import type { SessionSummary } from '../session/types';
import type { ProgressEntry, ProgressModel } from '../task/progress-model';

/** Semantic header layouts; color + optional attention tag, independent of the title. */
type Layout = 'progress' | 'result' | 'risk' | 'blocked' | 'neutral';
const LAYOUTS: Record<Layout, { template: string; tag?: string; tagColor?: string }> = {
  progress: { template: 'blue' },
  result: { template: 'green' },
  risk: { template: 'orange', tag: '需要你', tagColor: 'red' },
  blocked: { template: 'red', tag: '需要你', tagColor: 'red' },
  neutral: { template: 'grey' },
};

export type Card = {
  schema: '2.0';
  config: {
    update_multi: boolean;
  };
  header: {
    title: {
      tag: 'plain_text';
      content: string;
    };
    template: string;
    text_tag_list?: Array<{
      tag: 'text_tag';
      color: string;
      text: { tag: 'plain_text'; content: string };
    }>;
  };
  body: {
    direction: 'vertical';
    elements: object[];
  };
};

function card(input: { title: string; layout?: Layout; elements?: object[] }): Card {
  const layout = LAYOUTS[input.layout ?? 'progress'];
  return {
    schema: '2.0',
    config: {
      update_multi: true,
    },
    header: {
      title: {
        tag: 'plain_text',
        content: input.title,
      },
      template: layout.template,
      ...(layout.tag
        ? {
            text_tag_list: [
              {
                tag: 'text_tag',
                color: layout.tagColor!,
                text: { tag: 'plain_text', content: layout.tag },
              },
            ],
          }
        : {}),
    },
    body: {
      direction: 'vertical',
      elements: input.elements ?? [],
    },
  };
}

export type ReplyView = {
  title: string;
  text: string;
};

export type TaskRequestView = {
  sessionId: number;
  requestId: string | number;
  method: string;
  kind: 'approval' | 'answer';
  params: unknown;
};

export type RequestOutcome = {
  kind: 'approved' | 'denied' | 'answered' | 'expired';
  by?: string | null;
};

export type Icon = {
  tag: 'standard_icon';
  token: string;
  color: string;
};

function markdown(content: string, icon?: Icon): object {
  return {
    tag: 'markdown',
    content,
    ...(icon ? { icon } : {}),
  };
}

function divider(): object {
  return { tag: 'hr' };
}

function actions(items: object[]): object {
  return {
    tag: 'action',
    actions: items,
  };
}

function button(
  label: string,
  value: Record<string, unknown>,
  type?: 'primary' | 'danger',
  disabled = false,
): object {
  return {
    tag: 'button',
    text: {
      tag: 'plain_text',
      content: label,
    },
    value,
    type,
    disabled,
  };
}

export function renderText({ title, text }: { title: string; text: string }): Card[] {
  return [
    card({
      title: title,
      elements: [{ tag: 'markdown', content: text }],
    }),
  ];
}

export function renderSessionList(sessions: SessionSummary[], pageNo: number, pageSize: number) {
  const start = (pageNo - 1) * pageSize;
  const pageItems = sessions.slice(start, start + pageSize);
  const maxPage = Math.max(1, Math.ceil(sessions.length / pageSize));

  const renderSessionSummary: (session: SessionSummary) => string = (session) => {
    return [
      `ID: ${session.id}`,
      `项目: **${session.projectName}**`,
      `workspace: ${session.cwd ?? '-'}`,
      `当前会话: ${session.current ? '是' : '否'}`,
    ].join('\n');
  };

  return card({
    title: '选择一个 Codex 会话',
    elements: [
      markdown(`找到 **${sessions.length}** 个会话，按最近活跃时间倒序展示。`),
      ...pageItems.flatMap((session) => {
        const icon: Icon | undefined = session.current
          ? {
              tag: 'standard_icon',
              token: 'collection_outlined',
              color: 'orange',
            }
          : undefined;
        return [markdown(renderSessionSummary(session), icon), divider()];
      }),
      actions([
        button(
          '上一页',
          {
            action: 'sessions',
            pageNo: Math.max(1, pageNo - 1),
          },
          undefined,
          pageNo === 1,
        ),
        button(
          '下一页',
          {
            action: 'sessions',
            pageNo: Math.min(maxPage, pageNo + 1),
          },
          undefined,
          pageNo >= maxPage,
        ),
      ]),
    ],
  });
}

export function renderTaskRequest(input: TaskRequestView, outcome?: RequestOutcome): Card {
  const title = requestTitle(input);
  const details = [requestDetail(input.method, input.params)].filter((detail) => detail !== null);
  const elements = [
    markdown([`Request ID: **${String(input.requestId)}**`, ...details].join('\n')),
  ];
  if (outcome !== undefined) {
    const verb = {
      approved: '批准',
      denied: '拒绝',
      answered: '回答',
      expired: '过期',
    }[outcome.kind];
    const operator =
      outcome.by === undefined || outcome.by === null ? '' : `<at id=${outcome.by}></at> `;
    elements.push(
      markdown(outcome.kind === 'expired' ? '请求已过期，未处理。' : `已由 ${operator}${verb}。`),
    );
    return card({
      title,
      layout: outcome.kind === 'approved' || outcome.kind === 'answered' ? 'result' : 'neutral',
      elements,
    });
  }

  if (input.kind === 'approval') {
    elements.push(
      actions([
        button('批准', {
          action: 'task_request',
          sessionId: input.sessionId,
          requestId: input.requestId,
          decision: 'approve',
        }),
        button('拒绝', {
          action: 'task_request',
          sessionId: input.sessionId,
          requestId: input.requestId,
          decision: 'deny',
        }),
      ]),
    );
    return card({
      title,
      layout: 'risk',
      elements,
    });
  }

  const questions = taskQuestions(input);
  if (questions.length === 0) {
    elements.push(markdown(`回复格式：\`/answer ${String(input.requestId)} <questionId> <答案>\``));
    return card({ title, layout: 'risk', elements });
  }

  const formFields: object[] = [];
  for (const question of questions) {
    const prompt = markdown(
      [
        `Question ID: **${question.id}**`,
        `**${question.header}**`,
        question.question,
        ...(question.isSecret ? ['此问题为敏感问题，答案不会回显。'] : []),
      ].join('\n'),
    );
    if (question.options === null || question.options.length === 0) {
      formFields.push(prompt, {
        tag: 'input',
        name: question.id,
        input_type: 'multiline_text',
        width: 'fill',
        required: true,
        max_length: 1000,
        placeholder: { tag: 'plain_text', content: '请输入回答' },
      });
      continue;
    }
    elements.push(
      prompt,
      markdown(
        question.options.map((option) => `- **${option.label}**：${option.description}`).join('\n'),
      ),
    );
    elements.push(
      actions(
        question.options.map((option) =>
          button(option.label, {
            action: 'task_answer',
            sessionId: input.sessionId,
            requestId: input.requestId,
            questionId: question.id,
            answer: option.label,
          }),
        ),
      ),
    );
  }
  if (formFields.length > 0) {
    formFields.push({
      tag: 'button',
      name: `submit-${String(input.requestId)}`,
      type: 'primary',
      form_action_type: 'submit',
      text: { tag: 'plain_text', content: '提交回答' },
      behaviors: [
        {
          type: 'callback',
          value: {
            action: 'task_answer',
            sessionId: input.sessionId,
            requestId: input.requestId,
          },
        },
      ],
    });
    elements.push(
      { tag: 'form', name: `answer-${String(input.requestId)}`, elements: formFields },
      {
        tag: 'markdown',
        content: `也可回复：\`/answer ${String(input.requestId)} <questionId>=<答案>\``,
        text_size: 'notation',
      },
    );
  }
  return card({ title, layout: 'risk', elements });
}

function requestTitle(input: TaskRequestView): string {
  if (input.kind === 'answer') {
    return 'Codex 问答请求';
  }
  if (input.method === 'item/commandExecution/requestApproval') {
    return 'Codex 命令审批';
  }
  if (input.method === 'item/fileChange/requestApproval') {
    return 'Codex 文件变更审批';
  }
  return 'Codex 审批请求';
}

const NARRATION_PREVIEW_CHARS = 600;

/**
 * One card per turn: status line, the model's latest narration (full answer once
 * terminal), the error, then every step collapsed into a process panel.
 */
export function renderTaskProgress(model: ProgressModel, now = Date.now()): Card {
  const title = {
    running: '任务进行中',
    completed: '任务完成',
    failed: '任务失败',
    stopped: '任务已停止',
  }[model.state];
  const layout = {
    running: 'progress',
    completed: 'result',
    failed: 'blocked',
    stopped: 'neutral',
  }[model.state] as Layout;
  const seconds = (((model.endedAt ?? now) - model.startedAt) / 1000).toFixed(1);
  const status = {
    running: '💭 **进行中**',
    completed: '✅ **已完成**',
    failed: '❌ **执行失败**',
    stopped: '⏹ **已停止**',
  }[model.state];
  const answerIndex = model.entries.map((entry) => entry.kind).lastIndexOf('message');
  const answer = answerIndex >= 0 ? model.entries[answerIndex] : undefined;
  const narration = answer?.kind === 'message' ? answer : undefined;
  const toolCount = model.entries.filter((entry) => entry.kind === 'tool').length;
  const elements: object[] = [markdown(`${status} · ${seconds}s`)];
  if (narration !== undefined) {
    elements.push(
      markdown(
        model.state === 'running' ? clip(narration.text, NARRATION_PREVIEW_CHARS) : narration.text,
      ),
    );
  } else if (model.state === 'running') {
    elements.push(markdown('<font color="grey">等待 Codex 输出…</font>'));
  }
  if (model.state === 'failed' && model.error !== null) {
    elements.push(markdown(`⚠️ **错误**：${model.error}`));
  }
  // The answer is already shown above; keep only earlier narration in the process panel.
  const processEntries = model.entries.filter((_, index) => index !== answerIndex);
  if (processEntries.length > 0) {
    elements.push(processPanel(processEntries, toolCount));
  }
  return card({
    title,
    layout,
    elements,
  });
}

function processPanel(entries: ProgressEntry[], toolCount: number): object {
  const label = toolCount > 0 ? `📋 执行过程（${toolCount} 次工具调用）` : '📋 执行过程';
  return {
    tag: 'collapsible_panel',
    expanded: false,
    background_color: 'grey-50',
    border: { color: 'grey-50', corner_radius: '8px' },
    header: {
      title: { tag: 'plain_text', content: label },
      background_color: 'grey-50',
      padding: '10px 12px 10px 12px',
    },
    elements: [
      {
        tag: 'markdown',
        text_size: 'notation',
        content: entries.map(processLine).join('\n'),
      },
    ],
  };
}

function processLine(entry: ProgressEntry): string {
  switch (entry.kind) {
    case 'message':
      return `💬 ${clip(entry.text, 300)}`;
    case 'reasoning':
      return entry.text.length > 0 ? `💭 ${clip(entry.text, 300)}` : '💭 （思考）';
    case 'tool':
      return [`🔧 ${entry.label}${entry.status ? ` · ${entry.status}` : ''}`, entry.detail]
        .filter((part) => part !== null)
        .join('\n');
    case 'fileChange':
      return `📝 变更文件：${entry.paths.join(', ') || '-'}${entry.status ? ` · ${entry.status}` : ''}`;
    case 'plan':
      return `📋 计划更新\n${entry.text}`;
    case 'notice':
      return `${entry.level === 'error' ? '⚠️' : 'ℹ️'} ${entry.text}`;
  }
}

function clip(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

function requestDetail(method: string, params: unknown): string | null {
  if (!isRecord(params)) {
    return '暂无请求详情';
  }
  if (method === 'item/commandExecution/requestApproval') {
    const command = textValue(params.command);
    const cwd = textValue(params.cwd);
    const reason = textValue(params.reason);
    return detailLines([
      command !== undefined ? `命令：\`${command}\`` : undefined,
      cwd !== undefined ? `目录：${cwd}` : undefined,
      reason !== undefined ? `原因：${reason}` : undefined,
    ]);
  }
  if (method === 'item/fileChange/requestApproval') {
    const reason = textValue(params.reason);
    const grantRoot = textValue(params.grantRoot);
    return detailLines([
      reason !== undefined ? `原因：${reason}` : undefined,
      grantRoot !== undefined ? `授权目录：${grantRoot}` : undefined,
    ]);
  }
  if (method === 'item/permissions/requestApproval') {
    return textValue(params.reason) ?? '权限审批';
  }
  if (method === 'mcpServer/elicitation/request') {
    return (
      firstText(params.message, params.title, params.description, params.challenge) ??
      '暂无请求详情'
    );
  }
  return '暂无请求详情';
}

function textValue(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function firstText(...values: unknown[]): string | undefined {
  return values.map(textValue).find((value) => value !== undefined);
}

function detailLines(lines: Array<string | undefined>): string {
  return lines.filter((line) => line !== undefined).join('\n') || '暂无请求详情';
}

function taskQuestions(input: TaskRequestView): Array<{
  id: string;
  header: string;
  question: string;
  isSecret: boolean;
  options: Array<{ label: string; description: string }> | null;
}> {
  if (!isRecord(input.params)) {
    return [];
  }
  if (!Array.isArray(input.params.questions)) {
    if (input.method !== 'mcpServer/elicitation/request') {
      return [];
    }
    return elicitationQuestions(input.params);
  }
  return input.params.questions.filter(isTaskQuestion).map((question) => ({
    id: question.id,
    header: question.header,
    question: question.question,
    isSecret: question.isSecret === true,
    options: Array.isArray(question.options)
      ? question.options.filter(isTaskOption).map((option) => ({
          label: option.label,
          description: option.description,
        }))
      : null,
  }));
}

function elicitationQuestions(params: Record<string, unknown>): Array<{
  id: string;
  header: string;
  question: string;
  isSecret: boolean;
  options: Array<{ label: string; description: string }> | null;
}> {
  const message = firstText(params.message, params.title) ?? '请输入回答';
  const fields = elicitationFields(params);
  return fields.map((field) => ({
    id: field,
    header: 'MCP 问答',
    question: `${message}\n请输入 \`${field}\`。`,
    isSecret: false,
    options: null,
  }));
}

function elicitationFields(params: Record<string, unknown>): string[] {
  if (!isRecord(params.requestedSchema)) {
    return ['response'];
  }
  const required = Array.isArray(params.requestedSchema.required)
    ? params.requestedSchema.required.filter((field): field is string => typeof field === 'string')
    : [];
  if (required.length > 0) {
    return required;
  }
  if (isRecord(params.requestedSchema.properties)) {
    const properties = Object.keys(params.requestedSchema.properties);
    if (properties.length > 0) {
      return properties;
    }
  }
  return ['response'];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isTaskQuestion(value: unknown): value is {
  id: string;
  header: string;
  question: string;
  isSecret?: unknown;
  options?: unknown;
} {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.header === 'string' &&
    typeof value.question === 'string'
  );
}

function isTaskOption(value: unknown): value is { label: string; description: string } {
  return (
    isRecord(value) && typeof value.label === 'string' && typeof value.description === 'string'
  );
}

import type { SessionSummary } from '../session/types';

const PRIMARY = 'blue';
const SUCCESS = 'green';
const DANGER = 'red';
const NEUTRAL = 'wathet';

export type Card = {
  config: {
    update_multi: boolean;
    width_mode: 'default';
    wide_screen_mode: true;
  };
  i18n_header: {
    zh_cn: {
      title: {
        tag: 'plain_text';
        content: string;
      };
      template: string;
    };
  };
  i18n_elements: {
    zh_cn: object[];
  };
};

function card(input: { title: string; template?: string; elements?: object[] }): Card {
  return {
    config: {
      update_multi: true,
      width_mode: 'default',
      wide_screen_mode: true,
    },
    i18n_header: {
      zh_cn: {
        title: {
          tag: 'plain_text',
          content: input.title,
        },
        template: input.template ?? PRIMARY,
      },
    },
    i18n_elements: {
      zh_cn: input.elements ?? [],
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
    template: PRIMARY,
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

export function renderTaskRequest(input: TaskRequestView): Card {
  const title = requestTitle(input);
  const details = [requestDetail(input.method, input.params)].filter((detail) => detail !== null);
  const elements = [
    markdown([`Request ID: **${String(input.requestId)}**`, ...details].join('\n')),
  ];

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
      template: DANGER,
      elements,
    });
  }

  const questions = taskQuestions(input);
  if (questions.length === 0) {
    elements.push(markdown(`回复格式：\`/answer ${String(input.requestId)} <questionId> <答案>\``));
    return card({ title, template: SUCCESS, elements });
  }

  const textQuestions: Array<{
    id: string;
  }> = [];
  for (const question of questions) {
    elements.push(
      markdown(
        [
          `Question ID: **${question.id}**`,
          `**${question.header}**`,
          question.question,
          ...(question.isSecret ? ['此问题为敏感问题，答案不会回显。'] : []),
        ].join('\n'),
      ),
    );
    if (question.options === null || question.options.length === 0) {
      textQuestions.push(question);
      continue;
    }
    elements.push(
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
  if (textQuestions.length > 0) {
    const fields = textQuestions.map((question) => `${question.id}=<值>`).join(' ');
    elements.push(markdown(`回复格式：\`/answer ${String(input.requestId)} ${fields}\``));
  }
  return card({ title, template: SUCCESS, elements });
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

export function renderTaskNotification(input: {
  method: string;
  title: string;
  body: string;
}): Card {
  return card({
    title: input.title,
    template: NEUTRAL,
    elements: [markdown(input.body.length > 0 ? input.body : '暂无可展示正文')],
  });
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

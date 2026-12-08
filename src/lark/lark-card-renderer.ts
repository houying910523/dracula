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

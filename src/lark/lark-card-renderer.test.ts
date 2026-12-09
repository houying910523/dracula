import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderTaskNotification, renderTaskRequest } from './lark-card-renderer';

void test('task notification renderer shows title and body', () => {
  const card = renderTaskNotification({
    method: 'item/completed',
    title: '任务进展',
    body: '任务结果正文',
  });

  assert.equal(card.i18n_header.zh_cn.title.content, '任务进展');
  assert.ok(JSON.stringify(card).includes('任务结果正文'));
});

void test('task notification renderer uses an explicit empty-body placeholder', () => {
  const card = renderTaskNotification({
    method: 'item/completed',
    title: '任务进展',
    body: '',
  });

  assert.ok(JSON.stringify(card).includes('暂无可展示正文'));
});

void test('task request renderer shows option descriptions above buttons', () => {
  const card = renderTaskRequest({
    sessionId: 1,
    requestId: 'request-1',
    method: 'item/tool/requestUserInput',
    kind: 'answer',
    params: {
      questions: [
        {
          id: 'question-1',
          header: '选择',
          question: '请选择一个选项',
          isOther: false,
          isSecret: false,
          options: [{ label: '选项 A', description: '第一个选项说明' }],
        },
      ],
    },
  });

  assert.ok(JSON.stringify(card).includes('第一个选项说明'));
});

void test('mcp elicitation renderer shows every required field', () => {
  const card = renderTaskRequest({
    sessionId: 1,
    requestId: 'request-1',
    method: 'mcpServer/elicitation/request',
    kind: 'answer',
    params: {
      message: '请填写天气信息',
      requestedSchema: {
        type: 'object',
        properties: {
          city: { type: 'string' },
          unit: { type: 'string' },
        },
        required: ['city', 'unit'],
      },
    },
  });
  const rendered = JSON.stringify(card);

  assert.ok(rendered.includes('city'));
  assert.ok(rendered.includes('unit'));
  assert.ok(rendered.includes('city=<值> unit=<值>'));
});

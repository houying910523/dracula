import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ProgressModel } from '../task/progress-model';
import { renderTaskProgress, renderTaskRequest } from './lark-card-renderer';

function model(overrides: Partial<ProgressModel> = {}): ProgressModel {
  return {
    state: 'running',
    startedAt: 1000,
    endedAt: null,
    entries: [],
    error: null,
    ...overrides,
  };
}

void test('progress card reflects the turn state in its header layout', () => {
  const running = renderTaskProgress(model(), 2500);
  assert.equal(running.header.title.content, '任务进行中');
  assert.equal(running.header.template, 'blue');
  assert.equal(running.header.text_tag_list, undefined);
  const runningBody = JSON.stringify(running.body.elements);
  assert.ok(runningBody.includes('💭 **进行中** · 1.5s'));
  assert.ok(runningBody.includes('等待 Codex 输出…'));
  assert.ok(!runningBody.includes('collapsible_panel'));

  const failed = renderTaskProgress(
    model({
      state: 'failed',
      endedAt: 4000,
      error: 'boom',
      entries: [
        { kind: 'message', text: '第一段' },
        { kind: 'message', text: '最终回答' },
        { kind: 'tool', id: 'item-1', label: '命令 npm test', status: 'failed', detail: 'err' },
      ],
    }),
    4000,
  );
  assert.equal(failed.header.template, 'red');
  assert.equal(failed.header.text_tag_list?.[0]?.text.content, '需要你');
  const failedBody = JSON.stringify(failed.body.elements);
  assert.ok(failedBody.includes('❌ **执行失败** · 3.0s'));
  assert.ok(failedBody.includes('⚠️ **错误**：boom'));
  assert.ok(failedBody.includes('最终回答'));
  assert.ok(failedBody.includes('📋 执行过程（1 次工具调用）'));
  assert.ok(failedBody.includes('"expanded":false'));
  assert.ok(failedBody.includes('🔧 命令 npm test · failed\\nerr'));
  assert.ok(failedBody.includes('💬 第一段'));
  assert.ok(!failedBody.includes('💬 最终回答'));

  const empty = renderTaskProgress(model(), 1000);
  assert.ok(JSON.stringify(empty).includes('等待 Codex 输出…'));
});

void test('pending approval is a risk card with approve and deny buttons', () => {
  const card = renderTaskRequest({
    sessionId: 1,
    requestId: 'request-1',
    method: 'item/commandExecution/requestApproval',
    kind: 'approval',
    params: { command: 'rm -rf /tmp/x' },
  });

  assert.equal(card.header.template, 'orange');
  assert.equal(card.header.text_tag_list?.[0]?.text.content, '需要你');
  const buttons = JSON.stringify(card.body.elements);
  assert.ok(buttons.includes('"decision":"approve"'));
  assert.ok(buttons.includes('"decision":"deny"'));
});

void test('resolved request freezes into a card without buttons', () => {
  const card = renderTaskRequest(
    {
      sessionId: 1,
      requestId: 'request-1',
      method: 'item/commandExecution/requestApproval',
      kind: 'approval',
      params: { command: 'ls' },
    },
    { kind: 'approved', by: 'ou_approver' },
  );
  const rendered = JSON.stringify(card);

  assert.equal(card.header.template, 'green');
  assert.ok(rendered.includes('<at id=ou_approver></at> 批准'));
  assert.ok(!rendered.includes('"tag":"button"'));
  assert.ok(!rendered.includes('"tag":"form"'));
});

void test('text questions render as a form whose submit carries the request ids', () => {
  const card = renderTaskRequest({
    sessionId: 7,
    requestId: 42,
    method: 'item/tool/requestUserInput',
    kind: 'answer',
    params: {
      questions: [
        {
          id: 'city',
          header: '城市',
          question: '哪个城市？',
          isOther: false,
          isSecret: false,
          options: null,
        },
      ],
    },
  });
  const form = card.body.elements.find((element) => (element as { tag: string }).tag === 'form');
  const fields = (form as { elements: Array<Record<string, unknown>> }).elements;
  const input = fields.find((field) => field.tag === 'input');
  const submit = fields.find((field) => field.tag === 'button');

  assert.equal(input?.name, 'city');
  assert.equal(submit?.form_action_type, 'submit');
  assert.deepEqual((submit?.behaviors as Array<{ value: unknown }>)[0]?.value, {
    action: 'task_answer',
    sessionId: 7,
    requestId: 42,
  });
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
  const names = (card.body.elements as Array<Record<string, unknown>>)
    .filter((element) => element.tag === 'form')
    .flatMap((form) =>
      (form.elements as Array<Record<string, unknown>>).map((field) => field.name),
    );

  assert.ok(names.includes('city'));
  assert.ok(names.includes('unit'));
});

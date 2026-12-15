import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyNotification, finishProgress, newProgressModel } from './progress-model';

const base = { threadId: 'thread-1', turnId: 'turn-1' };

void test('a tool item is one entry updated from started to completed', () => {
  let model = newProgressModel(0);
  model = applyNotification(model, 'item/started', {
    ...base,
    item: { type: 'commandExecution', id: 'item-1', command: 'npm test' },
  });
  model = applyNotification(model, 'item/completed', {
    ...base,
    item: {
      type: 'commandExecution',
      id: 'item-1',
      command: 'npm test',
      status: 'completed',
      aggregatedOutput: 'ok',
    },
  });

  assert.deepEqual(model.entries, [
    { kind: 'tool', id: 'item-1', label: '命令 npm test', status: 'completed', detail: 'ok' },
  ]);
});

void test('agent messages only count once completed and keep their order', () => {
  let model = newProgressModel(0);
  model = applyNotification(model, 'item/started', {
    ...base,
    item: { type: 'agentMessage', id: 'item-1', text: '' },
  });
  model = applyNotification(model, 'item/completed', {
    ...base,
    item: { type: 'agentMessage', id: 'item-1', text: '第一段' },
  });
  model = applyNotification(model, 'item/completed', {
    ...base,
    item: { type: 'reasoning', id: 'item-2', summary: ['想一想'] },
  });
  model = applyNotification(model, 'item/completed', {
    ...base,
    item: { type: 'agentMessage', id: 'item-3', text: '最终回答' },
  });

  assert.deepEqual(model.entries, [
    { kind: 'message', text: '第一段' },
    { kind: 'reasoning', text: '想一想' },
    { kind: 'message', text: '最终回答' },
  ]);
});

void test('plan updates and errors become process notices', () => {
  let model = applyNotification(newProgressModel(0), 'turn/plan/updated', {
    ...base,
    explanation: '先做 A',
    plan: [{ step: '实现 A', status: 'in_progress' }],
  });
  model = applyNotification(model, 'error', {
    ...base,
    error: { message: '服务不可用' },
    willRetry: true,
  });
  model = applyNotification(model, 'item/completed', { ...base });

  assert.deepEqual(model.entries, [
    { kind: 'plan', text: '先做 A\n- 实现 A（in_progress）' },
    { kind: 'notice', level: 'error', text: '服务不可用（将自动重试）' },
    { kind: 'notice', level: 'error', text: '通知格式无效：item/completed' },
  ]);
});

void test('long command output is clipped and marked as truncated', () => {
  const model = applyNotification(newProgressModel(0), 'item/completed', {
    ...base,
    item: {
      type: 'commandExecution',
      id: 'item-1',
      command: 'yes',
      status: 'completed',
      aggregatedOutput: Array.from({ length: 40 }, (_, index) => `line ${index}`).join('\n'),
    },
  });
  const detail = (model.entries[0] as { detail: string }).detail;

  assert.ok(detail.endsWith('…（输出已截断）'));
  assert.ok(!detail.includes('line 15\n'));
});

void test('finishProgress records the terminal state and end time', () => {
  const model = finishProgress(newProgressModel(10), 'stopped', null, 35);

  assert.deepEqual(model, {
    state: 'stopped',
    startedAt: 10,
    endedAt: 35,
    entries: [],
    error: null,
  });
});

void test('lifecycle bookkeeping, echoed user input and empty reasoning add nothing', () => {
  let model = newProgressModel(0);
  model = applyNotification(model, 'thread/status/changed', {
    ...base,
    status: { type: 'active', activeFlags: [] },
  });
  model = applyNotification(model, 'serverRequest/resolved', { ...base, requestId: 7 });
  model = applyNotification(model, 'item/completed', {
    ...base,
    item: { type: 'userMessage', id: 'u1', content: [] },
  });
  model = applyNotification(model, 'item/completed', {
    ...base,
    item: { type: 'reasoning', id: 'r1', summary: [] },
  });

  assert.deepEqual(model.entries, []);
});

import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { buildTaskStatus, hasUnwrittenCode } from '../src/task-status.js';

test('a reply with a code block and no file write counts as unwritten code', () => {
  assert.equal(hasUnwrittenCode('这是文件：\n```ts\nconst a = 1;\n```', 0), true);
  assert.equal(hasUnwrittenCode('这是文件：\n```ts\nconst a = 1;\n```', 1), false);
  assert.equal(hasUnwrittenCode('已完成，没有代码', 0), false);
});

test('an incomplete run can show its own reason on the 未完成 line', () => {
  const status = buildTaskStatus({ execution: 'incomplete', unfinished: '代码未写入工作区' });
  assert.equal(status.summary[1], '未完成：代码未写入工作区');
});

test('completed reply without cmd verification never claims it is verified', () => {
  const status = buildTaskStatus({ execution: 'completed' });
  assert.equal(status.execution, 'completed');
  assert.equal(status.verification, 'not_run');
  assert.deepEqual(status.summary, ['已完成：回复已生成', '未完成：无', '已验证：无', '未验证：未运行验证命令']);
});

test('a failing cmd check keeps the run unverified even though execution completed', () => {
  const status = buildTaskStatus({ execution: 'completed', verified: false, produced: '修改了 2 个文件' });
  assert.equal(status.verification, 'failed');
  assert.equal(status.summary[0], '已完成：修改了 2 个文件');
  assert.equal(status.summary[3], '未验证：cmd: 验证未通过');
});

test('a run with open plan steps is reported as incomplete, not completed', () => {
  const status = buildTaskStatus({ execution: 'incomplete' });
  assert.equal(status.execution, 'incomplete');
  assert.equal(status.summary[1], '未完成：计划未全部完成');
});

test('a cancelled run is reported as unfinished, not completed', () => {
  const status = buildTaskStatus({ execution: 'cancelled' });
  assert.equal(status.summary[0], '已完成：无');
  assert.equal(status.summary[1], '未完成：已取消');
});
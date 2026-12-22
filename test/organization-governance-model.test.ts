import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { runGovernedOrganization } from '../src/organization-governance-model.js';
import type { CompletionGateway } from '../src/model-gateway.js';

const blueprint = { groups: ['team'], decisions: [], members: [{ id: 'root', group: 'team', goal: 'Reconcile fictional exhibit labels' }],
  grants: ['recruit', 'message', 'stop'].map((action) => ({ id: action, holder: 'root', group: 'team', action, delegable: action === 'message' })),
};
const defaults = { blueprint, root: 'root', model: 'fixture', workspace: '.', memberLimit: 5, turnLimit: 20 };

const waitFor = (from: string) => ({ type: 'wait_message', from });
const orgCalls = (...commands: unknown[]) => ({ model: 'fixture', token_id: '', content: '', tool_calls: commands.map((command, i) => ({
  id: `org-${i}`, type: 'function' as const, function: { name: 'organization', arguments: JSON.stringify(command) },
})) });
const idle = { model: 'fixture', token_id: '', content: 'done' };
const recruitReporter = (holder: string) => [
  { type: 'recruit', member: { id: holder, group: 'team', goal: 'Send report' } },
  { type: 'grant', source: 'message', id: `report-${holder}`, holder, scope: { action: 'message', group: 'team', target: 'root' } },
];

test('waiting skips model turns for unrelated messages and resumes the original tool call on the named report', async () => {
  const order: string[] = [];
  const gateway: CompletionGateway = { async complete(_task, request) {
    const messages = request.messages!;
    const { id } = JSON.parse(messages[1]!.content);
    const count = order.filter((member) => member === id).length;
    order.push(id);
    if (id === 'root' && count === 0) return orgCalls(...recruitReporter('other'), ...recruitReporter('checker'), waitFor('checker'));
    if (id === 'other' && count === 0) return orgCalls({ type: 'message', target: 'root', text: 'unrelated' });
    if (id === 'checker' && count === 0) return orgCalls({ type: 'profile' });
    if (id === 'checker' && count === 1) return orgCalls({ type: 'message', target: 'root', text: 'expected report' });
    if (id === 'root' && count === 1) {
      const result = messages.at(-1)!;
      assert.equal(result.tool_call_id, 'org-4');
      assert.deepEqual(JSON.parse(result.content), { ok: true, result: { status: 'received', messages: [{ from: 'checker', text: 'expected report' }] } });
      return orgCalls(waitFor('other'));
    }
    if (id === 'root') assert.match(messages.at(-1)!.content, /unrelated/);
    return idle;
  } };
  const run = await runGovernedOrganization({ ...defaults, gateway, signal: new AbortController().signal, turnLimit: 8 });
  assert.equal(run.status, 'settled', run.error ?? JSON.stringify(run.events));
  assert.deepEqual(order, ['root', 'other', 'checker', 'other', 'checker', 'root', 'checker', 'root']);
  assert.equal(run.waiting, undefined);
});

test('a recruit can report on its first turn and wake the recruiter without a separate grant', async () => {
  const order: string[] = [];
  const gateway: CompletionGateway = { async complete(_task, request) {
    const messages = request.messages!;
    const { id, currentPermissions } = JSON.parse(messages[1]!.content);
    const first = !order.includes(id);
    order.push(id);
    if (id === 'root' && first) return orgCalls({ type: 'recruit', member: { id: 'checker', group: 'team', goal: 'Report the check' },
      replyGrant: { source: 'message', id: 'reply' } }, waitFor('checker'));
    if (id === 'checker' && first) {
      assert.deepEqual(currentPermissions, [{ id: 'reply', action: 'message', group: 'team', target: 'root', delegable: false }]);
      return orgCalls({ type: 'message', target: 'root', text: 'checked' });
    }
    if (id === 'root') assert.deepEqual(JSON.parse(messages.at(-1)!.content), {
      ok: true, result: { status: 'received', messages: [{ from: 'checker', text: 'checked' }] },
    });
    return idle;
  } };
  const run = await runGovernedOrganization({ ...defaults, gateway, signal: new AbortController().signal });
  assert.equal(run.status, 'settled', run.error ?? JSON.stringify(run.events));
  assert.deepEqual(order, ['root', 'checker', 'root', 'checker']);
  assert.deepEqual(run.events.filter(({ status }) => status === 'denied'), []);
});

    test('short collaboration tools keep private evidence isolated and resume the named report call', async () => {
      const rules = { ...blueprint, members: [
        { id: 'root', group: 'team', goal: 'Confirm the active entry' },
        { id: 'checker', group: 'team', goal: 'Return the active entry', context: ['Active: Finch', 'Archived: Lark'] },
        { id: 'unlisted-peer', group: 'team', goal: 'Unrelated work' },
      ], grants: [
        { id: 'assign', holder: 'root', group: 'team', action: 'message', target: 'checker' },
        { id: 'reply', holder: 'checker', group: 'team', action: 'message', target: 'root' },
        { id: 'unlisted-reply', holder: 'unlisted-peer', group: 'team', action: 'message', target: 'root' },
      ] };
      const send = (...actions: [string, unknown][]) => ({ ...idle, tool_calls: actions.map(([name, args], i) => ({
        id: `${name}-${i}`, type: 'function' as const, function: { name, arguments: JSON.stringify(args) },
      })) });
      const run = await runGovernedOrganization({ ...defaults, blueprint: rules, signal: new AbortController().signal, gateway: { async complete(_task, request) {
        const messages = request.messages!;
        const actor = JSON.parse(messages[1]!.content);
        const names = request.tools!.map(({ function: fn }) => fn.name);
        assert.ok(!names.includes('recruit_member') && !names.includes('organization'));
        if (actor.id === 'root' && messages.length === 2) {
          assert.ok(!names.includes('report_result'));
          assert.doesNotMatch(JSON.stringify(messages), /Finch|Lark/);
          assert.doesNotMatch(JSON.stringify([messages, request.tools]), /unlisted-peer/);
          return send(['assign_task', { to: 'checker', task: 'Check the active entry' }], ['wait_for_report', { from: 'checker' }]);
        }
        if (actor.id === 'checker' && messages.length === 2) {
          assert.ok(names.includes('report_result'));
          assert.deepEqual(actor.evidence, ['Active: Finch', 'Archived: Lark']);
          assert.deepEqual(actor.unreadFrom, ['root']);
          assert.deepEqual(actor.assignments, [{ from: 'root', task: 'Check the active entry' }]);
          return orgCalls({ type: 'message', target: 'root', text: 'Still checking' });
        }
        if (actor.id === 'checker' && messages.length === 4) {
          return send(['report_result', { to: 'root', result: 'Finch' }], ['report_result', { to: 'root', result: 'Lark' }]);
        }
        if (actor.id === 'root') {
          assert.ok(!names.includes('report_result'));
          assert.doesNotMatch(JSON.stringify(messages), /Still checking/);
          const reply = messages.at(-1)!;
          assert.equal(reply.name, 'wait_for_report');
          assert.equal(reply.tool_call_id, 'wait_for_report-1');
          assert.deepEqual(JSON.parse(reply.content).result.messages, [{ from: 'checker', text: 'Finch' }]);
          return { ...idle, content: 'Finch' };
        }
        return idle;
      } } });
      assert.equal(run.status, 'settled', run.error ?? JSON.stringify(run.events));
      assert.equal(run.rootReport, 'Finch');
      assert.deepEqual(run.events.filter(({ status }) => status === 'denied'), [{ member: 'checker', action: 'message', status: 'denied' }]);
      assert.doesNotMatch(JSON.stringify(run.publicTrace), /Finch|Lark/);
    });

    test('recruit tool tells the model to omit unavailable capabilities without creating the denied member', async () => {
      const run = await runGovernedOrganization({ ...defaults, signal: new AbortController().signal, gateway: { async complete(_task, request) {
        const messages = request.messages!;
        const actor = JSON.parse(messages[1]!.content);
        const args = { id: 'checker', group: 'team', goal: 'Check entry' };
        const call = (input: unknown) => ({ ...idle, tool_calls: [{ id: `recruit-${messages.length}`, type: 'function' as const,
          function: { name: 'recruit_member', arguments: JSON.stringify(input) } }] });
        if (actor.id !== 'root') {
          if (messages.length === 2) {
            assert.deepEqual(actor.assignments, [{ from: 'root', task: 'Check entry' }]);
            const report = request.tools!.find(({ function: fn }) => fn.name === 'report_result')!;
            assert.match(JSON.stringify(report.function.parameters), /"root"/);
            return { ...idle, tool_calls: [{ id: 'reply', type: 'function' as const,
              function: { name: 'report_result', arguments: JSON.stringify({ to: 'root', result: 'Finch' }) } }] };
          }
          assert.ok(!request.tools!.some(({ function: fn }) => fn.name === 'report_result'));
          return idle;
        }
        if (messages.length === 2) {
          const recruit = request.tools!.find(({ function: fn }) => fn.name === 'recruit_member')!;
          assert.doesNotMatch(JSON.stringify(recruit.function.parameters), /"capability"/);
          return call({ ...args, capability: 'team' });
        }
        if (messages.length === 4) {
          assert.match(JSON.parse(messages.at(-1)!.content).error, /omit capability.*group ID belongs in group/);
          return call({ ...args, replyFromGrant: 'root' });
        }
        if (messages.length === 6) {
          assert.match(JSON.parse(messages.at(-1)!.content).error, /eligible grant ID: message/);
          return call({ ...args, replyFromGrant: 'message' });
        }
        if (messages.length === 8) {
          assert.match(JSON.parse(messages.at(-1)!.content).result.grant, /.+/);
          return { ...idle, tool_calls: [{ id: 'wait', type: 'function' as const,
            function: { name: 'wait_for_report', arguments: JSON.stringify({ from: 'checker' }) } }] };
        }
        assert.deepEqual(JSON.parse(messages.at(-1)!.content).result.messages, [{ from: 'checker', text: 'Finch' }]);
        return { ...idle, content: 'Finch' };
      } } });
      assert.equal(run.status, 'settled', run.error ?? JSON.stringify(run.events));
      assert.deepEqual(run.events.filter(({ action }) => action === 'recruit').map(({ status }) => status), ['denied', 'denied', 'applied']);
      assert.equal(run.rootReport, 'Finch');
    });
test('report collection offers only outstanding senders and ends with direct delivery', async () => {
  const sources = [{ id: 'counter', value: '47' }, { id: 'policy', value: '53' }];
  const rules = { ...blueprint, members: [...blueprint.members, ...sources.map(({ id, value }) =>
    ({ id, group: 'team', goal: 'Return verified value', context: [value] }))],
  grants: sources.flatMap(({ id }) => [
    { id: `assign-${id}`, holder: 'root', group: 'team', action: 'message', target: id },
    { id: `reply-${id}`, holder: id, group: 'team', action: 'message', target: 'root' },
  ]) };
  const send = (name: string, ...args: object[]) => ({ ...idle, tool_calls: args.map((input, i) => ({
    id: `${name}-${i}`, type: 'function' as const, function: { name, arguments: JSON.stringify(input) },
  })) });
  let rootTurn = 0;
  const run = await runGovernedOrganization({ ...defaults, blueprint: rules, signal: new AbortController().signal, gateway: { async complete(_task, request) {
    const messages = request.messages!;
    const actor = JSON.parse(messages[1]!.content);
    if (actor.id !== 'root') return actor.assignments ? send('report_result', { to: 'root', result: actor.evidence[0] }) : idle;
    const wait = request.tools!.find(({ function: fn }) => fn.name === 'wait_for_report');
    const index = rootTurn++;
    if (index === 0) {
      assert.equal(wait, undefined);
      return send('assign_task', ...sources.map(({ id }) => ({ to: id, task: 'Verify your value' })));
    }
    const reports = messages.filter(({ role, name }) => role === 'tool' && name === 'wait_for_report')
      .flatMap(({ content }) => JSON.parse(content).result.messages);
    assert.deepEqual(reports, sources.slice(0, index - 1).map(({ id, value }) => ({ from: id, text: value })));
    if (index <= sources.length) {
      assert.ok(wait);
      assert.partialDeepStrictEqual(wait.function.parameters, { properties: { from: { enum: sources.slice(index - 1).map(({ id }) => id) } } });
      return send('wait_for_report', { from: sources[index - 1]!.id });
    }
    assert.equal(wait, undefined);
    assert.ok(!request.tools!.some(({ function: fn }) => fn.name === 'report_result'));
    assert.match(messages[0]!.content, /No delegated reports remain to collect.*final response/);
    return { ...idle, content: 'COUNT=47;MIN=53;DECISION=HOLD' };
  } } });
  assert.equal(run.status, 'settled', run.error ?? JSON.stringify(run.events));
  assert.equal(run.rootReport, 'COUNT=47;MIN=53;DECISION=HOLD');
  assert.equal(rootTurn, 4);
});

test('quiescence returns a private no-report error without consuming an old report again', async () => {
  const order: string[] = [];
  const gateway: CompletionGateway = { async complete(_task, request) {
    const messages = request.messages!;
    const { id } = JSON.parse(messages[1]!.content);
    const count = order.filter((member) => member === id).length;
    order.push(id);
    if (id === 'root' && count === 0) return orgCalls(...recruitReporter('checker'), waitFor('checker'));
    if (id === 'checker' && count === 0) return orgCalls({ type: 'message', target: 'root', text: 'only report' });
    if (id === 'root' && count === 1) return orgCalls(waitFor('checker'));
    if (id === 'root' && count === 2) {
      const reply = messages.at(-1)!;
      assert.equal(reply.tool_call_id, 'org-0');
      assert.match(JSON.parse(reply.content).error, /checker.*idle, not stopped/);
      assert.equal(JSON.parse(reply.content).code, 'no_report');
      return orgCalls({ type: 'recruit', member: { id: 'replacement', group: 'team', goal: 'Send replacement report' },
        replyGrant: { source: 'message', id: 'replacement-reply' } }, waitFor('replacement'));
    }
    if (id === 'replacement' && count === 0) return orgCalls({ type: 'message', target: 'root', text: 'replacement report' });
    if (id === 'root') assert.deepEqual(JSON.parse(messages.at(-1)!.content), { ok: true,
      result: { status: 'received', messages: [{ from: 'replacement', text: 'replacement report' }] } });
    return idle;
  } };
  const run = await runGovernedOrganization({ ...defaults, gateway, signal: new AbortController().signal });
  assert.equal(run.status, 'settled', run.error ?? JSON.stringify(run.events));
  assert.equal(run.waiting, undefined);
  assert.deepEqual(run.pending, []);
  assert.deepEqual(order, ['root', 'checker', 'root', 'checker', 'root', 'replacement', 'root', 'replacement']);
  assert.deepEqual(run.publicTrace, { format: 'hiero-organization-trace-v1', root: 'root', status: 'settled', events: [
    { member: 'root', action: 'recruit', status: 'applied', target: 'checker' },
    { member: 'root', action: 'wait_message', status: 'waiting', target: 'checker' },
    { member: 'root', action: 'wait_message', status: 'applied', target: 'checker' },
    { member: 'root', action: 'wait_message', status: 'waiting', target: 'checker' },
    { member: 'root', action: 'wait_message', status: 'failed', target: 'checker' },
    { member: 'root', action: 'recruit', status: 'applied', target: 'replacement' },
    { member: 'root', action: 'wait_message', status: 'waiting', target: 'replacement' },
    { member: 'root', action: 'wait_message', status: 'applied', target: 'replacement' },
  ] });
});

test('stopping the expected sender resolves a suspended wait with a private error', async () => {
  const gateway: CompletionGateway = { async complete(_task, request) {
    const messages = request.messages!;
    const { id } = JSON.parse(messages[1]!.content);
    if (id === 'root' && messages.length === 2) return orgCalls(...recruitReporter('checker'), { type: 'message', target: 'manager', text: 'start' }, waitFor('checker'));
    if (id === 'manager' && messages.length === 2) return orgCalls({ type: 'stop', target: 'checker' });
    if (id === 'root') assert.deepEqual(JSON.parse(messages.at(-1)!.content), { ok: false, error: 'Cannot wait: sender is unavailable or cannot report to this member.' });
    return idle;
  } };
  const rules = { ...blueprint, members: [...blueprint.members, { id: 'manager', group: 'team', goal: 'Manage staffing' }],
    grants: [...blueprint.grants, { id: 'manager-stop', holder: 'manager', action: 'stop', group: 'team' }] };
  const run = await runGovernedOrganization({ ...defaults, blueprint: rules, gateway, signal: new AbortController().signal });
  assert.equal(run.status, 'settled', run.error ?? JSON.stringify(run.events));
  assert.ok(run.events.some(({ action, status }) => action === 'wait_message' && status === 'denied'));
});

test('model tool loop recruits, checks delegated reporting, replaces a member and isolates private history', async () => {
  const turns = new Map<string, number>();
  const identities = new Map<string, string>();
  const recruit = (id: string, context: string[]) => ({ type: 'recruit', member: { id, group: 'team', goal: 'Check labels', context } });
  const allowReport = (holder: string) => ({ type: 'grant', source: 'message', id: `report-${holder}`, holder, scope: { action: 'message', group: 'team', target: 'root' } });
  const run = await runGovernedOrganization({ ...defaults, signal: new AbortController().signal, gateway: { async complete(task, request) {
    assert.ok(request.tools?.some(({ function: fn }) => fn.name === 'read_messages'));
    const profile = JSON.parse(request.messages![1]!.content);
    const actor: string = profile.id;
    const history = JSON.stringify(request.messages!.slice(2));
    const turn = (turns.get(actor) ?? 0) + 1;
    turns.set(actor, turn);
    assert.equal(task.task_id, identities.get(actor) ?? task.task_id);
    identities.set(actor, task.task_id);
    const call = (...commands: unknown[]) => ({ model: 'fixture', token_id: '', content: '', tool_calls: commands.map((command, i) => ({ id: `${actor}-${turn}-${i}`, type: 'function' as const, function: { name: 'organization', arguments: JSON.stringify(command) } })) });
    if (actor === 'root') {
      if (turn === 1) return call(recruit('checker', ['private draft']), allowReport('checker'));
      if (turn === 2) return call({ type: 'inbox' });
      if (turn === 3) {
        assert.match(history, /need replacement/);
        return call({ type: 'stop', target: 'checker' }, recruit('replacement', ['revised brief']), allowReport('replacement'));
      }
      assert.doesNotMatch(history, /checker-only reasoning|Permission denied: stop/);
      if (turn === 4) return call({ type: 'inbox' });
      assert.match(history, /labels reconciled/);
      return { model: 'fixture', token_id: '', content: 'Reconciled.' };
    }
    if (actor === 'checker') {
      assert.deepEqual(profile.evidence, ['private draft']);
      if (turn === 1) return { ...call({ type: 'stop', target: 'root' }, { type: 'message', target: 'root', text: 'need replacement' }), content: 'checker-only reasoning' };
      assert.match(history, /Permission denied: stop/);
      assert.equal(turn, 2, 'stopped member cannot take a third turn');
      return call({ type: 'profile' });
    }
    assert.equal(actor, 'replacement');
    assert.deepEqual(profile.evidence, ['revised brief']);
    assert.doesNotMatch(history, /private draft|need replacement/);
    return turn === 1 ? call({ type: 'message', target: 'root', text: 'labels reconciled' }) : { model: 'fixture', token_id: '', content: 'Private final.' };
  } } });
  assert.equal(run.status, 'settled', run.error ?? JSON.stringify(run.events));
  assert.equal(run.rootReport, 'Reconciled.');
  assert.equal(turns.get('checker'), 2);
  assert.equal(new Set(identities.values()).size, 3);
  assert.ok(run.events.some(({ member, action, status }) => member === 'checker' && action === 'stop' && status === 'denied'));
  assert.doesNotMatch(JSON.stringify(run), /private draft|Private final/);
});

test('a late model response after cancellation cannot dispatch a recruit', async () => {
  const controller = new AbortController();
  const run = await runGovernedOrganization({ ...defaults, signal: controller.signal, gateway: { async complete() {
    controller.abort();
    return { model: 'fixture', token_id: '', content: '', tool_calls: [{ type: 'function', id: 'late', function: {
      name: 'organization', arguments: JSON.stringify({ type: 'recruit', member: { id: 'late', group: 'team', goal: 'Never starts' } }),
    } }] };
  } } });
  assert.equal(run.status, 'cancelled');
  assert.deepEqual(run.events, []);
  assert.deepEqual(run.pending, ['root']);
});

test('a proposal activates its voters and an adopted change activates its otherwise idle target', async () => {
  const run = await runGovernedOrganization({ ...defaults, signal: new AbortController().signal, blueprint: {
    ...blueprint,
    members: [...blueprint.members, ...['a', 'b', 'recipient'].map((id) => ({ id, group: 'team', goal: 'Original' }))],
    grants: [...blueprint.grants, { id: 'standard', holder: 'root', group: 'team', action: 'standard', target: 'recipient' }],
    decisions: [{ group: 'team', field: 'standard', voters: ['a', 'b'], required: 2 }],
  }, gateway: { async complete(_task, request) {
    const profile = JSON.parse(request.messages![1]!.content);
    const last = request.messages!.at(-1)!;
    let command: unknown;
    if (last.role === 'user') {
      if (profile.id === 'root') command = { type: 'propose', change: { target: 'recipient', field: 'standard', revision: 0, value: 'Adopted standard' } };
      else if (profile.id === 'recipient') assert.deepEqual(profile.standard, { revision: 1, value: 'Adopted standard' });
      else command = { type: 'proposals' };
    } else if (profile.id !== 'root' && last.tool_call_id === 'first') {
      const { result } = JSON.parse(last.content);
      assert.equal(result[0].change.target, 'recipient');
      command = { type: 'vote', proposal: result[0].id, approve: true };
    }
    return { model: 'fixture', token_id: '', content: '', ...(command ? { tool_calls: [{ type: 'function', id: last.role === 'user' ? 'first' : 'second', function: { name: 'organization', arguments: JSON.stringify(command) } }] } : {}) };
  } } });
  assert.equal(run.status, 'settled', run.error ?? JSON.stringify(run.events));
  assert.deepEqual(run.events.filter(({ action }) => action === 'vote').map(({ member, status }) => [member, status]), [['a', 'applied'], ['b', 'applied']]);
  assert.deepEqual(run.events.filter(({ member }) => member === 'recipient'), [{ member: 'recipient', action: 'model', status: 'idle' }]);
});

test('the standalone CLI exchanges tool results over loopback and distinguishes exhausted and blocked runs', async () => {
  let waitMode = false;
  const requests: { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string; tool_call_id?: string }[] }[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as typeof requests[number];
    requests.push(body);
    const message = waitMode ? JSON.parse(body.messages[1]!.content).id === 'checker' ? orgCalls(waitFor('root'))
      : orgCalls(...recruitReporter('checker'), waitFor('checker')) : body.messages.some(({ role }) => role === 'tool')
      ? { content: 'Fixture report.' }
      : { content: '', tool_calls: [{ id: 'p1', type: 'function', function: { name: 'organization', arguments: '{"type":"permissions"}' } }] };
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ choices: [{ message }] }));
  });
  const dir = await mkdtemp(join(tmpdir(), 'hiero-governance-'));
  const file = join(dir, 'run.json');
  try {
    await writeFile(file, `\uFEFF${JSON.stringify({ blueprint, root: 'root', memberLimit: 5, turnLimit: 2 })}`, 'utf8');
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const invoke = (...flags: string[]) => promisify(execFile)(process.execPath, [fileURLToPath(new URL('../src/organization-governance-cli.js', import.meta.url)), file, ...flags], {
      timeout: 5000, env: { ...process.env, HIERO_LLM_ENDPOINT: `http://127.0.0.1:${address.port}/v1`, HIERO_LLM_MODEL: 'fixture', HIERO_LLM_TOKENS: '' },
    });
    const { stdout, stderr } = await invoke();
    assert.equal(stderr, '');
    assert.deepEqual(JSON.parse(stdout), { status: 'settled', events: [
      { member: 'root', action: 'permissions', status: 'applied' }, { member: 'root', action: 'model', status: 'idle' },
    ], pending: [], rootReport: 'Fixture report.' });
    assert.equal(requests.length, 2);
    assert.equal(requests[0]!.model, 'fixture');
    assert.ok(requests[0]!.tools.some(({ function: fn }) => fn.name === 'recruit_member'));
    const reply = requests[1]!.messages.at(-1)!;
    assert.equal(reply.tool_call_id, 'p1');
    assert.ok(JSON.parse(reply.content).result.some(({ id }: { id: string }) => id === 'message'));
    await writeFile(file, JSON.stringify({ blueprint, root: 'root', memberLimit: 5, turnLimit: 1 }));
    await assert.rejects(invoke(), { code: 1, stdout: /"status": "turn_limit"/ });
    assert.equal(requests.length, 3);
    waitMode = true;
    await writeFile(file, JSON.stringify({ blueprint, root: 'root', memberLimit: 5, turnLimit: 5 }));
    await assert.rejects(invoke(), { code: 1, stdout: /"status": "blocked"/ });
    assert.equal(requests.length, 5);
    await assert.rejects(invoke('--public-trace'), (error: { code: number; stdout: string }) => {
      assert.equal(error.code, 1);
      assert.deepEqual(JSON.parse(error.stdout), { format: 'hiero-organization-trace-v1', root: 'root', status: 'blocked', events: [
        { member: 'root', action: 'recruit', status: 'applied', target: 'checker' },
        { member: 'root', action: 'wait_message', status: 'waiting', target: 'checker' },
        { member: 'checker', action: 'wait_message', status: 'waiting', target: 'root' },
      ] });
      return true;
    });
  } finally {
    if (server.listening) await new Promise<void>((resolve, reject) => server.close((cause) => cause ? reject(cause) : resolve()));
    await unlink(file);
    await rmdir(dir);
  }
});

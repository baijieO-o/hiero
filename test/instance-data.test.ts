import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';

test('copies cannot reuse, merge or remove each other’s Git resources in a shared repository', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hiero-git-scope-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const a = join(root, 'a');
  const b = join(root, 'b');
  const repo = join(root, 'repo');
  const home = join(root, 'home');
  await Promise.all([a, b, repo, home].map((path) => mkdir(path)));
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home, GIT_CONFIG_NOSYSTEM: '1' };
  const git = (...args: string[]) => execFileSync('git', ['--no-pager', ...args], { cwd: repo, env, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'user.name', 'fixture');
  git('commit', '-qm', 'initial', '--allow-empty');
  const legacy = join(repo, '.hiero', 'worktrees', 'shared');
  await mkdir(dirname(legacy), { recursive: true });
  git('worktree', 'add', '-q', '-b', 'hiero/shared', legacy, 'HEAD');

  const run = (cwd: string, script: string) => execFileSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { existsSync, writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    import { ensureConversationWorktree, mergeConversationWorktree, removeConversationWorktree } from ${JSON.stringify(new URL('../src/worktree.js', import.meta.url).href)};
    import { runBranchRetry } from ${JSON.stringify(new URL('../src/branch-retry.js', import.meta.url).href)};
    const repo = process.argv[1];
    const open = () => ensureConversationWorktree(repo, 'shared', 'fallback');
    ${script}
  `, repo], { cwd, env, encoding: 'utf8' }).trim();

  const first = JSON.parse(run(a, `
    const info = await open();
    writeFileSync(join(info.path, 'a.txt'), 'A only');
    console.log(JSON.stringify(info));
  `));
  assert.notEqual(first.path, legacy);
  const second = JSON.parse(run(b, `
    await assert.rejects(mergeConversationWorktree(repo, 'shared'), /No worktree/);
    await removeConversationWorktree(repo, 'shared', true);
    const info = await open();
    assert.equal(existsSync(join(info.path, 'a.txt')), false);
    writeFileSync(join(info.path, 'b.txt'), 'B only');
    assert.equal((await mergeConversationWorktree(repo, 'shared')).status, 'merged');
    assert.equal(existsSync(join(repo, 'a.txt')), false);
    assert.equal(existsSync(join(repo, 'b.txt')), true);
    await removeConversationWorktree(repo, 'shared');
    console.log(JSON.stringify(info));
  `));
  assert.notEqual(first.path, second.path);
  assert.notEqual(first.branch, second.branch);
  assert.equal(git('branch', '--list', second.branch), '');
  assert.deepEqual(JSON.parse(run(a, `
    const info = await open();
    assert.equal(existsSync(join(info.path, 'a.txt')), true);
    console.log(JSON.stringify(info));
  `)), first);
  assert.equal(git('-C', legacy, 'branch', '--show-current'), 'hiero/shared');

  const candidate = JSON.parse(run(a, `
    await runBranchRetry({ root: repo, roundId: 'same-round', width: 1, attempt: async (path) => {
      writeFileSync(join(path, 'a-candidate.txt'), 'left by interrupted run');
      console.log(JSON.stringify({ path }));
      process.exit(0);
    } });
  `));
  const candidateBranch = git('-C', candidate.path, 'branch', '--show-current');
  run(a, `
    const result = await runBranchRetry({ root: repo, roundId: 'same-round', width: 1, attempt: async () => {
      assert.fail('an existing worktree must not be reused by a retry');
    } });
    assert.equal(result.winner, undefined);
    assert.match(result.attempts[0].error, /already exists/);
  `);
  assert.equal(git('-C', candidate.path, 'branch', '--show-current'), candidateBranch);
  run(b, `
    const result = await runBranchRetry({ root: repo, roundId: 'same-round', width: 1, attempt: async (path) => {
      assert.equal(existsSync(join(path, 'a-candidate.txt')), false);
      writeFileSync(join(path, 'b-candidate.txt'), 'B only');
      return { verified: true, steps: 1, summary: 'B' };
    } });
    assert.ok(result.winner, JSON.stringify(result.attempts));
  `);
  assert.equal(git('-C', candidate.path, 'branch', '--show-current'), candidateBranch);
  assert.equal(await readFile(join(candidate.path, 'a-candidate.txt'), 'utf8'), 'left by interrupted run');
  assert.equal(git('ls-files', 'a-candidate.txt', 'b-candidate.txt'), 'b-candidate.txt');
});

test('copies keep configuration, memory and run history separate even in a shared workspace', async () => {
  const root = await mkdtemp(join(tmpdir(), 'hiero-instance-test-'));
  const a = join(root, 'a');
  const b = join(root, 'b');
  const home = join(root, 'home');
  const workspace = join(root, 'workspace');
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home, WORKSPACE: workspace };
  const configUrl = new URL('../src/config.js', import.meta.url).href;
  const memoryUrl = new URL('../src/memory-store.js', import.meta.url).href;
  const deepUrl = new URL('../src/deep-memory.js', import.meta.url).href;
  const storeUrl = new URL('../src/state-store.js', import.meta.url).href;
  const secretUrl = new URL('../src/secret-store.js', import.meta.url).href;
  const contextUrl = new URL('../src/context-manager.js', import.meta.url).href;
  const traceUrl = new URL('../src/trace-store.js', import.meta.url).href;
  const reflectionUrl = new URL('../src/reflection-store.js', import.meta.url).href;
  const regressionUrl = new URL('../src/regression-store.js', import.meta.url).href;
  const script = `
    import { mkdir, writeFile } from 'node:fs/promises';
    import { dirname } from 'node:path';
    import { loadConfig, userConfigPath } from ${JSON.stringify(configUrl)};
    import { readMemory, saveMemory } from ${JSON.stringify(memoryUrl)};
    import { listDeepMemory, addDeepMemory } from ${JSON.stringify(deepUrl)};
    import { StateStore, defaultStorePath } from ${JSON.stringify(storeUrl)};
    import { SecretStore } from ${JSON.stringify(secretUrl)};
    import { ContextManager } from ${JSON.stringify(contextUrl)};
    import { appendChatTrace, listChatTraces } from ${JSON.stringify(traceUrl)};
    import { appendReflection, listReflections } from ${JSON.stringify(reflectionUrl)};
    import { appendRegressionCases, listRegressionCases } from ${JSON.stringify(regressionUrl)};
    const workspace = process.env.WORKSPACE;
    const state = new StateStore();
    const secrets = new SecretStore();
    const context = new ContextManager(workspace);
    if (process.argv[1] === 'write') {
      await mkdir(dirname(userConfigPath()), { recursive: true });
      await writeFile(userConfigPath(), JSON.stringify({ models: { defaults: { temperature: 0.3 } } }));
      for (const scope of ['global', 'project']) {
        await saveMemory(workspace, scope, 'instance A');
        await addDeepMemory(workspace, scope, 'instance A');
      }
      state.startTask({ task_id: 'task-a', workspace_path: workspace, model_config: { preferred_model: 'auto', fallback_chain: [] }, permission_mode: 'standard', context_mode: 'ephemeral', acceptance_criteria: [], budget_envelope: { max_tokens: 4000, max_time_ms: 120_000 } }, 'instance A');
      secrets.set('HIERO_LLM_TOKENS', 'fixture-only');
      await context.save({ checkpoint_id: 'checkpoint-a', task_goal: 'instance A', current_state: 'Handoff',
        completed_steps: [], next_steps: [], active_mcp_servers: [], deferred_tool_subset: [],
        mrtr_pending: false, human_modified_files: [], decisions_and_rationale: [] });
      await appendChatTrace(workspace, 'request-a', [{ seq: 1, kind: 'reply', label: 'instance A', startedAt: 1 }]);
      await appendReflection(workspace, 'task-a', 1, 'instance A');
      await appendRegressionCases(workspace, 'task-a', [{ command: 'fixture', failure_kind: 'unknown', error_summary: 'instance A' }]);
    }
    console.log(JSON.stringify({
      database: defaultStorePath(),
      temperature: loadConfig().models.defaults.temperature,
      global: (await readMemory(workspace, 'global')).content,
      project: (await readMemory(workspace, 'project')).content,
      deep: (await listDeepMemory(workspace)).length,
      task: state.getTask('task-a')?.goal,
      hasFixtureSecret: secrets.get('HIERO_LLM_TOKENS') === 'fixture-only',
      handoff: await context.load().then((document) => document.checkpoint_id, (error) => {
        if (error?.record?.code !== 'CTX-002' || !error.record.evidence_id?.includes('ENOENT')) throw error;
        return null;
      }),
      traces: (await listChatTraces(workspace)).map((item) => item.request_id),
      reflections: (await listReflections(workspace)).map((item) => item.task_id),
      regressions: (await listRegressionCases(workspace)).map((item) => item.task_id),
    }));`;
  try {
    await Promise.all([a, b, home, workspace].map((path) => mkdir(path)));
    const run = (cwd: string, action: string, dataRoot?: string) => JSON.parse(execFileSync(process.execPath, ['--no-warnings', '--input-type=module', '-e', script, action], {
      cwd, env: dataRoot === undefined ? env : { ...env, HIERO_DATA_ROOT: dataRoot }, encoding: 'utf8',
    }));
    const written = run(a, 'write');
    const other = run(b, 'read');
    assert.notEqual(written.database, other.database);
    assert.equal(basename(written.database), 'hiero.db');
    assert.equal(basename(other.database), 'hiero.db');
    assert.equal(dirname(dirname(written.database)), join(home, '.hiero-zero', 'instances'));
    assert.equal(dirname(dirname(other.database)), join(home, '.hiero-zero', 'instances'));
    assert.deepEqual({ ...written, database: undefined }, { database: undefined, temperature: 0.3, global: 'instance A', project: 'instance A', deep: 2, task: 'instance A', hasFixtureSecret: true, handoff: 'checkpoint-a', traces: ['request-a'], reflections: ['task-a'], regressions: ['task-a'] });
    assert.deepEqual({ ...other, database: undefined }, { database: undefined, global: '', project: '', deep: 0, hasFixtureSecret: false, handoff: null, traces: [], reflections: [], regressions: [] });
    assert.deepEqual(run(a, 'read'), written);
    const custom = join(root, 'custom data');
    const customA = run(a, 'read', custom);
    assert.deepEqual({ ...customA, database: undefined }, { ...other, database: undefined });
    assert.equal(dirname(dirname(customA.database)), join(custom, 'instances'));
    assert.equal(basename(dirname(customA.database)), basename(dirname(written.database)));
    const customWritten = run(a, 'write', custom);
    assert.deepEqual(run(a, 'read', custom), customWritten);
    assert.deepEqual({ ...customWritten, database: undefined }, { ...written, database: undefined });
    const customB = run(b, 'read', custom);
    assert.notEqual(customB.database, customA.database);
    assert.deepEqual({ ...customB, database: undefined }, { ...other, database: undefined });
    assert.throws(() => run(a, 'read', 'relative-data'), /HIERO_DATA_ROOT must be a fully qualified absolute directory path/);
    if (process.platform === 'win32') assert.throws(() => run(a, 'read', '\\drive-relative'), /HIERO_DATA_ROOT must be a fully qualified absolute directory path/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('copies share project skills, keep instance skills private, and opt in to read-only external skills', async () => {
  const root = await mkdtemp(join(tmpdir(), 'hiero-skill-scope-'));
  const a = join(root, 'a');
  const b = join(root, 'b');
  const workspace = join(root, 'workspace');
  const home = join(root, 'home');
  const external = join(home, '.copilot', 'skills', 'external');
  const store = new URL('../src/skill-store.js', import.meta.url).href;
  const router = new URL('../src/capability-router.js', import.meta.url).href;
  const script = `
    import assert from 'node:assert/strict';
    import { deleteSkill, readSkill, saveSkill } from ${JSON.stringify(store)};
    import { CapabilityRouter } from ${JSON.stringify(router)};
    const workspace = process.env.WORKSPACE;
    if (process.argv[1] === 'write') {
      await saveSkill(workspace, 'project', 'project-skill', 'project content');
      await saveSkill(workspace, 'user', 'private-skill', 'instance content');
    }
    const router = new CapabilityRouter();
    const skills = await router.discoverSkills(workspace);
    if (process.env.HIERO_SHARED_SKILLS === '1') {
      assert.equal((await readSkill(workspace, 'copilot', 'external')).content, 'external content');
      for (const scope of ['copilot', 'agents', 'codex']) {
        await assert.rejects(saveSkill(workspace, scope, 'external', 'overwritten'), /只读/);
        await assert.rejects(deleteSkill(workspace, scope, 'external'), /只读/);
      }
      assert.equal((await router.loadSkill('external')).content, 'external content');
      assert.equal((await readSkill(workspace, 'copilot', 'external')).content, 'external content');
    } else {
      assert.equal(await router.loadSkill('external'), undefined);
      await assert.rejects(readSkill(workspace, 'copilot', 'external'), /未开启/);
    }
    console.log(JSON.stringify(skills.map((skill) => skill.name)));`;
  try {
    await Promise.all([a, b, workspace, external].map((path) => mkdir(path, { recursive: true })));
    await writeFile(join(external, 'SKILL.md'), 'external content');
    const run = (cwd: string, action: string, shared = false) => JSON.parse(execFileSync(process.execPath, ['--no-warnings', '--input-type=module', '-e', script, action], {
      cwd,
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home, WORKSPACE: workspace, HIERO_SHARED_SKILLS: shared ? '1' : '0' },
      encoding: 'utf8',
    }));
    assert.deepEqual(run(a, 'write'), ['private-skill', 'project-skill']);
    assert.deepEqual(run(b, 'read'), ['project-skill']);
    assert.deepEqual(run(b, 'read', true), ['external', 'project-skill']);
    assert.deepEqual(run(a, 'read'), ['private-skill', 'project-skill']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

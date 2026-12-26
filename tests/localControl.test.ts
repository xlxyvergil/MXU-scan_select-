import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { pairingConfig } from '../src/services/pairingConfig';
import type { Confirmation } from '../src/services/playerPlan';
import { setImmediate } from 'node:timers/promises';
import type { ControlState, ControlMessage, LocalStart } from '../src/services/localControl';

// Load the real task compiler, which uses Vite's import.meta.env.
const server = await createServer({
  configFile: false,
  appType: 'custom',
  server: { middlewareMode: true, hmr: false },
  optimizeDeps: { noDiscovery: true, include: [] },
  resolve: { alias: { '@': fileURLToPath(new URL('../src', import.meta.url)) } },
});
after(() => server.close());
const { LocalControl } = (await server.ssrLoadModule(
  '/src/services/localControl.ts',
)) as typeof import('../src/services/localControl');

function fixture() {
  const state = {
    configPersistenceReady: true,
    projectInterface: {
      name: 'Test',
      controller: [{ name: 'test', type: 'Adb' }],
      resource: [{ name: 'jp', path: ['resource'] }],
      task: [{ name: 'capture', entry: 'shot' }],
    },
    instances: ['a', 'b'].map((id) => ({
      id,
      name: 'Duplicate',
      isRunning: false,
      savedDevice: { adbDeviceName: 'Private device', adbDeviceAddress: 'private:5555' },
      selectedTasks: [
        { id: 'q', enabled: true, taskName: 'capture', optionValues: {}, expanded: false },
      ],
    })),
    selectedController: {},
    selectedResource: {},
    instanceStarting: {},
    instanceConnectionStatus: {},
    globalOptionValues: { secret: { type: 'input', values: { value: 'Private key' } } },
  } as ControlState;
  const calls: string[] = [];
  const starts: LocalStart[] = [];
  const dialogs: (Confirmation | null)[] = [];
  let accept: (ok: boolean) => void;
  let stopped: (ok: boolean) => void;
  const service = new LocalControl({
    state: () => state,
    openTemporary(draft) {
      state.instances = [...state.instances, draft];
      return draft;
    },
    confirm(pending) {
      dialogs.push(pending);
    },
    start(tab, control) {
      calls.push('start-' + tab.id);
      starts.push(control);
      return new Promise((resolve) => {
        accept = resolve;
      });
    },
    stop(id, runId) {
      calls.push('stop-' + id + '-' + runId);
      return new Promise((resolve) => {
        stopped = resolve;
      });
    },
  });
  const command = (
    command: ControlMessage['request']['command'],
    options: Partial<ControlMessage['request']> = {},
    extra: Partial<ControlMessage> = {},
  ) =>
    service.dispatch({
      ticket: 0,
      expiresAt: Date.now() + 5000,
      grant: { instanceId: 'b', task: 'capture' },
      request: { command, requestId: 'r1', ...options },
      ...extra,
    });
  const start = (requestId = 'r1') => command('start', { instanceId: 'b', requestId });
  const get = (runId: string) => command('get_run', { runId }).data;
  return {
    service,
    dialogs,
    state,
    calls,
    starts,
    command,
    start,
    get,
    accept: (ok = true) => accept(ok),
    stopped: (ok = true) => stopped(ok),
  };
}

test('read-only snapshot contains no secrets, and only exact tab ID is authorized', () => {
  const { command, state, calls } = fixture();
  const reply = command('context', {}, { grant: null });
  assert.doesNotMatch(JSON.stringify(reply), /private|secret|5555|capture/i);
  assert.deepEqual(
    reply.data?.instances.map((i) => i.canStart),
    [false, false],
  );
  assert.deepEqual(
    command('context').data?.instances.map((i) => i.canStart),
    [false, true],
  );
  assert.equal(command('start', { instanceId: 'a' }).code, 'not_authorized');
  assert.equal(command('start', { instanceId: 'b' }, { grant: null }).code, 'not_authorized');
  assert.equal(command('start', { instanceId: 'b' }, { expiresAt: 0 }).code, 'expired');
  state.configPersistenceReady = false;
  assert.equal(command('context').code, 'not_ready');
  assert.deepEqual(calls, []);
});

test('unbound devices, shared busy devices, pre-actions and enabled or run-once extra tasks block admission', () => {
  const { state, start, calls } = fixture();
  const [other, tab] = state.instances;
  other.isRunning = true;
  assert.equal(start().code, 'device_busy');
  other.isRunning = false;
  tab.preActions = [{ enabled: true }] as typeof tab.preActions;
  assert.equal(start().code, 'queue_not_allowed');
  tab.preActions = [];
  tab.selectedTasks.push({
    ...tab.selectedTasks[0],
    id: 'x',
    taskName: '__MXU_KILLPROC__',
    enabled: false,
    runOnce: true,
  });
  assert.equal(start().code, 'queue_not_allowed');
  tab.selectedTasks[1].runOnce = false;
  delete tab.savedDevice!.adbDeviceAddress;
  assert.equal(start().code, 'target_required');
  assert.deepEqual(calls, []);
});

test('idempotent starts, confirmed stop, and delayed requests cannot affect another run', async () => {
  const f = fixture();
  const run = f.start().data!;
  assert.equal(run.status, 'starting');
  assert.deepEqual(f.start().data, run);
  assert.equal(f.start('r2').code, 'busy');
  assert.ok(f.starts[0].canSubmit());
  f.accept();
  await setImmediate();
  assert.equal(f.get(run.runId)?.status, 'running');
  const stop = () => f.command('stop', { runId: run.runId }).data;
  assert.equal(stop()?.status, 'stopping');
  assert.equal(stop()?.status, 'stopping');
  assert.deepEqual(f.calls, ['start-b', 'stop-b-' + run.runId]);
  f.stopped();
  await setImmediate();
  assert.equal(f.get(run.runId)?.status, 'stopped');
  const second = f.start('r2').data!;
  assert.notEqual(second.runId, run.runId);
  assert.equal(stop()?.status, 'stopped');
  assert.equal(f.start().data?.runId, run.runId);
  assert.equal(f.command('stop', { runId: 'stale' }).code, 'run_not_found');
  assert.equal(f.calls.length, 3);
  f.starts[1].finish('succeeded');
  f.accept();
  await setImmediate();
  assert.equal(f.get(second.runId)?.status, 'succeeded');
});

test('stop during connection cancels submission, including when the state was edited', async () => {
  const f = fixture();
  const { runId } = f.start().data!;
  f.state.instances[1].savedDevice!.adbDeviceAddress = 'different-device';
  assert.equal(f.starts[0].canSubmit(), false);
  f.state.instances[1].savedDevice!.adbDeviceAddress = 'private:5555';
  assert.equal(f.starts[0].canSubmit(), true);
  f.command('stop', { runId });
  assert.equal(f.starts[0].canSubmit(), false);
  f.accept(false);
  await setImmediate();
  assert.equal(f.get(runId)?.status, 'stopped');
  assert.deepEqual(f.calls, ['start-b']);
});

test('stop reaches a pending native submission before the start promise settles', async () => {
  const f = fixture();
  const { runId } = f.start().data!;
  f.starts[0].submitting();
  f.state.configPersistenceReady = false;
  f.command('stop', { runId });
  assert.deepEqual(f.calls, ['start-b', 'stop-b-' + runId]);
  f.stopped();
  f.accept();
  await setImmediate();
  assert.equal(f.get(runId)?.status, 'stopped');
  assert.equal(f.calls.length, 2);
});

test('submission failures and unconfirmed stops never become successful completions', async () => {
  const f = fixture();
  const first = f.start().data!;
  f.accept(false);
  await setImmediate();
  assert.equal(f.get(first.runId)?.status, 'failed');
  const { runId } = f.start('r2').data!;
  f.command('stop', { runId });
  f.accept();
  await setImmediate();
  f.stopped(false);
  await setImmediate();
  assert.equal(f.get(runId)?.status, 'stopping');
  f.starts[1].finish('stopped');
  assert.equal(f.get(runId)?.status, 'stopped');
});

function player(allowRun = true) {
  const f = fixture();
  f.state.projectInterface!.name = 'MaaFgo';
  f.state.projectInterface!.task = [{ name: '截图', entry: '截图' }];
  const tab = f.state.instances[1];
  tab.selectedTasks[0].taskName = '截图';
  const grant = { instanceId: tab.id, allowRun, sessionId: 'session-1' };
  f.service.setSession(grant.sessionId);
  const send = (
    cmd: ControlMessage['request']['command'],
    fields: Partial<ControlMessage['request']> = {},
  ) => f.command(cmd, fields, { grant });
  const preview = () => send('preview', { instanceId: tab.id }).data!;
  const start = (planId: string, requestId = 'id1') => send('start', { planId, requestId });
  return { ...f, tab, send, preview, start };
}

test('player access is opt-in, restricted to one tab, and read-only cannot get a plan or stop', () => {
  const f = player(false);
  const ctx = f.send('context').data!;
  assert.deepEqual(
    ctx.instances.map((i) => i.id),
    ['b'],
  );
  assert.equal(ctx.allowRun, false);
  assert.equal(f.send('preview', { instanceId: 'a' }).code, 'not_authorized');
  assert.equal(f.preview().planId, undefined);
  assert.equal(f.start('forged').code, 'not_authorized');
  assert.equal(f.send('stop', { runId: 'forged' }).code, 'not_authorized');
  assert.doesNotMatch(JSON.stringify([ctx, f.preview()]), /private|secret|5555/i);
  f.service.setSession('session-2');
  assert.equal(f.send('context').code, 'not_authorized');
});

test('two clients share one confirmation and only a deliberate desktop decision starts work', async () => {
  const f = player();
  const plan = f.preview();
  const other = f.preview();
  assert.ok(plan.planId && plan.requiresConfirmation && plan.canStart);
  const run = f.start(plan.planId).data!;
  assert.equal(run.status, 'awaiting_confirmation');
  assert.deepEqual(f.start(plan.planId).data, run);
  assert.equal(f.start(other.planId).code, 'request_conflict');
  assert.equal(f.start(plan.planId, 'other').code, 'plan_used');
  assert.equal(f.dialogs.length, 1);
  assert.equal(f.dialogs[0]?.summaries[0].name, '截图');
  f.service.decide('old', true);
  assert.equal(f.calls.length, 0);
  f.service.decide(run.runId, true);
  f.service.decide(run.runId, true);
  assert.deepEqual(f.calls, ['start-b']);
  assert.equal(f.starts[0].canSubmit(), true);
  f.accept();
  await setImmediate();
  assert.equal(f.send('get_run', { runId: run.runId }).data?.status, 'running');
  f.starts[0].finish('succeeded');
  assert.equal(f.start(plan.planId).data?.status, 'succeeded');
  f.service.setSession('new');
  assert.equal(f.send('get_run', { runId: run.runId }).code, 'not_authorized');
});

test('dismiss, stop, revoke and timeout all invalidate pending approvals', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  for (const action of ['reject', 'stop', 'revoke', 'timeout']) {
    const f = player();
    const plan = f.preview();
    const run = f.start(plan.planId).data!;
    if (action === 'reject') f.service.decide(run.runId, false);
    if (action === 'stop') f.send('stop', { runId: run.runId });
    if (action === 'revoke') f.service.setSession();
    if (action === 'timeout') t.mock.timers.tick(60001);
    f.service.decide(run.runId, true);
    assert.equal(f.dialogs.at(-1), null);
    assert.deepEqual(f.calls, []);
    if (action !== 'revoke')
      assert.equal(f.send('get_run', { runId: run.runId }).data?.status, 'stopped');
  }
  const f = player();
  const plan = f.preview();
  t.mock.timers.tick(120001);
  assert.equal(f.start(plan.planId).code, 'plan_expired');
});

test('preview, confirmation and submission all recheck the device, configuration and session', () => {
  const f = player();
  const plan = f.preview();
  f.tab.savedDevice!.adbDeviceAddress = 'new';
  assert.equal(f.start(plan.planId).code, 'plan_changed');
  const run = f.start(f.preview().planId).data!;
  f.tab.selectedTasks[0].optionValues = { changed: { type: 'switch', value: true } };
  f.service.decide(run.runId, true);
  assert.equal(f.send('get_run', { runId: run.runId }).data?.reason, 'plan_changed');
  assert.deepEqual(f.calls, []);
  const run2 = f.start(f.preview().planId, 'id2').data!;
  f.service.decide(run2.runId, true);
  assert.equal(f.starts[0].canSubmit(), true);
  f.service.setSession();
  assert.equal(f.starts[0].canSubmit(), false);
});

test('include every enabled and run-once entry and report resource choices without a whitelist', () => {
  const f = player();
  const [task] = f.tab.selectedTasks;
  f.tab.selectedTasks.push({
    ...task,
    id: 'x',
    taskName: '__MXU_KILLPROC__',
    enabled: false,
    runOnce: true,
  });
  const extended = f.preview();
  assert.ok(extended.planId);
  assert.deepEqual(extended.tasks, ['截图', '__MXU_KILLPROC__']);
  assert.ok(extended.summaries[1].risks.includes('killProcess'));
  f.tab.selectedTasks.pop();
  f.tab.preActions = [{ enabled: true, program: 'secret.exe' }] as typeof f.tab.preActions;
  assert.equal(f.preview().planId, undefined);
  assert.doesNotMatch(JSON.stringify(f.preview()), /secret/);
  f.tab.preActions = [];
  task.taskName = '抽卡';
  assert.equal(f.preview().planId, undefined);
  const pi = f.state.projectInterface!;
  task.taskName = '芥雏子学姐连续代打';
  const entry = '原生自动战斗_多次入口';
  const toggle = (field: string, node: string) => ({
    type: 'switch',
    default_case: 'No',
    cases: ['No', 'Yes'].map((name) => ({
      name,
      pipeline_override: { [node]: { attach: { [field]: name === 'Yes' } } },
    })),
  });
  pi.option = {
    原生自动战斗次数: {
      type: 'input',
      inputs: [{ name: 'battle_count', pipeline_type: 'int', default: '1' }],
      pipeline_override: { [entry]: { attach: { battle_count: '{battle_count}' } } },
    },
    吃苹果: { type: 'select', cases: [{ name: 'none' }, { name: 'gold' }] },
    原生自动战斗是否使用茶壶: {
      type: 'select',
      cases: [
        { name: 'Skip' },
        {
          name: 'No',
          pipeline_override: { '原生战斗-茶壶配置': { attach: { use_teapot: false } } },
        },
      ],
    },
    满羁绊自动喂梦火: toggle('bond_flame_enabled', entry),
    原生自动战斗使用Chaldea队伍: toggle('chaldea_enabled', 'Chaldea助战action'),
    '原生自动战斗-未启用方案助战方式': { type: 'select', cases: [{ name: '首个助战' }] },
  } as typeof pi.option;
  pi.task = [{ name: task.taskName, entry, option: Object.keys(pi.option!) }];
  assert.ok(f.preview().planId);
  task.optionValues = {
    原生自动战斗是否使用茶壶: { type: 'select', caseName: 'No' },
    原生自动战斗次数: { type: 'input', values: { battle_count: '23' } },
  };
  const safe = f.preview();
  assert.ok(safe.planId);
  assert.equal(safe.plannedBattles, 23);
  const options = task.optionValues;
  const run = f.start(safe.planId).data!;
  f.service.decide(run.runId, true);
  const active = () => f.send('get_run', { runId: run.runId }).data!;
  assert.equal(active().plannedBattles, 23);
  assert.equal(active().currentBattle, undefined);
  const control = f.starts[0];
  control.onFocus('当前第12场战斗。');
  control.onFocus('当前第1场战斗。');
  control.onFocus('当前第24场战斗。');
  control.onFocus('当前第23场战斗。private');
  control.finish('succeeded');
  control.onFocus('当前第23场战斗。');
  assert.equal(active().currentBattle, 12);
  assert.equal(active().completedBattles, undefined);
  assert.doesNotMatch(JSON.stringify(active()), /private/);
  task.optionValues = {
    ...options,
    吃苹果: { type: 'select', caseName: 'gold' },
    满羁绊自动喂梦火: { type: 'switch', value: true },
  };
  const paid = f.preview();
  assert.ok(paid.planId);
  assert.ok(paid.summaries[0].risks.includes('flame'));
  assert.ok(paid.summaries[0].risks.includes('apples'));
  task.optionValues.吃苹果 = { type: 'select', caseName: 'missing' };
  assert.equal(f.preview().planId, undefined);
});

test('pairing uses absolute package paths and an environment-only credential', () => {
  const token = 'a'.repeat(64);
  const cfg = pairingConfig('F:\\中文 空格\\MaaFgo.exe', 123, token);
  const srv = JSON.parse(cfg.claude).mcpServers.maafgo;
  assert.equal(srv.command, 'F:\\中文 空格\\python\\python.exe');
  assert.equal(srv.args.at(-1), 'F:\\中文 空格\\agent\\maafgo_mcp.py');
  assert.ok(!srv.args.includes(token));
  assert.equal(srv.env.MAAFGO_MCP_PID, '123');
  assert.equal(srv.env.MAAFGO_MCP_TOKEN, token);
  assert.ok(cfg.codex.includes('[mcp_servers.maafgo.env]'));
  assert.throws(() => pairingConfig('other.exe', 123, token));
});

test('a requested draft creates a separate tab only after confirmation, and stop follows that run', async () => {
  const f = player();
  f.tab.preActions = [{ enabled: true, program: 'unused.exe' }] as typeof f.tab.preActions;
  f.tab.schedulePolicies = [{ enabled: true }] as typeof f.tab.schedulePolicies;
  const original = JSON.stringify(f.tab);
  const request = { instanceId: 'b', tasks: [{ name: '截图' }, { name: '截图' }] };
  const plan = f.send('preview', request).data!;
  assert.ok(plan.temporary && plan.planId);
  assert.deepEqual(plan.tasks, ['截图', '截图']);
  assert.equal(f.state.instances.length, 2);
  const run = f.start(plan.planId).data!;
  assert.equal(f.state.instances.length, 2);
  assert.equal(f.dialogs[0]?.temporary, true);
  request.tasks[0].name = 'changed by caller';
  f.service.decide(run.runId, true);
  const temp = f.state.instances[2];
  assert.ok(temp.id.startsWith('mcp-'));
  assert.equal(temp.mcpSourceId, 'b');
  assert.deepEqual(
    temp.selectedTasks.map((t) => t.taskName),
    ['截图', '截图'],
  );
  assert.notEqual(temp.selectedTasks[0].id, temp.selectedTasks[1].id);
  assert.deepEqual(temp.savedDevice, f.tab.savedDevice);
  assert.notEqual(temp.savedDevice, f.tab.savedDevice);
  assert.equal(temp.schedulePolicies, undefined);
  assert.equal(temp.preActions, undefined);
  const control = f.starts[0];
  assert.equal(control.canSubmit(), true);
  assert.equal(f.service.reserved('b'), true);
  assert.equal(f.service.reserved(temp.id), true);
  f.accept();
  await setImmediate();
  control.onTask(1);
  const result = f.send('get_run', { runId: run.runId }).data!;
  assert.equal(result.instanceId, 'b');
  assert.equal(result.executionInstanceId, temp.id);
  assert.equal(result.taskCount, 2);
  assert.equal(result.currentTask, 2);
  f.send('stop', { runId: run.runId });
  assert.deepEqual(f.calls, ['start-' + temp.id, 'stop-' + temp.id + '-' + run.runId]);
  f.stopped();
  await setImmediate();
  assert.equal(JSON.stringify(f.tab), original);
  assert.equal(f.start(plan.planId).data?.status, 'stopped');
  assert.equal(f.state.instances.length, 3);
});

test('read-only, invalid, cancelled, busy and stale drafts cannot add tabs or submit', () => {
  const q = { instanceId: 'b', tasks: [{ name: '截图' }] };
  const read = player(false);
  const data = read.send('preview', q).data!;
  assert.ok(data.temporary && !data.planId);
  assert.equal(read.send('inspect', { instanceId: 'a', catalog: {} }).code, 'not_authorized');
  assert.equal(
    read.send('inspect', { instanceId: 'b', catalog: { query: '截图' } }).data?.total,
    1,
  );
  const f = player();
  assert.equal(f.send('preview', { ...q, tasks: [] }).code, 'invalid_draft');
  assert.equal(
    f.send('preview', { ...q, tasks: [...q.tasks, { name: 'unknown' }] }).code,
    'unknown_task',
  );
  const p = f.send('preview', q).data!;
  f.tab.name = 'different';
  assert.equal(f.start(p.planId).code, 'plan_changed');
  const pending = f.start(f.send('preview', q).data!.planId).data!;
  f.send('stop', { runId: pending.runId });
  f.service.decide(pending.runId, true);
  f.tab.isRunning = true;
  assert.equal(f.send('preview', q).data!.reason, 'device_busy');
  assert.equal(f.state.instances.length, 2);
  assert.deepEqual(f.calls, []);
  f.tab.isRunning = false;
  const next = f.start(f.send('preview', q).data!.planId, 'next').data!;
  f.service.decide(next.runId, true);
  const temp = f.state.instances[2];
  temp.selectedTasks.push({ ...temp.selectedTasks[0], id: 'other' });
  assert.equal(f.starts[0].canSubmit(), false);
});

test('multi-field templates keep dollar sequences, quotes, paths and other input placeholders literal', async () => {
  const { generateTaskPipelineOverride } = await server.ssrLoadModule(
    '/src/utils/pipelineOverride.ts',
  );
  const title = 'text $& $` $\' {body} \\ "quote"';
  const input = {
    taskName: '__MXU_NOTIFY__',
    optionValues: { __MXU_NOTIFY_OPTION__: { type: 'input', values: { title, body: 'hello' } } },
  };
  const [compiled] = JSON.parse(generateTaskPipelineOverride(input, null));
  assert.equal(compiled.MXU_NOTIFY.custom_action_param.title, title);
  assert.equal(compiled.MXU_NOTIFY.custom_action_param.body, 'hello');
});

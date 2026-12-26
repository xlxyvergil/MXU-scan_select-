import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import type { Instance, OptionValue, ProjectInterface } from '../src/types/interface';

// Use the same compiler as the desktop without connecting a controller.
const server = await createServer({
  configFile: false,
  appType: 'custom',
  server: { middlewareMode: true, hmr: false },
  optimizeDeps: { noDiscovery: true, include: [] },
  resolve: { alias: { '@': fileURLToPath(new URL('../src', import.meta.url)) } },
});
after(() => server.close());
const { reviewPlayerTask } = (await server.ssrLoadModule(
  '/src/services/playerPlan.ts',
)) as typeof import('../src/services/playerPlan');

const battle = '芥雏子学姐连续代打';
const pi: ProjectInterface = {
  interface_version: 2,
  name: 'MaaFgo',
  controller: [{ name: 'adb', type: 'Adb' }],
  resource: [{ name: 'jp', path: ['resource'] }],
  task: [
    { name: '截图', entry: 'shot' },
    { name: '自动抽护符', entry: 'tickets' },
    { name: '每日1石', entry: 'daily' },
    { name: '整理礼物盒', entry: 'box', option: ['整理礼物盒-贩卖大类'] },
    {
      name: battle,
      entry: 'repeat',
      option: ['原生自动战斗次数', '吃苹果', '原生自动战斗是否使用茶壶', '满羁绊自动喂梦火'],
    },
    { name: 'private', entry: 'file', option: ['file', 'scan', 'password'] },
  ],
  option: {
    原生自动战斗次数: {
      type: 'input',
      inputs: [{ name: 'battle_count', pipeline_type: 'int', default: '1', verify: '^\\d+$' }],
    },
    吃苹果: {
      type: 'select',
      cases: [
        { name: 'none' },
        { name: 'colorful', label: '彩苹果' },
        { name: 'gold', label: '金苹果' },
      ],
    },
    原生自动战斗是否使用茶壶: {
      type: 'select',
      default_case: 'Skip',
      cases: [{ name: 'No' }, { name: 'Skip' }, { name: 'Yes' }],
    },
    满羁绊自动喂梦火: {
      type: 'switch',
      cases: [{ name: 'No' }, { name: 'Yes', option: ['喂梦火号位'] }],
    },
    喂梦火号位: { type: 'checkbox', cases: [{ name: 'slot1' }, { name: 'slot2' }], min_count: 1 },
    '整理礼物盒-贩卖大类': {
      type: 'switch',
      cases: [{ name: 'No' }, { name: 'Yes', option: ['整理礼物盒-贩卖五星'] }],
    },
    '整理礼物盒-贩卖五星': { type: 'switch', cases: [{ name: 'No' }, { name: 'Yes' }] },
    file: { type: 'input', inputs: [{ name: 'path', input_type: 'file' }] },
    scan: {
      type: 'scan_select',
      scan_dir: 'dir',
      scan_filter: '*.json',
      cases: [{ name: 'private.json', label: 'secret-scan' }],
      pipeline_override: {},
    },
    password: { type: 'input', inputs: [{ name: 'key', password: true }] },
  },
};
const task = (taskName: string, optionValues: Record<string, OptionValue> = {}) => ({
  id: taskName,
  enabled: true,
  expanded: false,
  taskName,
  optionValues,
});
const review = (...selectedTasks: Instance['selectedTasks']) =>
  reviewPlayerTask(
    pi,
    { id: 'tab', name: 'tab', isRunning: false, selectedTasks },
    'adb',
    'jp',
    {},
  );
const count = (n: number) => ({ type: 'input' as const, values: { battle_count: String(n) } });

test('ordered queues retain duplicate actions, paid pulls, tickets, sale and built-ins', () => {
  const data = review(
    task('截图'),
    task('每日1石'),
    task('自动抽护符'),
    task('整理礼物盒', {
      '整理礼物盒-贩卖大类': { type: 'switch', value: true },
      '整理礼物盒-贩卖五星': { type: 'switch', value: true },
    }),
    { ...task('截图'), id: 'again', enabled: false, runOnce: true },
    task('__MXU_POWER__'),
    task('__MXU_KILLPROC__'),
  );
  assert.ok(data.valid);
  assert.deepEqual(data.tasks, [
    '截图',
    '每日1石',
    '自动抽护符',
    '整理礼物盒',
    '截图',
    '__MXU_POWER__',
    '__MXU_KILLPROC__',
  ]);
  assert.deepEqual(
    data.summaries.map((t) => t.risks),
    [[], ['paidQuartz'], ['tickets'], ['sale'], [], ['power'], ['killProcess']],
  );
  assert.equal(data.summaries[5].options[0].value, 'shutdown');
  assert.equal(data.localSummaries[5].options[0].value, '关机');
  assert.equal(data.summaries[3].options.length, 2);
  assert.equal(
    review(task('整理礼物盒', { '整理礼物盒-贩卖五星': { type: 'switch', value: true } }))
      .summaries[0].options.length,
    1,
  );
});

test('all approved battle settings are available; summaries reflect active defaults and limits', () => {
  const base = review(task(battle, { 喂梦火号位: { type: 'checkbox', caseNames: ['slot2'] } }));
  assert.ok(base.valid);
  assert.equal(base.plannedBattles, 1);
  assert.deepEqual(base.summaries[0].risks, ['ap', 'teapotUnchecked']);
  assert.ok(!base.summaries[0].options.some((o) => o.key === '喂梦火号位'));
  const custom = review(
    task(battle, {
      原生自动战斗次数: count(23),
      吃苹果: { type: 'select', caseName: 'colorful' },
      原生自动战斗是否使用茶壶: { type: 'select', caseName: 'Yes' },
      满羁绊自动喂梦火: { type: 'switch', value: true },
      喂梦火号位: { type: 'checkbox', caseNames: ['slot1'] },
    }),
  );
  assert.ok(custom.valid);
  assert.equal(custom.plannedBattles, 23);
  assert.deepEqual(custom.summaries[0].risks, ['ap', 'quartz', 'teapot', 'flame']);
  assert.deepEqual(
    custom.summaries[0].options.map((o) => o.value),
    ['23', '彩苹果', 'Yes', 'Yes', 'slot1'],
  );
  const capped = review(task(battle, { 原生自动战斗次数: count(1000) }));
  assert.equal(capped.plannedBattles, 999);
  assert.ok(capped.summaries[0].risks.includes('battleCount'));
  assert.equal(review(task(battle), task(battle)).plannedBattles, undefined);
});

test('only the local confirmation includes private inputs and exact executable arguments', () => {
  const result = review(
    task('private', {
      file: { type: 'input', values: { path: 'C:\\private\\plan.json' } },
      password: { type: 'input', values: { key: 'secret-password' } },
    }),
    task('__MXU_LAUNCH__', {
      __MXU_LAUNCH_OPTION__: {
        type: 'input',
        values: { program: 'C:\\private\\game.exe', args: '--a private-argument' },
      },
    }),
    task('__MXU_WEBHOOK__', {
      __MXU_WEBHOOK_OPTION__: { type: 'input', values: { url: 'https://private.test/' } },
    }),
    task('__MXU_NOTIFY__', {
      __MXU_NOTIFY_OPTION__: {
        type: 'input',
        values: { body: 'private-message', title: 'private-title' },
      },
    }),
  );
  assert.ok(result.valid);
  const { localSummaries, ...remote } = result;
  assert.doesNotMatch(
    JSON.stringify(remote),
    /secret-|private-|game\.exe|plan\.json|private\.test/,
  );
  assert.doesNotMatch(JSON.stringify(localSummaries), /secret-password/);
  assert.equal(localSummaries[0].options[0].value, 'C:\\private\\plan.json');
  assert.equal(localSummaries[0].options[1].value, 'secret-scan');
  assert.equal(localSummaries[1].options[0].value, 'C:\\private\\game.exe');
  assert.equal(localSummaries[1].options[1].value, '--a private-argument');
  assert.deepEqual(localSummaries[1].risks, ['launch']);
  assert.deepEqual(localSummaries[2].risks, ['webhook']);
});

test('empty, incompatible, malformed or invalid active selections are not silently skipped', () => {
  assert.equal(review().valid, false);
  assert.equal(review(task('截图'), task('unknown')).valid, false);
  assert.equal(
    review(task(battle, { 吃苹果: { type: 'select', caseName: 'removed' } })).valid,
    false,
  );
  assert.equal(
    review(task(battle, { 满羁绊自动喂梦火: { type: 'switch', value: true } })).valid,
    false,
  );
  assert.equal(review(task(battle, { 原生自动战斗次数: count(-1) })).valid, false);
  const tab: Instance = { id: 'x', name: 'x', isRunning: false, selectedTasks: [task('截图')] };
  const cn = { ...pi, task: [{ ...pi.task[0], resource: ['cn'] }] };
  assert.equal(reviewPlayerTask(cn, tab, 'adb', 'jp', {}).valid, false);
  tab.preActions = [{ enabled: true, program: 'sensitive.exe' }] as typeof tab.preActions;
  const result = reviewPlayerTask(pi, tab, 'adb', 'jp', {});
  assert.equal(result.valid, false);
  assert.equal(result.preActions, true);
  assert.doesNotMatch(JSON.stringify(result), /sensitive/);
});

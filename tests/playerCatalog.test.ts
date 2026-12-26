import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ProjectInterface } from '../src/types/interface';
import { CatalogError, compileDraft, inspectCatalog } from '../src/services/playerCatalog';

function fixture(): ProjectInterface {
  return {
    name: 'MaaFgo',
    interface_version: 2,
    controller: [{ name: 'phone', type: 'Adb', option: ['capture'] }],
    resource: [
      { name: 'CN', path: ['resource'], option: ['region'] },
      { name: 'JP', path: ['resource'] },
    ],
    task: [
      {
        name: '芥雏子学姐连续代打',
        label: '🔁 芥学姐连续代打',
        entry: 'private-entry',
        controller: ['phone'],
        option: ['count', 'apple', 'tea', 'flame', 'source', 'cfg', 'shortcut'],
        pipeline_override: { foo: { text: 'PRIVATE' } },
      },
      { name: 'paid', label: '💎 每日1石', entry: 'paid', resource: ['CN'] },
      { name: 'jp', entry: 'jp', resource: ['JP'] },
      { name: '截图', entry: 'shot' },
      { name: '__MXU_KILLPROC__', entry: 'shadow', option: ['stale'] },
    ],
    option: {
      capture: { type: 'switch', cases: [{ name: 'No' }, { name: 'Yes' }] },
      region: { type: 'select', cases: [{ name: 'cn' }] },
      count: {
        type: 'input',
        label: '战斗次数',
        inputs: [{ name: 'n', default: '1', pipeline_type: 'int', verify: '^[1-9][0-9]*$' }],
      },
      apple: {
        type: 'select',
        label: '是否吃苹果',
        cases: [
          { name: 'none', label: '不食用' },
          { name: 'colorful', label: '彩苹果', option: ['limit'] },
        ],
      },
      limit: { type: 'input', inputs: [{ name: 'max', default: '1', pipeline_type: 'int' }] },
      tea: {
        type: 'select',
        cases: [{ name: 'Skip' }, { name: 'No', label: '不使用' }, { name: 'Yes', label: '使用' }],
      },
      flame: {
        type: 'switch',
        default_case: 'No',
        cases: [
          { name: 'No', label: '关闭' },
          { name: 'Yes', label: '开启', option: ['slots'] },
        ],
      },
      slots: {
        type: 'checkbox',
        min_count: 1,
        max_count: 2,
        cases: [
          { name: 'first', label: '1号位', option: ['formation'] },
          { name: 'second' },
          { name: 'third' },
        ],
      },
      formation: { type: 'input', inputs: [{ name: 'id', pipeline_type: 'int', default: '2' }] },
      source: {
        type: 'scan_select',
        scan_dir: 'C:/PRIVATE',
        scan_filter: '*.json',
        pipeline_override: {},
        cases: [{ name: 'a.json' }, { name: 'b.json' }],
      },
      cfg: {
        type: 'input',
        inputs: [
          { name: 'text', default: 'PRIVATE', label: '文本' },
          { name: 'file', input_type: 'file', default: 'C:/PRIVATE' },
          { name: 'num', pipeline_type: 'int', default: '5' },
          { name: 'secret', password: true, default: 'PRIVATE' },
        ],
      },
      shortcut: { type: 'hotkey', hotkeys: [{ name: 'trigger' }] },
    },
  } as ProjectInterface;
}
const compile = (pi: ProjectInterface, options: Record<string, unknown>) =>
  compileDraft(pi, 'phone', 'CN', [{ name: '芥学姐连续代打', options }])[0];
const inspect = (pi: ProjectInterface, q: Parameters<typeof inspectCatalog>[3]) =>
  inspectCatalog(pi, 'phone', 'CN', q);
const fails = (code: string) => (error: unknown) =>
  error instanceof CatalogError && error.code === code;

test('catalog follows current resources, exposes active requirements and paginates large dynamic menus', () => {
  const pi = fixture();
  const list = inspect(pi, { pageSize: 50 });
  assert.equal(list.total, 9);
  assert.equal(list.items.filter((t) => t.name === '__MXU_KILLPROC__').length, 1);
  assert.equal(inspect(pi, { query: 'Webhook' }).total, 0);
  assert.equal(inspect(pi, { query: '每日' }).total, 1);
  assert.equal(inspect(pi, { query: 'jp' }).total, 0);
  assert.throws(
    () => compileDraft(pi, 'phone', 'CN', [{ name: 'jp' }]),
    fails('incompatible_task'),
  );
  assert.throws(
    () => compileDraft(pi, 'phone', 'CN', [{ name: '__MXU_WEBHOOK__' }]),
    fails('unknown_task'),
  );
  const task = '芥学姐连续代打';
  const info = inspect(pi, { task });
  assert.doesNotMatch(
    JSON.stringify([list, info]),
    /PRIVATE|private-entry|pipeline_override|scan_dir/,
  );
  assert.equal(info.items.find((i) => i.key === 'cfg')?.inputs.at(-1).localOnly, true);
  assert.deepEqual(info.items.find((i) => i.key === 'formation')?.parents, [
    { option: 'slots', case: 'first' },
  ]);
  const chosen = inspect(pi, { task, option: '是否吃苹果', query: '彩' });
  assert.deepEqual(chosen.items[0], { name: 'colorful', label: '彩苹果', options: ['limit'] });
  const scan = pi.option!.source;
  if (scan.type !== 'scan_select') throw Error();
  scan.cases = Array.from({ length: 2900 }, (_, i) => ({ name: 'team' + i }));
  const page = inspect(pi, { task, option: 'source', pageSize: 8, page: 2 });
  assert.equal(page.items.length, 8);
  assert.equal(page.total, 2900);
  assert.equal(page.items[0].name, 'team8');
  assert.equal(inspect(pi, { task, option: 'source', query: 'team2899' }).total, 1);
  scan.cases = [{ name: 'PRIVATE/team.json' }, { name: 'another/team.json' }];
  const entries = inspect(pi, { task, option: 'source' });
  assert.doesNotMatch(JSON.stringify(entries), /PRIVATE|another/);
  assert.throws(() => compile(pi, { source: 'team.json' }), fails('ambiguous_name'));
  assert.deepEqual(compile(pi, { source: entries.items[1].name }).optionValues.source, {
    type: 'select',
    caseName: 'another/team.json',
  });
  assert.throws(() => inspect(pi, { pageSize: 51 }), fails('invalid_draft'));
  assert.throws(() => inspect(pi, { option: 'cfg' }), fails('invalid_draft'));
});

test('ordered queues preserve repeated tasks, active children and mxu input semantics', () => {
  const pi = fixture();
  const tasks = compileDraft(pi, 'phone', 'CN', [
    { name: '每日1石' },
    {
      name: '芥学姐连续代打',
      options: {
        formation: 6,
        slots: ['second', '1号位'],
        flame: '开启',
        战斗次数: 20,
        是否吃苹果: '彩苹果',
        limit: '10',
        tea: '使用',
        source: 'b.json',
        cfg: { 文本: 'user text', file: 'local.json', num: 7 },
        shortcut: 'Ctrl+Alt+Q',
      },
    },
    { name: '截图' },
    { name: '截图' },
    {
      name: '__MXU_KILLPROC__',
      options: { __MXU_KILLPROC_SELF_OPTION__: false, __MXU_KILLPROC_NAME_OPTION__: 'example.exe' },
    },
    { name: '__MXU_SLEEP__', options: { __MXU_SLEEP_OPTION__: 3 } },
  ]);
  assert.deepEqual(
    tasks.map((t) => t.taskName),
    ['paid', '芥雏子学姐连续代打', '截图', '截图', '__MXU_KILLPROC__', '__MXU_SLEEP__'],
  );
  assert.equal(new Set(tasks.map((t) => t.id)).size, 6);
  const values = tasks[1].optionValues;
  assert.deepEqual(values.count, { type: 'input', values: { n: '20' } });
  assert.deepEqual(values.apple, { type: 'select', caseName: 'colorful' });
  assert.deepEqual(values.limit, { type: 'input', values: { max: '10' } });
  assert.deepEqual(values.slots, { type: 'checkbox', caseNames: ['first', 'second'] });
  assert.deepEqual(values.formation, { type: 'input', values: { id: '6' } });
  assert.deepEqual(values.capture, { type: 'switch', value: false });
  assert.deepEqual(values.region, { type: 'select', caseName: 'cn' });
  assert.deepEqual(values.source, { type: 'select', caseName: 'b.json' });
  assert.deepEqual(values.cfg, {
    type: 'input',
    values: { text: 'user text', file: 'local.json', num: '7', secret: 'PRIVATE' },
  });
  assert.deepEqual(values.shortcut, { type: 'hotkey', values: { trigger: 'Ctrl+Alt+Q' } });
  assert.deepEqual(Object.keys(tasks[4].optionValues), [
    '__MXU_KILLPROC_SELF_OPTION__',
    '__MXU_KILLPROC_NAME_OPTION__',
  ]);
  assert.ok(!('slots' in compile(pi, {}).optionValues));
});

test('invalid values, ambiguous choices and disabled branches never silently substitute defaults', () => {
  const pi = fixture();
  for (const options of [
    { flame: true },
    { flame: true, slots: ['first', 'first'] },
    { flame: true, slots: ['first', 'second', 'third'] },
    { count: 0 },
    { count: '2.5' },
    { count: '1,"other":true' },
    { cfg: { num: {} } },
    { cfg: { bad: 1 } },
    { source: '../file' },
    { tea: 'Maybe' },
    { shortcut: 'Ctrl++X' },
  ])
    assert.throws(() => compile(pi, options), fails('invalid_value'));
  assert.throws(() => compile(pi, { cfg: { secret: 'provided' } }), fails('private_option'));
  assert.throws(() => compile(pi, { slots: ['first'] }), fails('inactive_option'));
  assert.throws(() => compile(pi, { count: 2, 战斗次数: 4 }), fails('ambiguous_name'));
  assert.throws(() => compile(pi, { pipeline_override: {} }), fails('unknown_option'));
  assert.throws(() => compile(pi, JSON.parse('{"__proto__":{"x":1}}')), fails('invalid_draft'));
  assert.throws(
    () => compileDraft(pi, 'phone', 'CN', [{ name: '截图', entry: 'x' }] as never),
    fails('invalid_draft'),
  );
  assert.throws(
    () =>
      compileDraft(
        pi,
        'phone',
        'CN',
        Array.from({ length: 101 }, () => ({ name: '截图' })),
      ),
    fails('draft_too_large'),
  );
  assert.throws(
    () => compileDraft(pi, 'phone', 'CN', [{ name: '截图' }, { name: 'missing' }]),
    fails('unknown_task'),
  );
  const tea = pi.option!.tea;
  if (tea.type !== 'select') throw Error();
  tea.cases.push({ name: 'other', label: '使用' });
  assert.throws(() => compile(pi, { tea: '使用' }), fails('ambiguous_name'));
  tea.cases[0].option = ['tea'];
  assert.throws(() => compile(pi, {}), fails('invalid_catalog'));
});

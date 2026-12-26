/** Offline contract check against a MaaFGO checkout. Never creates a controller or starts tasks. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { compileDraft, inspectCatalog } from '../../src/services/playerCatalog';
import { createServer } from 'vite';
import { isTaskCompatible } from '../../src/stores/helpers';
import type { ProjectInterface, SelectedTask } from '../../src/types/interface';
import { getAllMxuSpecialTasks, MXU_WEBHOOK_TASK_NAME } from '../../src/types/specialTasks';

const root = process.argv[2];
assert.ok(root, 'Usage: node --import tsx tests/windows/maafgo_catalog.ts <MaaFGO assets>');
function read(file: string): ProjectInterface {
  return JSON.parse(readFileSync(resolve(root, file), 'utf8').replace(/^\uFEFF/, ''));
}
const pi = read('interface.json');
assert.equal(pi.name, 'MaaFgo');
pi.task ??= [];
pi.option ??= {};
for (const file of pi.import ?? []) {
  const imported = read(file);
  pi.task.push(...(imported.task ?? []));
  Object.assign(pi.option, imported.option);
}
const controller = pi.controller.find((item) => item.type === 'Adb')?.name;
assert.ok(controller && pi.resource.length);
const server = await createServer({
  configFile: false,
  appType: 'custom',
  server: { middlewareMode: true, hmr: false },
  optimizeDeps: { noDiscovery: true, include: [] },
  resolve: { alias: { '@': resolve('src') } },
});
try {
  const { reviewPlayerTask } = (await server.ssrLoadModule(
    '/src/services/playerPlan.ts',
  )) as typeof import('../../src/services/playerPlan');
  const { generateTaskPipelineOverride } = (await server.ssrLoadModule(
    '/src/utils/pipelineOverride.ts',
  )) as typeof import('../../src/utils/pipelineOverride');
  for (const { name: region } of pi.resource) {
    const wanted = new Set(
      pi.task.filter((t) => isTaskCompatible(t, controller, region)).map((t) => t.name),
    );
    for (const builtin of getAllMxuSpecialTasks()) wanted.add(builtin.taskName);
    wanted.delete(MXU_WEBHOOK_TASK_NAME);

    const review = (selectedTasks: SelectedTask[]) =>
      reviewPlayerTask(
        pi,
        { id: 'offline', name: region, isRunning: false, selectedTasks },
        controller,
        region,
        {},
      );
    const pipeline = (task: SelectedTask) =>
      JSON.parse(generateTaskPipelineOverride(task, pi, controller, region, {}));
    const seen = new Set<string>();
    for (let page = 1; ; ++page) {
      const data = inspectCatalog(pi, controller, region, { page });
      for (const item of data.items) {
        assert.ok('builtin' in item && !seen.has(item.name));
        seen.add(item.name);
        const tasks = compileDraft(pi, controller, region, [{ name: item.name }]);
        assert.ok(review(tasks).valid, region + ' / ' + item.name);
        pipeline(tasks[0]);
      }
      if (page * data.pageSize >= data.total) break;
    }
    assert.deepEqual(seen, wanted);

    for (const [count, label, apple] of [
      [3, '不食用', 'none'],
      [10, '金苹果', 'gold'],
    ] as const) {
      const tasks = compileDraft(pi, controller, region, [
        {
          name: '芥学姐连续代打',
          options: {
            战斗次数: count,
            是否吃苹果: label,
            是否使用茶壶: '不使用',
            满羁绊自动喂梦火: false,
          },
        },
        { name: '截图' },
      ]);
      const manual: SelectedTask = {
        id: 'manual',
        taskName: '芥雏子学姐连续代打',
        enabled: true,
        expanded: false,
        optionValues: {
          原生自动战斗次数: { type: 'input', values: { battle_count: String(count) } },
          吃苹果: { type: 'select', caseName: apple },
          原生自动战斗是否使用茶壶: { type: 'select', caseName: 'No' },
          满羁绊自动喂梦火: { type: 'switch', value: false },
        },
      };
      const checked = review(tasks);
      assert.ok(checked.valid);
      assert.deepEqual(checked.tasks, [manual.taskName, '截图']);
      assert.equal(checked.summaries[0].risks.includes('apples'), apple === 'gold');
      assert.deepEqual(pipeline(tasks[0]), pipeline(manual));
    }
    console.log(region, seen.size, 'tasks checked, manual battle settings match');
  }
} finally {
  await server.close();
}

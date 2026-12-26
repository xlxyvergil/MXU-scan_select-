import type {
  Instance,
  OptionDefinition,
  OptionValue,
  ProjectInterface,
  SelectedTask,
} from '../types/interface';
import { getMxuSpecialTask, MXU_SPECIAL_TASKS } from '../types/specialTasks';
import { createDefaultOptionValue, isTaskCompatible, sanitizeOptionValue } from '../stores/helpers';
import { findSwitchCase } from '../utils/optionHelpers';
import { generateTaskPipelineOverride } from '../utils/pipelineOverride';
import { filterTasksForRun } from '../utils/taskRunFilter';
import { displayCatalogLabel } from './playerCatalog';

export interface TaskSummary {
  name: string;
  options: { key: string; label: string; value: string }[];
  risks: string[];
}

export interface Confirmation {
  runId: string;
  instanceName: string;
  instanceId: string;
  resource: string;
  device: string;
  tasks: string[];
  temporary: boolean;
  summaries: TaskSummary[];
  expiresAt: number;
}

export interface PlayerGrant {
  instanceId: string;
  allowRun: boolean;
  sessionId: string;
}

const BATTLE = '芥雏子学姐连续代打';
const HIDDEN = '••••••';
const own = (obj: object, key: string) => Object.prototype.hasOwnProperty.call(obj, key);

// Advisory only. Availability comes from the project's actual definitions.
const taskRisks = new Map<string, string>([
  ['每日1石', 'paidQuartz'],
  ['自动抽护符', 'tickets'],
  ['常驻每日1抽', 'summon'],
  ['免费友情10连', 'summon'],
  ['种树', 'ap'],
  ['素材兑换', 'exchange'],
  ['强化从者', 'enhance'],
  ['技能升级', 'enhance'],
  ['被动升级', 'enhance'],
  ['__MXU_LAUNCH__', 'launch'],
  ['__MXU_WEBHOOK__', 'webhook'],
  ['__MXU_KILLPROC__', 'killProcess'],
  ['__MXU_POWER__', 'power'],
]);

function noteChoice(risks: Set<string>, key: string, choice: string) {
  const enabled = choice === 'Yes' || choice === 'on';
  if (key === '吃苹果' || key === 'apple_type' || /^苹果优先级[1-4]$/.test(key)) {
    if (choice === 'colorful') risks.add('quartz');
    else if (choice !== 'none' && choice !== 'custom') risks.add('apples');
  }
  if (key === '原生自动战斗是否使用茶壶') {
    if (choice === 'Skip') risks.add('teapotUnchecked');
    if (choice === 'Yes') risks.add('teapot');
  }
  if (key === '终章-背包满处理') {
    if (choice.includes('sell')) risks.add('sale');
    if (choice.includes('enhance')) risks.add('enhance');
  }
  if (key === '搓丸子-运行方式' && choice === 'test_servant') risks.add('enhance');
  if (!enabled) return;
  if (key === '满羁绊自动喂梦火') risks.add('flame');
  if (key === '主线-是否自动使用灵脉石') risks.add('revive');
  if (key === '深海电脑乐土-自动兑换') risks.add('exchange');
  if (key === '搓丸子-自动抽友情' || key === '整理礼物盒-无限池') risks.add('summon');
  if (key === '搓丸子-自动搓丸子' || key === '搓丸子-自动喂从者') risks.add('enhance');
  if (key.includes('贩卖') || key.startsWith('搓丸子-卖')) risks.add('sale');
}

function reviewOne(
  pi: ProjectInterface,
  task: SelectedTask,
  controller: string | undefined,
  resource: string | undefined,
  globals: Record<string, OptionValue>,
) {
  const name = task.taskName;
  const special = own(MXU_SPECIAL_TASKS, name) ? getMxuSpecialTask(name) : undefined;
  const def = special?.taskDef ?? pi.task.find((t) => t.name === name);
  const definitions = special?.optionDefs ?? pi.option ?? {};
  const risks = new Set<string>();
  const risk = taskRisks.get(name);
  if (risk) risks.add(risk);
  if (
    name === BATTLE ||
    /战斗$|副本|主线|free本|强化本|活动|冠位戴冠战|终章|迦勒底之门|地狱的试炼/.test(name)
  )
    risks.add('ap');
  const summary: TaskSummary = { name: def?.name ?? '', options: [], risks: [] };
  const local: TaskSummary = { name: def ? displayCatalogLabel(def) : '', options: [], risks: [] };
  let valid = !!def && isTaskCompatible(def, controller, resource);
  let plannedBattles: number | undefined;
  const append = (key: string, label: string, value: string, display = value) => {
    summary.options.push({ key, label, value });
    local.options.push({ key, label, value: display });
  };
  // MXU merges built-in command fields into a single custom_action_param.
  // The player's approval must cover the actual program and arguments.
  const params = special
    ? JSON.parse(generateTaskPipelineOverride(task, pi))[0]?.[special.entry]?.custom_action_param
    : undefined;

  function visit(keys: string[], saved: Record<string, OptionValue>, global = false) {
    const seen = new Set<string>();
    function collect(key: string) {
      if (seen.has(key)) return;
      seen.add(key);
      const opt: OptionDefinition | undefined = own(definitions, key)
        ? definitions[key]
        : undefined;
      if (!opt) {
        valid = false;
        return;
      }
      if (
        (opt.controller?.length && !opt.controller.includes(controller ?? '')) ||
        (opt.resource?.length && !opt.resource.includes(resource ?? ''))
      )
        return;
      // Global settings without task effects (e.g. editor model and API key)
      // do not belong in a run summary, even on the desktop.
      if (
        global &&
        !('pipeline_override' in opt && opt.pipeline_override) &&
        !('cases' in opt && opt.cases.some((c) => c.option?.length || c.pipeline_override))
      )
        return;
      const label = displayCatalogLabel({ name: key, label: opt.label });
      const stored = own(saved, key) ? saved[key] : undefined;
      const emptyScan =
        opt.type === 'scan_select' &&
        !opt.cases?.length &&
        (!stored || (stored.type === 'select' && stored.caseName === ''));
      const value =
        stored && !emptyScan
          ? sanitizeOptionValue(key, stored, definitions, () => {
              valid = false;
            })
          : createDefaultOptionValue(opt);
      if (!value) {
        valid = false;
        return;
      }

      if (
        (opt.type === 'input' || opt.type === 'hotkey') &&
        (value.type === 'input' || value.type === 'hotkey')
      ) {
        const fields = opt.type === 'input' ? opt.inputs : opt.hotkeys;
        for (const field of fields) {
          const text = value.values[field.name] ?? field.default ?? '';
          if (typeof text !== 'string') {
            valid = false;
            continue;
          }
          const hidden =
            ('password' in field && field.password) ||
            /password|token|secret|api[_ -]?key|密钥|密码/i.test(key + ' ' + field.name);
          const number = 'pipeline_type' in field && field.pipeline_type === 'int';
          const integer =
            number && /^-?(0|[1-9]\d*)$/.test(text) && Number.isSafeInteger(Number(text));
          const fieldLabel = fields.length > 1 ? displayCatalogLabel(field) : label;
          if (number && text && !integer) valid = false;
          if ('verify' in field && typeof field.verify === 'string' && text) {
            try {
              if (!new RegExp(field.verify).test(text)) valid = false;
            } catch {
              valid = false;
            }
          }
          if (special && params?.[field.name] !== (number ? Number(text) : text)) valid = false;
          if (key === '原生自动战斗次数' && field.name === 'battle_count' && integer && !hidden) {
            // auto_battle_repeat_action._parse_battle_count normalizes the game request.
            const actual = Math.max(1, Math.min(Number(text), 999));
            if (name === BATTLE) plannedBattles = actual;
            if (actual !== Number(text)) {
              risks.add('battleCount');
              append(key, fieldLabel, text + ' → ' + actual);
              continue;
            }
          }
          append(key, fieldLabel, integer && !hidden ? text : HIDDEN, hidden ? HIDDEN : text);
        }
        return;
      }
      if (emptyScan) {
        append(key, label, HIDDEN, '');
        return;
      }
      if (!('cases' in opt) || !opt.cases) {
        valid = false;
        return;
      }
      const names =
        value.type === 'checkbox'
          ? value.caseNames
          : value.type === 'select'
            ? [value.caseName]
            : value.type === 'switch' && typeof value.value === 'boolean'
              ? [findSwitchCase(opt.cases, value.value)?.name]
              : [];
      const choices = opt.cases.filter((c) => names.includes(c.name));
      if (opt.type === 'checkbox') {
        if (choices.length < (opt.min_count ?? 0) || choices.length > (opt.max_count ?? Infinity))
          valid = false;
      } else if (choices.length !== 1) valid = false;
      if (choices.length !== names.length) valid = false;
      const shown = choices.map(displayCatalogLabel).join('、');
      const remote =
        opt.type === 'scan_select'
          ? HIDDEN
          : special
            ? choices.map((c) => c.name).join(', ')
            : shown;
      append(key, label, remote, shown);
      for (const choice of choices) {
        noteChoice(risks, key, choice.name);
        for (const child of choice.option ?? []) collect(child);
      }
    }
    keys.forEach(collect);
  }
  if (def && !special) visit(pi.global_option ?? [], globals, true);
  if (def)
    visit(
      [
        ...(special ? [] : (pi.resource.find((r) => r.name === resource)?.option ?? [])),
        ...(special ? [] : (pi.controller.find((c) => c.name === controller)?.option ?? [])),
        ...(def.option ?? []),
      ],
      task.optionValues,
    );
  summary.risks = local.risks = [...risks];
  return { summary, local, valid, plannedBattles };
}

export function reviewPlayerTask(
  pi: ProjectInterface,
  tab: Instance,
  controller: string | undefined,
  resource: string | undefined,
  globals: Record<string, OptionValue>,
) {
  const selected = filterTasksForRun(tab.selectedTasks);
  const preActions = !!tab.preActions?.some((a) => a.enabled);
  const reviewed = selected.map((t) => reviewOne(pi, t, controller, resource, globals));
  return {
    tasks: reviewed.map((t) => t.summary.name),
    taskCount: selected.length,
    preActions,
    summaries: reviewed.map((t) => t.summary),
    localSummaries: reviewed.map((t) => t.local),
    plannedBattles: reviewed.length === 1 ? reviewed[0].plannedBattles : undefined,
    valid: !!selected.length && !preActions && reviewed.every((t) => t.valid),
  };
}

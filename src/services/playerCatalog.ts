import i18n from 'i18next';
import zhCN from '../i18n/locales/zh-CN';
import { createDefaultOptionValue, isTaskCompatible } from '../stores/helpers';
import type {
  CaseItem,
  InputItem,
  OptionDefinition,
  OptionValue,
  ProjectInterface,
  SelectedTask,
  TaskItem,
} from '../types/interface';
import { getAllMxuSpecialTasks, getMxuInputUi, MXU_WEBHOOK_TASK_NAME } from '../types/specialTasks';
import { findSwitchCase, getSelectedCasesWithOptions } from '../utils/optionHelpers';

export type DraftTask = { name: string; options?: Record<string, unknown> };
export type CatalogQuery = {
  task?: string;
  option?: string;
  query?: string;
  page?: number;
  pageSize?: number;
};

export class CatalogError extends Error {
  constructor(
    public readonly code: string,
    public readonly field?: string,
  ) {
    super(code);
  }
}

type Entry = {
  def: TaskItem;
  definitions: Record<string, OptionDefinition>;
  builtin: boolean;
  roots: string[];
};
type Parent = { option: string; case: string };
type Named = { name: string; label?: string };

const own = (obj: object, key: string) => Object.prototype.hasOwnProperty.call(obj, key);
const safe = (key: string) => !!key && key !== 'prototype' && !own(Object.prototype, key);

function record(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return (proto === Object.prototype || proto === null) && Object.keys(value).every(safe);
}

function label(item: Named): string {
  const value = item.label || item.name;
  // MaaFGO's PI translation keys use the Chinese caption as their fallback.
  if (item.label?.startsWith('$')) return item.label.slice(1) || item.name;
  if (!value.startsWith('specialTask.')) return value;
  if (i18n.isInitialized && i18n.exists(value)) return i18n.t(value);
  // The catalog can also be evaluated before the desktop translation service starts.
  let text: unknown = zhCN;
  for (const part of value.split('.')) {
    if (!text || typeof text !== 'object' || !own(text, part)) return item.name;
    text = (text as Record<string, unknown>)[part];
  }
  return typeof text === 'string' ? text : item.name;
}

export { label as displayCatalogLabel };

// A recursive scan can include relative folders. Keep the full path only in
// MXU. Disambiguate same-named files without sending directory components.
function choice(def: OptionDefinition, item: CaseItem, index: number) {
  if (def.type !== 'scan_select') return { name: item.name, label: label(item) };
  const basename = item.name.split(/[\\/]/).pop()!;
  const name = basename === item.name ? basename : '#' + (index + 1) + ' ' + basename;
  return { name, label: basename };
}

function plain(value: string) {
  return value.trim().replace(/^[\p{Extended_Pictographic}\u200D\uFE0F\s]+/u, '') || value.trim();
}

function resolve<T extends Named>(items: T[], input: unknown, code: string, field?: string): T {
  if (typeof input !== 'string' || !input.trim()) throw new CatalogError(code, field);
  const exact = items.filter((item) => item.name === input);
  const matches = exact.length
    ? exact
    : items.filter((item) => plain(label(item)) === plain(input));
  if (!matches.length) throw new CatalogError(code, field);
  if (matches.length !== 1) throw new CatalogError('ambiguous_name', field);
  return matches[0];
}

// Keep the same registry precedence as the toolbar. MaaFGO's preset declares
// __MXU_KILLPROC__ too. Webhook is retained for loading old tabs only.
function catalog(pi: ProjectInterface, controller?: string, resource?: string) {
  const builtin = getAllMxuSpecialTasks();
  const reserved = new Set(builtin.map((t) => t.taskName));
  const common = [
    ...(pi.resource.find((r) => r.name === resource)?.option ?? []),
    ...(pi.controller.find((c) => c.name === controller)?.option ?? []),
  ];
  const entries = new Map<string, Entry>();
  const add = (def: TaskItem, definitions: Record<string, OptionDefinition>, special: boolean) => {
    if (!safe(def.name) || entries.has(def.name)) throw new CatalogError('invalid_catalog');
    const roots = [...new Set([...(special ? [] : common), ...(def.option ?? [])])];
    entries.set(def.name, { def, definitions, builtin: special, roots });
  };
  for (const def of pi.task) if (!reserved.has(def.name)) add(def, pi.option ?? {}, false);
  for (const item of builtin)
    if (item.taskName !== MXU_WEBHOOK_TASK_NAME) add(item.taskDef, item.optionDefs, true);

  const find = (name: string) => {
    const def =
      entries.get(name)?.def ??
      resolve(
        [...entries.values()].map((e) => e.def),
        name,
        'unknown_task',
      );
    if (!isTaskCompatible(def, controller, resource)) throw new CatalogError('incompatible_task');
    return entries.get(def.name)!;
  };
  function visible(def: OptionDefinition) {
    return (
      (!def.controller?.length || (!!controller && def.controller.includes(controller))) &&
      (!def.resource?.length || (!!resource && def.resource.includes(resource)))
    );
  }
  return { entries, find, visible };
}

function definition(entry: Entry, key: string) {
  if (!safe(key) || !own(entry.definitions, key)) throw new CatalogError('invalid_catalog');
  return entry.definitions[key];
}

function fields(def: OptionDefinition): InputItem[] {
  if (def.type === 'input') return def.inputs;
  if (def.type === 'hotkey') return def.hotkeys;
  return [];
}

function optionInfo(key: string, def: OptionDefinition) {
  const base = { key, label: label({ name: key, label: def.label }), type: def.type ?? 'select' };
  if ('cases' in def) {
    const value = createDefaultOptionValue(def);
    const preset =
      value.type === 'select'
        ? value.caseName
        : value.type === 'checkbox'
          ? value.caseNames
          : value.type === 'switch'
            ? value.value
            : undefined;
    return {
      ...base,
      caseCount: def.cases?.length ?? 0,
      default: def.type === 'scan_select' ? undefined : preset,
      ...(def.type === 'checkbox' && { minCount: def.min_count ?? 0, maxCount: def.max_count }),
    };
  }
  // No text defaults, scan directories, file paths, commands or PI overrides.
  return {
    ...base,
    inputs: fields(def).map((f) => ({
      name: f.name,
      label: label(f),
      type: f.input_type ?? f.pipeline_type ?? def.type,
      ...(f.password ? { localOnly: true } : { verify: f.verify }),
    })),
  };
}

function optionLinks(entry: Entry, visible: (def: OptionDefinition) => boolean) {
  const links = new Map<string, Parent[]>();
  const enqueue = (key: string, parent?: Parent) => {
    const def = definition(entry, key);
    if (!visible(def)) return;
    if (!links.has(key)) links.set(key, []);
    if (parent) links.get(key)!.push(parent);
  };
  for (const key of entry.roots) enqueue(key);
  for (const key of links.keys()) {
    const def = entry.definitions[key];
    if ('cases' in def)
      for (const [index, item] of (def.cases ?? []).entries())
        for (const child of item.option ?? [])
          enqueue(child, { option: key, case: choice(def, item, index).name });
  }
  return links;
}

export function inspectCatalog(
  pi: ProjectInterface,
  controller: string | undefined,
  resource: string | undefined,
  query: CatalogQuery = {},
) {
  const { task, option, query: search = '', page = 1, pageSize = 20 } = query;
  if (
    !Number.isSafeInteger(page) ||
    page < 1 ||
    !Number.isSafeInteger(pageSize) ||
    pageSize < 1 ||
    pageSize > 50 ||
    typeof search !== 'string' ||
    (option !== undefined && task === undefined)
  )
    throw new CatalogError('invalid_draft');
  const needle = search.trim().toLowerCase();
  const slice = <T extends { name?: string; key?: string; label: string }>(items: T[]) => {
    const filtered = needle
      ? items.filter((i) => [i.name, i.key, i.label].some((v) => v?.toLowerCase().includes(needle)))
      : items;
    return {
      page,
      pageSize,
      total: filtered.length,
      items: filtered.slice((page - 1) * pageSize, page * pageSize),
    };
  };
  const { entries, find, visible } = catalog(pi, controller, resource);
  if (task === undefined) {
    return slice(
      [...entries.values()]
        .filter((e) => isTaskCompatible(e.def, controller, resource))
        .map((e) => ({
          name: e.def.name,
          label: label(e.def),
          builtin: e.builtin,
          options: e.roots.filter((key) => visible(definition(e, key))),
        })),
    );
  }
  const entry = find(task);
  // Traverse all branches for discovery. Compilation traverses only active branches.
  const links = optionLinks(entry, visible);
  const meta = { task: entry.def.name, label: label(entry.def) };
  if (option === undefined) {
    return {
      ...meta,
      ...slice(
        [...links].map(([key, parents]) => ({
          ...optionInfo(key, entry.definitions[key]),
          parents,
        })),
      ),
    };
  }
  const key = links.has(option)
    ? option
    : resolve(
        [...links.keys()].map((name) => ({ name, label: entry.definitions[name].label })),
        option,
        'unknown_option',
      ).name;
  const def = definition(entry, key);
  const cases = 'cases' in def ? (def.cases ?? []) : [];
  return {
    ...meta,
    option: optionInfo(key, def),
    parents: links.get(key),
    ...slice(
      cases.map((item, index) => ({
        ...choice(def, item, index),
        options: item.option?.filter((k) => links.has(k)) ?? [],
      })),
    ),
  };
}

function inputValue(key: string, field: InputItem, raw: unknown, hotkey: boolean): string {
  if (field.password) throw new CatalogError('private_option', key);
  if (typeof raw !== 'string' && !(typeof raw === 'number' && Number.isFinite(raw)))
    throw new CatalogError('invalid_value', key);
  let text = String(raw);
  if (text.includes('\0')) throw new CatalogError('invalid_value', key);
  if (field.verify && text) {
    let pattern: RegExp;
    try {
      pattern = new RegExp(field.verify);
    } catch {
      throw new CatalogError('invalid_catalog', key);
    }
    if (!pattern.test(text)) throw new CatalogError('invalid_value', key);
  }
  if (field.pipeline_type === 'int') {
    // The existing compiler substitutes integers into JSON without quoting them.
    if (!/^-?\d+$/.test(text) || !Number.isSafeInteger(Number(text)))
      throw new CatalogError('invalid_value', key);
    text = String(Number(text));
  }
  if (field.pipeline_type === 'bool' && !/^(true|false|0|1|yes|no|y|n)$/i.test(text))
    throw new CatalogError('invalid_value', key);
  if (
    (field.input_type === 'time' || getMxuInputUi(key, field.name)?.timePicker) &&
    !/^([01]\d|2[0-3]):[0-5]\d$/.test(text)
  )
    throw new CatalogError('invalid_value', key);
  if (hotkey && text && !/^(?:(?:ctrl|alt|meta|shift)\+){0,3}[^+\s]+$/i.test(text))
    throw new CatalogError('invalid_value', key);
  return text;
}

function decode(key: string, def: OptionDefinition, raw: unknown): OptionValue {
  if (def.type === 'input' || def.type === 'hotkey') {
    const inputs = fields(def);
    const supplied = record(raw)
      ? raw
      : inputs.length === 1
        ? { [inputs[0].name]: raw }
        : undefined;
    if (!supplied || !Object.keys(supplied).length) throw new CatalogError('invalid_value', key);
    const values = Object.fromEntries(inputs.map((f) => [f.name, f.default ?? '']));
    const seen = new Set<string>();
    for (const [name, value] of Object.entries(supplied)) {
      const field = resolve(inputs, name, 'invalid_value', key);
      if (!safe(field.name) || seen.has(field.name)) throw new CatalogError('invalid_value', key);
      seen.add(field.name);
      values[field.name] = inputValue(key, field, value, def.type === 'hotkey');
    }
    return { type: def.type, values };
  }
  if (def.type === 'scan_select') {
    const aliases = (def.cases ?? []).map((item, index) => ({
      ...choice(def, item, index),
      original: item.name,
    }));
    return { type: 'select', caseName: resolve(aliases, raw, 'invalid_value', key).original };
  }
  const select = (name: unknown): CaseItem => resolve(def.cases ?? [], name, 'invalid_value', key);
  if (def.type === 'checkbox') {
    if (!Array.isArray(raw)) throw new CatalogError('invalid_value', key);
    const chosen = new Set(raw.map((item) => select(item).name));
    if (chosen.size !== raw.length) throw new CatalogError('invalid_value', key);
    return {
      type: 'checkbox',
      caseNames: def.cases.filter((c) => chosen.has(c.name)).map((c) => c.name),
    };
  }
  if (def.type === 'switch') {
    const value = typeof raw === 'boolean' ? raw : select(raw) === findSwitchCase(def.cases, true);
    const selected = findSwitchCase(def.cases, value);
    if (!selected || (typeof raw !== 'boolean' && select(raw) !== selected))
      throw new CatalogError('invalid_value', key);
    return { type: 'switch', value };
  }
  return { type: 'select', caseName: select(raw).name };
}

export function compileDraft(
  pi: ProjectInterface,
  controller: string | undefined,
  resource: string | undefined,
  tasks: DraftTask[],
): SelectedTask[] {
  if (!Array.isArray(tasks) || !tasks.length) throw new CatalogError('invalid_draft');
  if (tasks.length > 100) throw new CatalogError('draft_too_large');
  const { find, visible } = catalog(pi, controller, resource);
  return tasks.map((task) => {
    if (
      !record(task) ||
      typeof task.name !== 'string' ||
      Object.keys(task).some((k) => k !== 'name' && k !== 'options')
    )
      throw new CatalogError('invalid_draft');
    const entry = find(task.name);
    const supplied = task.options === undefined ? {} : task.options;
    if (!record(supplied)) throw new CatalogError('invalid_draft');
    const keys = Object.keys(supplied);
    const aliases = new Map<string, string[]>();
    for (const key of keys) {
      const caption = plain(key);
      if (!aliases.has(caption)) aliases.set(caption, []);
      aliases.get(caption)!.push(key);
    }
    let links: ReturnType<typeof optionLinks> | undefined;
    const consumed = new Set<string>();
    const optionValues: Record<string, OptionValue> = {};
    const visiting = new Set<string>();
    function visit(key: string) {
      if (visiting.has(key)) throw new CatalogError('invalid_catalog');
      const def = definition(entry, key);
      if (!visible(def) || own(optionValues, key)) return;
      visiting.add(key);
      const caption = plain(label({ name: key, label: def.label }));
      // An unrelated task can have an internal key equal to this option's
      // caption. Only give canonical keys priority within this task's scope.
      const matches = (aliases.get(caption) ?? []).filter(
        (k) =>
          k !== key &&
          (!own(entry.definitions, k) || !(links ??= optionLinks(entry, visible)).has(k)),
      );
      if (own(supplied, key)) matches.push(key);
      if (matches.length > 1 || consumed.has(matches[0]))
        throw new CatalogError('ambiguous_name', key);
      const suppliedKey = matches[0];
      if (!suppliedKey && def.type === 'scan_select' && !def.cases?.length) {
        visiting.delete(key);
        return;
      }
      if (suppliedKey) consumed.add(suppliedKey);
      const value = suppliedKey
        ? decode(key, def, supplied[suppliedKey])
        : createDefaultOptionValue(def);
      if (
        def.type === 'checkbox' &&
        value.type === 'checkbox' &&
        (value.caseNames.length < (def.min_count ?? 0) ||
          value.caseNames.length > (def.max_count ?? Infinity))
      )
        throw new CatalogError('invalid_value', key);
      optionValues[key] = value;
      for (const item of getSelectedCasesWithOptions(def, value))
        for (const child of item.option ?? []) visit(child);
      visiting.delete(key);
    }
    for (const key of entry.roots) visit(key);
    for (const key of keys)
      if (!consumed.has(key)) {
        if (own(entry.definitions, key)) throw new CatalogError('inactive_option', key);
        throw new CatalogError('unknown_option');
      }
    return {
      id: crypto.randomUUID(),
      taskName: entry.def.name,
      enabled: true,
      expanded: false,
      optionValues,
    };
  });
}

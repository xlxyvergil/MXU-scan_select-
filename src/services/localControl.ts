import type { AppState } from '../stores/types';
import type { Instance } from '../types/interface';
import { filterTasksForRun } from '../utils/taskRunFilter';
import type { RunHistoryResult } from './runHistoryService';
import { reviewPlayerTask, type PlayerGrant, type Confirmation } from './playerPlan';
import {
  CatalogError,
  compileDraft,
  inspectCatalog,
  type CatalogQuery,
  type DraftTask,
} from './playerCatalog';

type Grant = { instanceId: string; task: string } | PlayerGrant | null;
export interface ControlMessage {
  ticket: number;
  expiresAt: number;
  grant: Grant;
  request: {
    requestId: string;
    command: 'context' | 'inspect' | 'preview' | 'start' | 'get_run' | 'stop';
    catalog?: CatalogQuery;
    tasks?: DraftTask[];
    planId?: string;
    instanceId?: string;
    runId?: string;
  };
}
type Status = 'awaiting_confirmation' | 'starting' | 'running' | 'stopping' | RunHistoryResult;
interface Run {
  instanceId: string;
  executionInstanceId?: string;
  temporary?: boolean;
  taskCount?: number;
  currentTask?: number;
  runId: string;
  status: Status;
  reason?: string;
  task?: string;
  plannedBattles?: number;
  currentBattle?: number;
}

interface Plan {
  id: string;
  expiresAt: number;
  before: string;
  project: ControlState['projectInterface'];
  draft?: Instance;
}

export interface LocalStart {
  runId: string;
  player: boolean;
  onTask: (index: number) => void;
  canSubmit: () => boolean;
  submitting: () => void;
  onFocus: (content: string) => void;
  finish: (result: RunHistoryResult) => void;
}
export type ControlState = Pick<
  AppState,
  | 'configPersistenceReady'
  | 'projectInterface'
  | 'instances'
  | 'selectedController'
  | 'selectedResource'
  | 'instanceConnectionStatus'
  | 'instanceStarting'
  | 'globalOptionValues'
>;
interface Scheduler {
  state(): ControlState;
  start(instance: Instance, control: LocalStart): Promise<boolean>;
  stop(instanceId: string, runId: string): Promise<boolean>;
  confirm?(pending: Confirmation | null): void;
  openTemporary?(draft: Instance): Instance;
}

function target(state: ControlState, tab: Instance) {
  const pi = state.projectInterface;
  const controller =
    state.selectedController[tab.id] || tab.controllerName || pi?.controller[0]?.name;
  const resource = state.selectedResource[tab.id] || tab.resourceName || pi?.resource[0]?.name;
  const type = pi?.controller.find((c) => c.name === controller)?.type;
  const saved = tab.savedDevice;
  // No first-device fallback, deferred window selection or name-only ADB matches.
  const device =
    type === 'Adb' && saved?.adbDeviceName && saved.adbDeviceAddress
      ? 'adb:' + saved.adbDeviceAddress
      : type === 'Win32' && saved?.windowName && !saved.deferredWin32Target
        ? 'window:' + saved.windowName
        : null;
  return { controller, resource, device };
}

function blocked(state: ControlState, tab: Instance, grant: Grant, submitting = false) {
  if (!grant || (tab.mcpSourceId ?? tab.id) !== grant.instanceId) return 'not_authorized';
  if (tab.isRunning || (!submitting && state.instanceStarting[tab.id])) return 'busy';
  const { device, resource } = target(state, tab);
  if (!device || !state.projectInterface?.resource.some((r) => r.name === resource))
    return 'target_required';
  if (
    state.instances.some(
      (other) =>
        other.id !== tab.id &&
        (other.isRunning || state.instanceStarting[other.id]) &&
        target(state, other).device === device,
    )
  )
    return 'device_busy';
  if ('task' in grant) {
    const tasks = filterTasksForRun(tab.selectedTasks);
    if (
      tasks.length !== 1 ||
      tasks[0].taskName !== grant.task ||
      !state.projectInterface.task.some((def) => def.name === grant.task) ||
      tab.preActions?.some((a) => a.enabled)
    )
      return 'queue_not_allowed';
  } else {
    if (!grant.allowRun) return 'not_authorized';
    if (!review(state, tab).valid) return 'queue_not_allowed';
  }
  return null;
}

function review(state: ControlState, tab: Instance) {
  const { controller, resource } = target(state, tab);
  return reviewPlayerTask(
    state.projectInterface!,
    tab,
    controller,
    resource,
    state.globalOptionValues,
  );
}

function makeDraft(state: ControlState, source: Instance, tasks: DraftTask[]): Instance {
  const { controller, resource } = target(state, source);
  return {
    id: 'mcp-' + crypto.randomUUID(),
    name: '',
    mcpSourceId: source.id,
    controllerName: controller,
    resourceName: resource,
    savedDevice: source.savedDevice && { ...source.savedDevice },
    isRunning: false,
    selectedTasks: compileDraft(state.projectInterface!, controller, resource, tasks),
  };
}

function bounded<T extends object>(data: T) {
  // Reserve space for the envelope and reject an oversized preview before it
  // becomes executable. Never silently truncate a queue or a payment warning.
  if (new TextEncoder().encode(JSON.stringify(data)).length > 900 * 1024)
    throw new CatalogError('preview_too_large');
  return { data };
}

function snapshot(state: ControlState, tab: Instance) {
  return JSON.stringify([
    target(state, tab),
    tab.name,
    tab.savedDevice?.adbDeviceName,
    tab.preActions,
    state.globalOptionValues,
    filterTasksForRun(tab.selectedTasks).map((t) => [
      t.id,
      t.taskName,
      t.optionValues,
      t.enabled,
      t.runOnce,
    ]),
  ]);
}

function ended(run: Run) {
  return run.status === 'stopped' || run.status === 'succeeded' || run.status === 'failed';
}

/** One in-flight run per explicitly granted desktop session. Only reviewed summaries
 * are returned. Raw tab settings, device addresses, logs and screenshots stay local. */
export class LocalControl {
  private readonly requests = new Map<string, Run>();
  private current?: Run;
  private interrupt?: { run: Run; stop: () => void };
  private session?: string;
  private plans = new Map<string, Plan>();
  private usedPlans = new Map<string, string>();
  private pending?: { run: Run; plan: Plan; grant: PlayerGrant; expiresAt: number };

  constructor(private readonly scheduler: Scheduler) {}

  // A re-pair starts a new address space for previews and runs. Already submitted
  // work stays under the player's control in MXU, including the manual Stop button.
  setSession(id?: string) {
    this.session = id;
    if (this.pending) this.decide(this.pending.run.runId, false);
    this.plans.clear();
    this.usedPlans.clear();
    this.requests.clear();
    this.current = undefined;
  }

  decide(runId: string, allow: boolean) {
    const pending = this.pending;
    if (!pending || pending.run.runId !== runId) return;
    this.pending = undefined;
    this.scheduler.confirm?.(null);
    const { run, grant, plan, expiresAt } = pending;
    if (!allow || Date.now() >= expiresAt || grant.sessionId !== this.session) {
      run.status = 'stopped';
      run.reason = Date.now() >= expiresAt ? 'confirmation_expired' : 'declined';
      return;
    }
    const state = this.scheduler.state();
    const source = state.instances.find((t) => t.id === run.instanceId);
    run.status = 'failed';
    run.reason = 'plan_changed';
    if (
      !source ||
      !state.configPersistenceReady ||
      state.projectInterface !== plan.project ||
      snapshot(state, source) !== plan.before ||
      blocked(state, plan.draft ?? source, grant)
    )
      return;
    let tab = source;
    if (plan.draft) {
      run.reason = 'temporary_failed';
      if (!this.scheduler.openTemporary) return;
      try {
        tab = this.scheduler.openTemporary(plan.draft);
      } catch {
        return;
      }
      if (tab.id !== plan.draft.id || tab.mcpSourceId !== source.id) return;
      run.executionInstanceId = tab.id;
    }
    delete run.reason;
    run.status = 'starting';
    this.launch(this.scheduler.state(), tab, grant, run);
  }

  reserved(instanceId: string) {
    const run = this.current;
    if (!run || ended(run) || run.status === 'awaiting_confirmation') return false;
    const id = run.executionInstanceId ?? run.instanceId;
    if (instanceId === id) return true;
    const state = this.scheduler.state();
    const busy = state.instances.find((t) => t.id === id);
    const tab = state.instances.find((t) => t.id === instanceId);
    const device = busy && target(state, busy).device;
    return !!tab && !!device && device === target(state, tab).device;
  }

  dispatch(message: ControlMessage) {
    try {
      return this.handle(message);
    } catch (error) {
      if (error instanceof CatalogError) return { code: error.code, field: error.field };
      throw error;
    }
  }

  private handle({ request, expiresAt, grant }: ControlMessage) {
    if (expiresAt <= Date.now()) return { code: 'expired' };
    const state = this.scheduler.state();
    const { command, runId, requestId, planId } = request;
    const player = grant && 'sessionId' in grant ? grant : null;
    const instanceId = player && command === 'start' ? player.instanceId : request.instanceId;
    if (player && (player.sessionId !== this.session || state.projectInterface?.name !== 'MaaFgo'))
      return { code: 'not_authorized' };
    // During a configuration refresh, existing runs must still be cancellable.
    if (command !== 'stop' && command !== 'get_run' && !state.configPersistenceReady)
      return { code: 'not_ready' };
    if (command === 'context') {
      if (!state.projectInterface) return { code: 'not_ready' };
      return {
        data: {
          project: state.projectInterface.name,
          lastRun: grant && this.current ? { ...this.current } : null,
          ...(player && { allowRun: player.allowRun }),
          instances: state.instances
            .filter((tab) => !player || tab.id === player.instanceId)
            .map((tab) => ({
              id: tab.id,
              name: tab.name,
              resource: target(state, tab).resource,
              connected: state.instanceConnectionStatus[tab.id] === 'Connected',
              running: tab.isRunning,
              starting: Boolean(state.instanceStarting[tab.id]),
              canStart: !this.pending && !this.reserved(tab.id) && !blocked(state, tab, grant),
            })),
        },
      };
    }
    if (!grant) return { code: 'not_authorized' };
    if (command === 'preview' || command === 'inspect') {
      if (!player || player.instanceId !== instanceId) return { code: 'not_authorized' };
      const tab = state.instances.find((t) => t.id === instanceId);
      if (!tab || !state.projectInterface) return { code: 'not_found' };
      const { controller, resource } = target(state, tab);
      if (command === 'inspect')
        return bounded(
          inspectCatalog(state.projectInterface, controller, resource, request.catalog ?? {}),
        );
      const draft = request.tasks === undefined ? undefined : makeDraft(state, tab, request.tasks);
      const { tasks, taskCount, preActions, summaries, plannedBattles } = review(
        state,
        draft ?? tab,
      );
      const reason = this.pending ? 'confirmation_pending' : blocked(state, draft ?? tab, player);
      const plan = {
        id: crypto.randomUUID(),
        expiresAt: Date.now() + 120000,
        before: snapshot(state, tab),
        project: state.projectInterface,
        draft,
      };
      for (const [key, value] of this.plans)
        if (value.expiresAt <= Date.now()) this.plans.delete(key);
      const result = bounded({
        instanceId,
        resource,
        temporary: !!draft,
        tasks,
        taskCount,
        preActions,
        summaries,
        plannedBattles,
        canStart: !reason,
        reason,
        ...(reason
          ? {}
          : { planId: plan.id, expiresAt: plan.expiresAt, requiresConfirmation: true }),
      });
      if (!reason) {
        if (this.plans.size >= 32) return { code: 'preview_limit' };
        this.plans.set(plan.id, plan);
      }
      return result;
    }
    if (player && !player.allowRun) return { code: 'not_authorized' };
    if (command === 'start') {
      if (!state.projectInterface) return { code: 'not_ready' };
      if (instanceId !== grant.instanceId) return { code: 'not_authorized' };
      const known = this.requests.get(requestId);
      if (known) {
        if (player && (!planId || this.usedPlans.get(planId) !== requestId))
          return { code: 'request_conflict' };
        return { data: { ...known } };
      }
      if (player && planId && this.usedPlans.has(planId)) return { code: 'plan_used' };
      if (this.current && !ended(this.current)) return { code: 'busy' };
      // Never evict a key and accidentally re-execute a late retry.
      if (this.requests.size >= 256) return { code: 'session_limit' };
      const tab = state.instances.find((item) => item.id === instanceId);
      if (!tab) return { code: 'not_found' };
      const plan = player && planId ? this.plans.get(planId) : undefined;
      if (player) {
        if (!plan || plan.expiresAt <= Date.now()) return { code: 'plan_expired' };
        if (plan.project !== state.projectInterface || plan.before !== snapshot(state, tab))
          return { code: 'plan_changed' };
      }
      const queue = plan?.draft ?? tab;
      const reason = blocked(state, queue, grant);
      if (reason) return { code: reason };
      const run: Run = { instanceId, runId: crypto.randomUUID(), status: 'starting' };
      if (player) {
        if (!plan || !this.scheduler.confirm) return { code: 'not_ready' };
        const { resource } = target(state, tab);
        const { tasks, localSummaries, taskCount, plannedBattles, valid } = review(state, queue);
        if (!valid || !resource) return { code: 'queue_not_allowed' };
        run.status = 'awaiting_confirmation';
        run.temporary = !!plan.draft;
        run.taskCount = taskCount;
        if (taskCount === 1) run.task = tasks[0];
        if (plannedBattles) run.plannedBattles = plannedBattles;
        this.plans.delete(plan.id);
        this.usedPlans.set(plan.id, requestId);
        const expiry = Math.min(plan.expiresAt, Date.now() + 60000);
        this.pending = { run, grant: player, plan, expiresAt: expiry };
        this.scheduler.confirm({
          runId: run.runId,
          instanceId,
          instanceName: tab.name,
          resource,
          device: tab.savedDevice?.adbDeviceName || tab.savedDevice?.windowName || '',
          temporary: !!plan.draft,
          tasks,
          summaries: localSummaries,
          expiresAt: expiry,
        });
      }
      this.requests.set(requestId, run);
      this.current = run;
      if (!player) this.launch(state, tab, grant, run);
      return { data: { ...run } };
    }
    const run = [...this.requests.values()].find((item) => item.runId === runId);
    if (!run || run.instanceId !== grant.instanceId) return { code: 'run_not_found' };
    if (command === 'stop' && !ended(run) && run.status !== 'stopping') {
      if (run.status === 'awaiting_confirmation') {
        this.decide(run.runId, false);
        run.reason = 'cancelled';
        return { data: { ...run } };
      }
      const submitted = run.status === 'running';
      run.status = 'stopping';
      if (submitted) void this.stop(run);
      else if (this.interrupt?.run === run) this.interrupt.stop();
    }
    return { data: { ...run } };
  }

  private launch(state: ControlState, tab: Instance, grant: NonNullable<Grant>, run: Run) {
    const before = snapshot(state, tab);
    const canSubmit = () => {
      const now = this.scheduler.state();
      const current = now.instances.find((item) => item.id === tab.id);
      return (
        run.status === 'starting' &&
        (!('sessionId' in grant) || this.session === grant.sessionId) &&
        now.configPersistenceReady &&
        state.projectInterface === now.projectInterface &&
        !!current &&
        !blocked(now, current, grant, true) &&
        before === snapshot(now, current)
      );
    };
    void this.start(tab, run, canSubmit);
  }

  private async start(tab: Instance, run: Run, canSubmit: LocalStart['canSubmit']) {
    let earlyStop: Promise<boolean | undefined> | undefined;
    try {
      const ok = await this.scheduler.start(tab, {
        runId: run.runId,
        player: run.temporary !== undefined,
        onTask: (index) => {
          if (!ended(run) && run.taskCount && index >= 0 && index < run.taskCount) {
            run.currentTask = index + 1;
            run.task = filterTasksForRun(tab.selectedTasks)[index].taskName;
          }
        },
        canSubmit,
        onFocus: (content) => {
          // Only report the current round. Inventory or bond limits can end a
          // successful queue before all configured rounds were completed.
          if (!run.plannedBattles || ended(run)) return;
          const current = Number(/^当前第([1-9]\d*)场战斗。$/.exec(content)?.[1]);
          if (current > (run.currentBattle ?? 0) && current <= run.plannedBattles)
            run.currentBattle = current;
        },
        submitting: () => {
          // Agent initialization can outlive the UI request. Ask the backend
          // to cancel only this submission, never an unscoped instance stop.
          this.interrupt = {
            run,
            stop: () => {
              earlyStop = this.scheduler.stop(tab.id, run.runId).catch(() => undefined);
            },
          };
        },
        finish: (result) => {
          run.status = result;
        },
      });
      // The history recorder can see a terminal callback before start returns.
      if (ended(run)) return;
      if (!ok) run.status = run.status === 'stopping' ? 'stopped' : 'failed';
      else if (run.status === 'stopping') {
        const result = await earlyStop;
        if (ended(run)) return;
        if (result) run.status = 'stopped';
        // An early stop can precede the Rust-side admission lock.
        else if (result === undefined) await this.stop(run);
      } else run.status = 'running';
    } catch {
      if (!ended(run)) run.status = 'failed';
    } finally {
      if (this.interrupt?.run === run) this.interrupt = undefined;
    }
  }

  private async stop(run: Run) {
    try {
      const stopped = await this.scheduler.stop(
        run.executionInstanceId ?? run.instanceId,
        run.runId,
      );
      if (!ended(run) && stopped) run.status = 'stopped';
    } catch {
      // A rejected stop is not a confirmed stop. Allow a deliberate retry.
      if (!ended(run)) run.status = 'running';
    }
  }
}

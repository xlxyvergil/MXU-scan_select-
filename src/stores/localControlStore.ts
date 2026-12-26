import { create } from 'zustand';
import i18n from '@/i18n';
import { invoke } from '@tauri-apps/api/core';
import { isTauri } from '@/utils/paths';
import { useAppStore } from './appStore';
import { LocalControl } from '../services/localControl';
import type { Confirmation } from '../services/playerPlan';
import { pairingConfig } from '../services/pairingConfig';
import { taskStartService } from '../services/taskStartService';
import { stopInstanceTasks } from '../services/taskStopService';

interface ControlSettings {
  pairing: ({ instanceId: string; allowRun: boolean } & ReturnType<typeof pairingConfig>) | null;
  pending: Confirmation | null;
  configure(instanceId: string | null, allowRun: boolean): Promise<void>;
  decide(runId: string, allow: boolean): void;
}

let timer: ReturnType<typeof setTimeout> | undefined;
let configuring = false;

export const localControl = new LocalControl({
  state: useAppStore.getState,
  start: (tab, control) => taskStartService.start(tab, { localControl: control }),
  stop: stopInstanceTasks,
  openTemporary(draft) {
    const tab = {
      ...draft,
      name: i18n.t('localControl.temporaryName') + ' · ' + draft.id.slice(4, 10),
    };
    // Insert once, after consent. Avoid createInstance and duplicateInstance:
    // those also copy default tasks, pre-actions or scheduled policies.
    useAppStore.setState((state) => {
      if (!tab.mcpSourceId || state.instances.some((t) => t.id === tab.id))
        throw Error('temporary_failed');
      return {
        instances: [...state.instances, tab],
        activeInstanceId: tab.id,
        selectedController: { ...state.selectedController, [tab.id]: tab.controllerName! },
        selectedResource: { ...state.selectedResource, [tab.id]: tab.resourceName! },
        showAddTaskPanel: false,
      };
    });
    return tab;
  },
  confirm(pending) {
    clearTimeout(timer);
    if (pending) {
      timer = setTimeout(
        () => localControl.decide(pending.runId, false),
        Math.max(0, pending.expiresAt - Date.now()),
      );
    }
    useLocalControlStore.setState({ pending });
  },
});

function tokenHex() {
  return Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) =>
    b.toString(16).padStart(2, '0'),
  ).join('');
}

const revoke = () =>
  invoke('configure_local_control', {
    instanceId: null,
    allowRun: false,
    sessionId: null,
    token: null,
  });

// This store is deliberately separate from project configuration and Web sync.
export const useLocalControlStore = create<ControlSettings>((set, get) => ({
  pending: null,
  pairing: null,
  decide: (runId, allow) => localControl.decide(runId, allow),
  async configure(instanceId, allowRun) {
    const state = useAppStore.getState();
    if (configuring || !isTauri() || state.backendOS !== 'windows') throw Error('not_ready');
    if (
      instanceId !== null &&
      (get().pairing ||
        !state.configPersistenceReady ||
        state.projectInterface?.name !== 'MaaFgo' ||
        !state.instances.some((t) => t.id === instanceId && !t.mcpSourceId))
    )
      throw Error('invalid_target');
    configuring = true;
    try {
      localControl.setSession();
      if (instanceId === null) {
        await revoke();
        set({ pairing: null });
        return;
      }
      const token = tokenHex();
      const sessionId = crypto.randomUUID();
      const { exe, pid } = await invoke<{ exe: string; pid: number }>('configure_local_control', {
        instanceId,
        allowRun,
        sessionId,
        token,
      });
      try {
        const config = pairingConfig(exe, pid, token);
        localControl.setSession(sessionId);
        set({ pairing: { instanceId, allowRun, ...config } });
      } catch (error) {
        await revoke();
        throw error;
      }
    } finally {
      configuring = false;
    }
  },
}));

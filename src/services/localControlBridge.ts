import { Channel, invoke } from '@tauri-apps/api/core';
import { useAppStore } from '@/stores/appStore';
import { isTauri } from '@/utils/paths';
import type { ControlMessage } from './localControl';
import { localControl } from '@/stores/localControlStore';

export { localControl };

let attached = false;

export function attachLocalControl() {
  if (!isTauri() || useAppStore.getState().backendOS !== 'windows' || attached) return;
  attached = true;
  const channel = new Channel<ControlMessage>();
  channel.onmessage = (message) => {
    let reply;
    try {
      reply = localControl.dispatch(message);
    } catch {
      reply = { code: 'internal_error' };
    }
    void invoke('reply_local_control', { ticket: message.ticket, reply }).catch(() => {});
  };
  void invoke('attach_local_control', { channel }).catch(() => {
    attached = false;
  });
}

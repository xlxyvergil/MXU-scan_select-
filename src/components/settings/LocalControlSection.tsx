import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Bot, Copy, KeyRound, ShieldCheck } from 'lucide-react';
import { toast } from 'sonner';
import { useAppStore } from '@/stores/appStore';
import { useLocalControlStore } from '@/stores/localControlStore';
import { isTauri } from '@/utils/paths';

export function useLocalControlAvailable() {
  return useAppStore(
    (s) => isTauri() && s.backendOS === 'windows' && s.projectInterface?.name === 'MaaFgo',
  );
}

export function LocalControlSection() {
  const { t } = useTranslation();
  const instances = useAppStore((s) => s.instances).filter((tab) => !tab.mcpSourceId);
  const pairing = useLocalControlStore((s) => s.pairing);
  const configure = useLocalControlStore((s) => s.configure);
  const [selectedId, setSelectedId] = useState('');
  const [allowRun, setAllowRun] = useState(false);
  const [busy, setBusy] = useState(false);

  const targetId = pairing?.instanceId ?? selectedId;
  const target = instances.find((tab) => tab.id === targetId);
  const toggle = async () => {
    if (busy || (!pairing && !target)) return;
    setBusy(true);
    try {
      if (pairing) {
        await configure(null, false);
      } else {
        await configure(selectedId, allowRun);
      }
      setSelectedId('');
      setAllowRun(false);
    } catch {
      toast.error(t(pairing ? 'localControl.revokeFailed' : 'localControl.enableFailed'));
    } finally {
      setBusy(false);
    }
  };

  const copy = async (client: 'codex' | 'claude') => {
    if (!pairing || busy || !target) return;
    try {
      await navigator.clipboard.writeText(pairing[client]);
      toast.success(t('localControl.copied'));
    } catch {
      toast.error(t('localControl.copyFailed'));
    }
  };

  return (
    <section id="section-local-control" className="space-y-4 scroll-mt-4">
      <h2 className="flex items-center gap-2 text-sm font-semibold text-text-primary uppercase tracking-wider">
        <Bot className="size-4" />
        {t('localControl.title')}
      </h2>
      <div className="rounded-xl border border-border bg-bg-secondary p-4 space-y-4">
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-2 font-medium text-text-primary">
            <ShieldCheck className="size-5 shrink-0 text-accent" />
            {t('localControl.access')}
          </div>
          <span
            role="status"
            className="text-xs text-text-secondary bg-bg-tertiary rounded-full px-3 py-1"
          >
            {t(
              !pairing
                ? 'localControl.off'
                : pairing.allowRun
                  ? 'localControl.confirmEach'
                  : 'localControl.readOnly',
            )}
          </span>
        </div>
        <p className="text-sm text-text-secondary">{t('localControl.hint')}</p>
        <div className="space-y-3 border-t border-border pt-4">
          {pairing ? (
            <div className="flex flex-wrap items-baseline gap-2 text-sm text-text-primary">
              <span className="text-text-secondary">{t('localControl.tab')}</span>
              <bdi className="break-all">{target?.name ?? t('localControl.tabMissing')}</bdi>
              <code className="text-xs break-all text-text-muted">{targetId}</code>
            </div>
          ) : (
            <>
              <label className="block text-sm text-text-secondary space-y-1.5">
                <span>{t('localControl.tab')}</span>
                <select
                  disabled={busy || !instances.length}
                  value={target?.id ?? ''}
                  onChange={(event) => setSelectedId(event.target.value)}
                  className="block w-full rounded-lg bg-bg-tertiary text-text-primary border border-border px-3 py-2 focus:ring-1 focus:ring-accent"
                >
                  <option value="" disabled>
                    {t(instances.length ? 'localControl.chooseTab' : 'localControl.noTabs')}
                  </option>
                  {instances.map((tab) => (
                    <option key={tab.id} value={tab.id}>
                      {tab.name} · {tab.id}
                    </option>
                  ))}
                </select>
              </label>
              <label className="flex items-start gap-2 cursor-pointer text-sm text-text-primary">
                <input
                  type="checkbox"
                  className="size-4 mt-0.5 shrink-0 accent-accent"
                  checked={allowRun}
                  disabled={busy}
                  onChange={(event) => setAllowRun(event.target.checked)}
                />
                <span>
                  {t('localControl.allowRun')}
                  <span className="block mt-1 text-xs text-text-secondary">
                    {t('localControl.allowHint')}
                  </span>
                </span>
              </label>
            </>
          )}
          {(pairing?.allowRun ?? allowRun) && (
            <p className="text-xs leading-relaxed text-text-secondary">
              {t('localControl.limits')}
            </p>
          )}
          {pairing && target && (
            <>
              <div className="rounded-lg bg-bg-tertiary p-3 flex items-start gap-2 text-sm text-text-secondary">
                <KeyRound className="size-4 mt-0.5 shrink-0 text-accent" />
                {t('localControl.secretHint')}
              </div>
              <div className="flex flex-wrap gap-2">
                {(['codex', 'claude'] as const).map((client) => (
                  <button
                    key={client}
                    type="button"
                    disabled={busy}
                    onClick={() => void copy(client)}
                    className="inline-flex items-center gap-2 rounded-lg border border-border px-3 py-2 text-sm text-text-primary hover:bg-bg-hover transition-colors disabled:opacity-50"
                  >
                    <Copy className="size-4" />
                    {t(client === 'codex' ? 'localControl.copyCodex' : 'localControl.copyClaude')}
                  </button>
                ))}
              </div>
            </>
          )}
        </div>
        {pairing ? (
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border pt-4">
            <p className="flex-1 min-w-40 text-xs text-text-secondary">
              {t('localControl.revokeHint')}
            </p>
            <button
              type="button"
              disabled={busy}
              onClick={() => void toggle()}
              className="rounded-lg px-3 py-2 text-sm font-medium text-error bg-error/10 hover:bg-error/20 transition-colors disabled:opacity-50"
            >
              {t('localControl.revoke')}
            </button>
          </div>
        ) : (
          <button
            type="button"
            disabled={busy || !target}
            onClick={() => void toggle()}
            className="rounded-lg px-4 py-2 text-sm font-medium text-white bg-accent hover:bg-accent-hover transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {t('localControl.enable')}
          </button>
        )}
      </div>
    </section>
  );
}

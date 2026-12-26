import { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ShieldQuestion, TriangleAlert } from 'lucide-react';
import type { Confirmation } from '@/services/playerPlan';
import { useLocalControlStore } from '@/stores/localControlStore';
import { ModalPortal } from './ui/Modal';
import { useLocalControlAvailable } from './settings/LocalControlSection';

export function LocalControlConfirmation() {
  const available = useLocalControlAvailable();
  const pending = useLocalControlStore((s) => s.pending);
  if (!available || !pending) return null;
  return <RunDialog key={pending.runId} run={pending} />;
}

function RunDialog({ run }: { run: Confirmation }) {
  const { t } = useTranslation();
  const decide = useLocalControlStore((s) => s.decide);
  const titleId = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const reject = useRef<HTMLButtonElement>(null);
  const [now, setNow] = useState(Date.now);
  const seconds = Math.max(0, Math.ceil((run.expiresAt - now) / 1000));
  const risks = [...new Set(run.summaries.flatMap((task) => task.risks))];

  useEffect(() => {
    // Keep the rest of the desktop inert, including any open dialog with Enter shortcuts.
    const element = dialog.current!;
    element.showModal();
    reject.current?.focus();
    const timer = window.setInterval(() => setNow(Date.now()), 250);
    return () => {
      window.clearInterval(timer);
      element.close();
    };
  }, []);

  return (
    <ModalPortal>
      <dialog
        ref={dialog}
        aria-labelledby={titleId}
        onKeyDown={(e) => e.stopPropagation()}
        onCancel={(e) => {
          e.preventDefault();
          decide(run.runId, false);
        }}
        className="mxu-overlay-surface m-auto w-[92vw] max-w-2xl rounded-xl border border-border bg-bg-secondary text-text-primary shadow-2xl backdrop:bg-black/50"
      >
        <div className="flex max-h-[85vh] flex-col">
          <h2
            id={titleId}
            className="flex items-center gap-2 border-b border-border px-5 py-4 text-base font-semibold"
          >
            <ShieldQuestion className="size-5 text-accent" />
            {t('localControl.confirmTitle')}
          </h2>
          <div className="min-h-0 space-y-4 overflow-y-auto px-5 py-4 text-sm">
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 break-words">
              <dt className="text-text-secondary">{t('localControl.tab')}</dt>
              <dd>
                <bdi>{run.instanceName}</bdi>
                <code className="block text-xs text-text-muted">{run.instanceId}</code>
              </dd>
              <dt className="text-text-secondary">{t('localControl.device')}</dt>
              <dd>
                <bdi>{run.device}</bdi>
              </dd>
              <dt className="text-text-secondary">{t('localControl.resource')}</dt>
              <dd>
                <bdi>{run.resource}</bdi>
              </dd>
            </dl>
            {run.temporary && (
              <p className="rounded-lg bg-accent/10 p-3">{t('localControl.temporary')}</p>
            )}
            {risks.length > 0 && (
              <section className="rounded-lg border border-warning/40 bg-warning/10 p-3">
                <h3 className="flex items-center gap-2 font-medium">
                  <TriangleAlert className="size-4 shrink-0 text-warning" />
                  {t('localControl.check')}
                </h3>
                <ul className="mt-2 list-disc space-y-1 ps-5">
                  {risks.map((risk) => (
                    <li key={risk}>{t(`localControl.risks.${risk}`)}</li>
                  ))}
                </ul>
              </section>
            )}
            <h3 className="font-semibold">
              {t('localControl.queue', { total: run.summaries.length })}
            </h3>
            <ol className="space-y-3">
              {run.summaries.map((task, index) => {
                return (
                  <li key={index} className="rounded-lg border border-border bg-bg-tertiary p-3">
                    <div className="flex items-center gap-2 font-semibold">
                      <span className="text-text-secondary tabular-nums">{index + 1}.</span>
                      <bdi>{task.name}</bdi>
                    </div>
                    {run.tasks[index] === '截图' && (
                      <p className="mt-1 text-text-secondary">{t('localControl.screenshot')}</p>
                    )}
                    {run.tasks[index] === '芥雏子学姐连续代打' && (
                      <p className="mt-1 text-text-secondary">{t('localControl.startScreen')}</p>
                    )}
                    {task.options.length > 0 && (
                      <dl className="mt-2 divide-y divide-border/70">
                        {task.options.map(({ label, value }, row) => {
                          return (
                            <div
                              key={row}
                              className="grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)] gap-3 py-1.5 [overflow-wrap:anywhere]"
                            >
                              <dt className="text-text-secondary">
                                <bdi>{label}</bdi>
                              </dt>
                              <dd className="whitespace-pre-wrap">
                                <bdi>{visibleInput(value) || t('localControl.empty')}</bdi>
                              </dd>
                            </div>
                          );
                        })}
                      </dl>
                    )}
                  </li>
                );
              })}
            </ol>
          </div>
          <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border px-5 py-4">
            <span role="timer" className="mr-auto text-xs tabular-nums text-text-secondary">
              {t('localControl.timeout', { seconds })}
            </span>
            <button
              ref={reject}
              type="button"
              onClick={() => decide(run.runId, false)}
              className="rounded-lg bg-bg-tertiary px-4 py-2 text-sm font-medium hover:bg-bg-hover"
            >
              {t('localControl.reject')}
            </button>
            <button
              type="button"
              disabled={!seconds}
              onClick={() => Date.now() < run.expiresAt && decide(run.runId, true)}
              className="rounded-lg bg-accent px-4 py-2 text-sm font-medium text-white hover:bg-accent-hover disabled:opacity-50"
            >
              {t('localControl.allowOnce')}
            </button>
          </div>
        </div>
      </dialog>
    </ModalPortal>
  );
}

// Reveal bidirectional overrides and non-printable characters in local text.
function visibleInput(value: string) {
  return value.replace(
    /[\u0000-\u0009\u000b-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g,
    (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'),
  );
}

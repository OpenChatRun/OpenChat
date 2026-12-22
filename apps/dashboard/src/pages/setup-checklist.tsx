/**
 * What is left to set up in a new workspace, on the Dashboard, for the people who can do it. Every step ticks itself
 * from what is there, so nothing here has to be marked by hand, and the list goes once all but the optional step is done.
 */
import type { SetupProgress } from '@openchat/api-client';
import { useQuery } from '@tanstack/react-query';
import { api, preference } from '../app-context';
import { t, type MessageKey } from '../i18n';

export type SetupStep = keyof SetupProgress;

const STEPS: { step: SetupStep; title: MessageKey; help: MessageKey; action: MessageKey }[] = [
  { step: 'installed', title: 'checklistInstall', help: 'checklistInstallHelp', action: 'checklistInstallDo' },
  { step: 'appearance', title: 'checklistAppearance', help: 'checklistAppearanceHelp', action: 'checklistAppearanceDo' },
  { step: 'conversation', title: 'checklistTest', help: 'checklistTestHelp', action: 'checklistTestDo' },
  { step: 'team', title: 'checklistTeam', help: 'checklistTeamHelp', action: 'checklistTeamDo' },
  { step: 'openingHours', title: 'checklistHours', help: 'checklistHoursHelp', action: 'checklistHoursDo' },
  { step: 'channel', title: 'checklistChannel', help: 'checklistChannelHelp', action: 'checklistChannelDo' },
];
const REQUIRED = STEPS.filter(({ step }) => step !== 'channel');

const hiddenPreference = (workspaceId: string) => `openchat.setup-hidden.${workspaceId}`;
export const setupHidden = (workspaceId: string) => preference.get(hiddenPreference(workspaceId)) === '1';
export const hideSetup = (workspaceId: string, hidden: boolean) => preference.set(hiddenPreference(workspaceId), hidden ? '1' : '0');

export const stepsLeft = (progress: SetupProgress) => REQUIRED.filter(({ step }) => !progress[step]).length;

/** Asked for again while something is left, because the last step may be done on another page or another screen. */
export function useSetup(workspaceId: string | undefined, enabled: boolean): SetupProgress | undefined {
  return useQuery({
    queryKey: ['setup-progress', workspaceId],
    queryFn: () => api.getSetupProgress(workspaceId!),
    enabled: enabled && workspaceId !== undefined,
    // An older server has no such answer.
    retry: false,
    refetchInterval: (query) => (query.state.data && stepsLeft(query.state.data) > 0 ? 30_000 : false),
  }).data;
}

export function SetupChecklist({ progress, siteUrl, onStep, onHide }: { progress: SetupProgress; siteUrl: string | undefined; onStep: (step: SetupStep) => void; onHide: () => void }) {
  const done = REQUIRED.length - stepsLeft(progress);
  return (
    <section className="card" aria-labelledby="setup-title">
      <div className="flex items-center gap-3">
        <h2 id="setup-title" className="min-w-0 flex-1 font-semibold">{t('checklistTitle')}</h2>
        <button type="button" className="button-quiet" onClick={onHide}>{t('checklistHide')}</button>
      </div>
      <progress className="setup-progress mt-3" aria-labelledby="setup-title" value={done} max={REQUIRED.length} />
      <p className="mt-1 text-xs text-slate-600 dark:text-slate-400">{t('checklistCount', { done: String(done), total: String(REQUIRED.length) })}</p>
      <ol className="mt-3 divide-y divide-slate-200 dark:divide-slate-800">
        {STEPS.map(({ step, title, help, action }) => {
          const ticked = progress[step];
          return (
            <li key={step} className="flex flex-wrap items-center gap-3 py-3">
              <span aria-hidden="true" className={`flex size-6 shrink-0 items-center justify-center rounded-full text-xs font-bold ${ticked ? 'bg-brand-600 text-white' : 'border-2 border-slate-400 dark:border-slate-500'}`}>{ticked ? '✓' : ''}</span>
              <div className="min-w-40 flex-1">
                <h3 className={`text-sm font-medium ${ticked ? 'text-slate-600 dark:text-slate-400' : ''}`}>
                  {t(title)}
                  {step === 'channel' && !ticked && <span className="ms-2 text-xs font-normal text-slate-600 dark:text-slate-400">{t('checklistOptional')}</span>}
                </h3>
                {!ticked && <p className="text-xs text-slate-600 dark:text-slate-400">{t(help)}</p>}
              </div>
              {ticked ? (
                <span className="text-xs text-slate-600 dark:text-slate-400">{t('checklistDone')}</span>
              ) : step === 'conversation' && siteUrl ? (
                <a className="button-quiet" href={siteUrl} target="_blank" rel="noreferrer">{t(action)}</a>
              ) : (
                <button type="button" className="button-quiet" onClick={() => onStep(step)}>{t(action)}</button>
              )}
            </li>
          );
        })}
      </ol>
    </section>
  );
}

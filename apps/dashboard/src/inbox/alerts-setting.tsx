/** This browser's notifications: the switches in Settings, and the offer in the inbox to turn them on. */
import { t } from '../i18n';
import { dismissPrompt, playSound, setBrowserAlerts, setSound, showNotification, useAlertSettings } from './alerts';

export function AlertsSetting() {
  const { sound, browser } = useAlertSettings();
  const refused = browser === 'blocked' || browser === 'unsupported';
  return (
    <section className="card space-y-3" aria-label={t('alertsTitle')}>
      <h2 className="font-medium">{t('alertsTitle')}</h2>
      <p className="text-xs text-slate-600 dark:text-slate-400">{t('alertsHelp')}</p>
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={browser === 'on'} disabled={refused} aria-describedby={refused ? 'alerts-refused' : undefined} onChange={(event) => void setBrowserAlerts(event.target.checked)} />
        {t('alertsBrowser')}
      </label>
      {refused && <p id="alerts-refused" className="text-xs text-slate-600 dark:text-slate-400">{t(browser === 'blocked' ? 'alertsBlocked' : 'alertsUnsupported')}</p>}
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={sound} onChange={(event) => setSound(event.target.checked)} />
        {t('alertsSound')}
      </label>
      {(sound || browser === 'on') && (
        <button
          type="button"
          className="button-quiet"
          onClick={() => {
            if (sound) playSound();
            if (browser === 'on') showNotification('OpenChat', t('alertsTestText'), 'openchat-test');
          }}
        >
          {t('alertsTest')}
        </button>
      )}
    </section>
  );
}

/** Shown until it is answered, once per browser. */
export function AlertsPrompt() {
  if (!useAlertSettings().prompt) return null;
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-slate-200 bg-brand-50 px-4 py-2 text-sm dark:border-slate-800 dark:bg-slate-800">
      <p className="min-w-48 flex-1">{t('alertsOffer')}</p>
      <button type="button" className="link cursor-pointer" onClick={() => void setBrowserAlerts(true)}>{t('alertsTurnOn')}</button>
      <button type="button" className="cursor-pointer text-slate-600 hover:underline dark:text-slate-400" onClick={dismissPrompt}>{t('alertsNotNow')}</button>
    </div>
  );
}

import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { api, errorMessage, session } from '../app-context';
import { SoftwareFooter } from '../software-footer';
import { t } from '../i18n';
import { LanguagePicker } from '../language-picker';
import { ThemePicker } from '../theme-picker';

const go = (path: string) => window.location.assign(path);

export function Frame({ title, children }: { title: string; children: ReactNode }) {
  return (
    // The footer is outside main, so that it is the page's contentinfo landmark.
    <div className="min-h-dvh bg-linear-to-b from-brand-50 via-slate-50 to-slate-50 px-4 pt-16 pb-6 dark:from-slate-900 dark:via-slate-950 dark:to-slate-950">
      <div className="mx-auto max-w-sm">
        <main>
          <div className="mb-6 flex flex-col items-center text-center">
            <img className="mb-4 size-20" src="/brand/mark-256.png" width={80} height={80} alt="" />
            <h1 className="text-2xl font-semibold tracking-tight">OpenChat</h1>
            <h2 className="mt-1 text-sm text-slate-600 dark:text-slate-400">{title}</h2>
          </div>
          <div className="card space-y-4 p-6 shadow-lg shadow-brand-900/5">{children}</div>
        </main>
        <div className="mt-4 flex justify-center">
          <ThemePicker className="text-sm" />
          <LanguagePicker className="text-sm" />
        </div>
        <SoftwareFooter />
      </div>
    </div>
  );
}

function Field(props: { label: string; type?: string; value: string; onChange: (value: string) => void; autoComplete: string; minLength?: number; maxLength?: number; hint?: string }) {
  return (
    <label className="block text-sm font-medium">
      {props.label}
      <input
        className="field mt-1 font-normal"
        type={props.type ?? 'text'}
        value={props.value}
        required
        autoComplete={props.autoComplete}
        {...(props.minLength ? { minLength: props.minLength } : {})}
        {...(props.maxLength ? { maxLength: props.maxLength } : {})}
        onChange={(event) => props.onChange(event.target.value)}
      />
      {props.hint && <span className="mt-1 block text-xs font-normal text-slate-600 dark:text-slate-400">{props.hint}</span>}
    </label>
  );
}

/** Runs one submission at a time, and shows its failure. */
function useSubmit() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = (action: () => Promise<void>) => async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, run };
}

type Methods = { password: boolean; emailCode: boolean; google: boolean; sso?: { name: string } | null | undefined };

/** What the server says, as ?signin=, when a sign-in elsewhere comes back without signing in. */
const SIGN_IN_ERRORS: Record<string, Parameters<typeof t>[0]> = {
  google_no_account: 'googleNoAccount',
  google_unproven_address: 'googleUnprovenAddress',
  sso_no_account: 'ssoNoAccount',
  sso_unverified: 'ssoUnverified',
  sso_other_link: 'ssoOtherLink',
  sso_denied: 'ssoDenied',
  sso_failed: 'ssoFailed',
  rate_limited: 'signInRateLimited',
};

/**
 * Email, then a code by email, which is the default where the installation sends email (ADR-0025). A password is
 * behind "Use a password instead", and Google and the company's own sign-in (ADR-0050) are buttons, where the
 * installation offers them. The company's can be the only one.
 */
export function SignInPage() {
  const [methods, setMethods] = useState<Methods | null>(null);
  const [mode, setMode] = useState<'code' | 'password'>('code');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const { busy, error, run } = useSubmit();
  // Read once, then taken out of the address.
  const [returnError] = useState(() => {
    const outcome = new URLSearchParams(window.location.search).get('signin');
    if (outcome) window.history.replaceState(null, '', window.location.pathname);
    return outcome ? t((Object.hasOwn(SIGN_IN_ERRORS, outcome) && SIGN_IN_ERRORS[outcome]) || 'googleFailed') : null;
  });

  useEffect(() => {
    api.getDiscovery().then(
      (discovery) => setMethods(discovery.auth.methods ?? { password: true, emailCode: false, google: false }),
      () => setMethods({ password: true, emailCode: false, google: false }),
    );
  }, []);
  const byCode = mode === 'code' && methods?.emailCode === true;
  /** Whether there is a form at all, and not only buttons. */
  const typed = methods !== null && (methods.password || methods.emailCode);
  const signedIn = (tokens: { accessToken: string; accessTokenExpiresAt: string }) => session.signedIn(tokens.accessToken, tokens.accessTokenExpiresAt);
  const sendCode = async () => {
    await api.requestLoginCode(email);
    setSentTo(email);
    setCode('');
  };

  if (!methods) return <Frame title={t('signInTitle')}><p className="text-sm text-slate-600 dark:text-slate-400">{t('loading')}</p></Frame>;
  return (
    <Frame title={t('signInTitle')}>
      {returnError && <p className="error" role="alert">{returnError}</p>}
      {!typed && !methods.google && !methods.sso && <p className="error" role="alert">{t('noWayToSignIn')}</p>}
      {methods.sso && (
        <a className={`${typed || methods.google ? 'button-quiet' : 'button'} flex w-full items-center justify-center`} href="/api/v1/auth/sso/start">
          {t('continueWithSso', { name: methods.sso.name })}
        </a>
      )}
      {methods.google && (
        <a className="button-quiet flex w-full items-center justify-center gap-2" href="/api/v1/auth/google/start?client=dashboard">
          <GoogleMark />
          {t('continueWithGoogle')}
        </a>
      )}
      {typed && (methods.google || methods.sso) && <p className="text-center text-xs text-slate-500">{t('orDivider')}</p>}
      {byCode && sentTo === null && (
        <form className="space-y-4" onSubmit={run(sendCode)}>
          <Field label={t('email')} type="email" value={email} onChange={setEmail} autoComplete="username" />
          {error && <p className="error" role="alert">{error}</p>}
          <button className="button w-full" disabled={busy}>{t('emailMeCode')}</button>
        </form>
      )}
      {byCode && sentTo !== null && (
        <form className="space-y-4" onSubmit={run(async () => signedIn(await api.loginWithCode({ email: sentTo, code, clientType: 'dashboard', clientLabel: 'Dashboard' })))}>
          <p className="text-sm" role="status">{t('codeSent', { email: sentTo })}</p>
          <label className="block text-sm font-medium">
            {t('signInCode')}
            <input
              className="field mt-1 font-normal tracking-widest"
              value={code}
              required
              inputMode="numeric"
              autoComplete="one-time-code"
              pattern="[0-9]{6}"
              maxLength={6}
              autoFocus
              onChange={(event) => setCode(event.target.value.replace(/\D/g, ''))}
            />
          </label>
          {error && <p className="error" role="alert">{error}</p>}
          {notice && <p className="text-sm" role="status">{notice}</p>}
          <button className="button w-full" disabled={busy}>{t('signIn')}</button>
          <div className="flex justify-between text-sm">
            <button type="button" className="link" disabled={busy} onClick={run(async () => { await sendCode(); setNotice(t('newCodeSent')); })}>{t('sendNewCode')}</button>
            <button type="button" className="link" onClick={() => { setSentTo(null); setNotice(null); }}>{t('differentEmail')}</button>
          </div>
        </form>
      )}
      {!byCode && typed && (
        <form className="space-y-4" onSubmit={run(async () => signedIn(await api.login({ email, password, clientType: 'dashboard', clientLabel: 'Dashboard' })))}>
          <Field label={t('email')} type="email" value={email} onChange={setEmail} autoComplete="username" />
          <Field label={t('password')} type="password" value={password} onChange={setPassword} autoComplete="current-password" maxLength={1024} />
          {error && <p className="error" role="alert">{error}</p>}
          <button className="button w-full" disabled={busy}>{t('signIn')}</button>
        </form>
      )}
      {typed && <div className="space-y-1 text-sm">
        {methods.emailCode && mode === 'code' && <button type="button" className="block link" onClick={() => { setMode('password'); setSentTo(null); }}>{t('usePasswordInstead')}</button>}
        {methods.emailCode && mode === 'password' && <button type="button" className="block link" onClick={() => setMode('code')}>{t('useCodeInstead')}</button>}
        {!byCode && <a className="block link" href="/forgot-password">{t('forgotPassword')}</a>}
      </div>}
    </Frame>
  );
}

/** Google's "G", as its brand guidelines ask for on a sign-in button. */
function GoogleMark() {
  return (
    <svg width="18" height="18" viewBox="0 0 48 48" aria-hidden="true">
      <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z" />
      <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z" />
      <path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z" />
      <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z" />
    </svg>
  );
}

/** Once, for an installation made with the Deploy to Cloudflare button. Then it signs the new admin in. See ADR-0020. */
export function SetupPage() {
  const [setupCode, setSetupCode] = useState('');
  const [name, setName] = useState('');
  const [ownerName, setOwnerName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const { busy, error, run } = useSubmit();
  return (
    <Frame title={t('setupTitle')}>
      <p className="text-sm text-slate-600 dark:text-slate-400">{t('setupIntro')}</p>
      <form
        className="space-y-4"
        onSubmit={run(async () => {
          await api.completeSetup({ setupCode, name, ownerName, email, password });
          const tokens = await api.login({ email, password, clientType: 'dashboard', clientLabel: 'Dashboard' });
          session.signedIn(tokens.accessToken, tokens.accessTokenExpiresAt);
        })}
      >
        <Field label={t('setupCode')} type="password" value={setupCode} onChange={setSetupCode} autoComplete="off" maxLength={256} hint={t('setupCodeHint')} />
        <Field label={t('setupCompany')} value={name} onChange={setName} autoComplete="organization" maxLength={100} />
        <Field label={t('setupYourName')} value={ownerName} onChange={setOwnerName} autoComplete="name" maxLength={100} />
        <Field label={t('email')} type="email" value={email} onChange={setEmail} autoComplete="username" />
        <Field label={t('password')} type="password" value={password} onChange={setPassword} autoComplete="new-password" minLength={10} maxLength={1024} hint={t('setupPasswordHint')} />
        {error && <p className="error" role="alert">{error}</p>}
        <button className="button w-full" disabled={busy}>{t('setupSubmit')}</button>
      </form>
    </Frame>
  );
}

/** No installation, and no setup code to make one with. Says how to add the code. */
export function SetupUnconfiguredPage() {
  return (
    <Frame title={t('setupUnconfiguredTitle')}>
      <p className="notice" role="status">{t('setupUnconfigured')}</p>
    </Frame>
  );
}

export function ForgotPasswordPage() {
  const [email, setEmail] = useState('');
  const [sent, setSent] = useState(false);
  const { busy, error, run } = useSubmit();
  return (
    <Frame title={t('resetTitle')}>
      {sent ? (
        <p className="notice" role="status">{t('resetSent')}</p>
      ) : (
        <form
          className="space-y-4"
          onSubmit={run(async () => {
            await api.requestPasswordReset(email);
            setSent(true);
          })}
        >
          <Field label={t('email')} type="email" value={email} onChange={setEmail} autoComplete="username" />
          {error && <p className="error" role="alert">{error}</p>}
          <button className="button w-full" disabled={busy}>{t('sendResetLink')}</button>
        </form>
      )}
      <a className="block text-sm link" href="/">{t('backToSignIn')}</a>
    </Frame>
  );
}

export function ResetPasswordPage({ token }: { token: string | null }) {
  const [password, setPassword] = useState('');
  const [done, setDone] = useState(false);
  const { busy, error, run } = useSubmit();
  if (!token) {
    return (
      <Frame title={t('resetTitle')}>
        <p className="error" role="alert">{t('linkIncomplete')}</p>
        <a className="block text-sm link" href="/forgot-password">{t('requestNewLink')}</a>
      </Frame>
    );
  }
  return (
    <Frame title={t('chooseNewPassword')}>
      {done ? (
        <>
          <p className="notice" role="status">{t('passwordChanged')} {t('passwordKeysGone')}</p>
          <button className="button w-full" onClick={() => go('/')}>{t('signIn')}</button>
        </>
      ) : (
        <form
          className="space-y-4"
          onSubmit={run(async () => {
            await api.confirmPasswordReset(token, password);
            setDone(true);
          })}
        >
          <Field label={t('newPassword')} type="password" value={password} onChange={setPassword} autoComplete="new-password" minLength={10} maxLength={1024} />
          <p className="text-sm text-slate-600 dark:text-slate-400">{t('passwordKeysWarning')}</p>
          {error && <p className="error" role="alert">{error}</p>}
          <button className="button w-full" disabled={busy}>{t('changePassword')}</button>
        </form>
      )}
    </Frame>
  );
}

/** From an invitation's email (OpenChat Cloud's private ADR-0003). The account is made when it is accepted. */
export function AcceptInvitationPage({ token }: { token: string | null }) {
  const [password, setPassword] = useState('');
  const [email, setEmail] = useState<string | null>(null);
  const { busy, error, run } = useSubmit();
  if (!token) {
    return (
      <Frame title={t('acceptTitle')}>
        <p className="error" role="alert">{t('linkIncomplete')}</p>
      </Frame>
    );
  }
  return (
    <Frame title={t('acceptTitle')}>
      {email ? (
        <>
          <p className="notice" role="status">{t('acceptDone', { email })}</p>
          <button className="button w-full" onClick={() => go('/')}>{t('signIn')}</button>
        </>
      ) : (
        <form
          className="space-y-4"
          onSubmit={run(async () => {
            setEmail((await api.acceptInvitation(token, password)).email);
          })}
        >
          <p className="text-sm text-slate-600 dark:text-slate-400">{t('acceptIntro')}</p>
          <Field label={t('newPassword')} type="password" value={password} onChange={setPassword} autoComplete="new-password" minLength={10} maxLength={1024} />
          {error && <p className="error" role="alert">{error}</p>}
          <button className="button w-full" disabled={busy}>{t('acceptButton')}</button>
        </form>
      )}
    </Frame>
  );
}

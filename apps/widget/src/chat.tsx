/** The chat bundle: loaded by the loader, which hands itself over on the script element that loaded this. */
import { render } from 'preact';
import { createApi, type Session } from './api';
import { App } from './app';
import { createController } from './controller';
import { addStyles, applyColor, colorKey, type Handoff, type HandoffScript, runningScript } from './handoff';
import { cleanUser } from './identity';
import { pageLanguages } from './locale';
import { createStorage } from './storage';
import { createChallenge } from './turnstile';
import { cleanAttributes } from './attributes';
import { CHAT_CSS } from './styles';
import { createSiteVisitors, nextVisit, referrerHost, siteVisitorsUrl, type Visit } from './site-visitors';

const handoff = (runningScript() as HandoffScript | null)?.openchat;

if (handoff) start(handoff);

function start(handoff: Handoff) {
  // Kept out of Preact's tree, because Turnstile writes inside it. The panel gives it a place on the screen.
  const challengeHost = document.createElement('div');
  const challenge = createChallenge(challengeHost, handoff.nonce);
  let consented = !handoff.consentPending;
  // The Visitors page (ADR-0032 part 2): only when the website asks, after consent, and never with Global Privacy Control.
  const visitKey = `openchat:visit:${handoff.websiteKey}`;
  let visit: Visit | null = null;
  const countPage = () => {
    let previous: Visit | null = null;
    try {
      previous = JSON.parse(sessionStorage.getItem(visitKey) ?? 'null') as Visit | null;
    } catch {
      // Refused storage: this page is a visit of its own.
    }
    visit = nextVisit(visit ?? previous, { now: Date.now(), page: location.pathname, referrerHost: referrerHost(document.referrer, location.hostname), newTab: () => Array.from(crypto.getRandomValues(new Uint8Array(12)), (byte) => byte.toString(16).padStart(2, '0')).join('') });
    try {
      sessionStorage.setItem(visitKey, JSON.stringify(visit));
    } catch {
      // As above.
    }
  };

  addStyles(handoff.shadow, CHAT_CSS);
  const root = document.createElement('div');
  handoff.shadow.appendChild(root);
  let color: string | undefined;
  let people = 0;

  /**
   * One person's chat. When the page says that they signed out, or that someone else is here, everything of theirs
   * is let go of at once, by starting again with another: what was still on its way can only reach the old one.
   */
  const begin = (open: boolean) => {
    const storage = createStorage(handoff.websiteKey, !consented);
    const api = createApi({
      solveChallenge: () => challenge.solve(),
      apiUrl: handoff.apiUrl,
      websiteKey: handoff.websiteKey,
      loadSession: () => storage.get().session ?? null,
      saveSession: (session: Session) => storage.set({ session }),
    });
    const controller = createController({
      api,
      storage,
      openSocket: (url) => new WebSocket(url) as never,
      isVisible: () => document.visibilityState === 'visible',
      // Nothing about the page before consent. The query and fragment never leave the browser.
      currentPage: () => (consented ? `${location.origin}${location.pathname}` : null),
      currentPath: () => location.pathname,
    });
    const siteVisitors = createSiteVisitors({
      url: (ticket) => siteVisitorsUrl(handoff.apiUrl, handoff.websiteKey, visit!, { language: navigator.language || null, mobile: /Mobi|Android/i.test(navigator.userAgent), ticket }),
      ticket: async () => {
        const conversationId = controller.getState().conversation?.id;
        return conversationId ? (await api.ticket(conversationId)).ticket : null;
      },
      openSocket: (url) => new WebSocket(url) as never,
      onInvite: (invite) => controller.showInvite(invite),
    });
    const listed = () => consented && controller.getState().siteVisitors && (navigator as Navigator & { globalPrivacyControl?: boolean }).globalPrivacyControl !== true;
    let listing = false;
    const maybeList = () => {
      if (listing || !listed()) return;
      listing = true;
      if (visit === null) countPage();
      siteVisitors.start();
    };

    controller.setAttributes(cleanAttributes(handoff.attributes));
    const user = cleanUser(handoff.user);
    if (user) controller.identify(user);
    render(<App key={++people} controller={controller} button={handoff.button} challengeHost={challengeHost} pageLocale={handoff.locale} pageLanguages={pageLanguages()} />, root);
    if (open) controller.setOpen(true);

    controller.subscribe(() => {
      maybeList();
      challenge.setSiteKey(controller.getState().turnstileSiteKey ?? undefined);
      const next = controller.getState().settings?.primaryColor;
      if (!next || next === color) return;
      color = next;
      applyColor(handoff.host, next);
      storage.remember(colorKey(handoff.websiteKey), next);
    });
    const stop = () => {
      siteVisitors.stop();
      controller.stop();
    };
    void controller.start().then((allowed) => {
      if (allowed) return;
      stop();
      handoff.host.remove();
      // The site's developer needs to know why the widget went away.
      console.warn('OpenChat: this page is not allowed to use this website key. Check the allowed origins.');
    });
    return { storage, controller, siteVisitors, maybeList, stop };
  };

  /** Whether the page names someone other than the person this browser's chat belongs to. */
  const isSomeoneElse = (known: string | undefined) => {
    const userId = cleanUser(handoff.user)?.userId;
    return known !== undefined && userId !== undefined && userId !== known;
  };
  const before = createStorage(handoff.websiteKey, !consented);
  if (isSomeoneElse(before.get().userId)) before.forget();

  let chat = begin(handoff.openOnStart);
  const reset = (byAnotherTab?: boolean) => {
    chat.stop();
    chat.storage.forget(byAnotherTab);
    chat = begin(false);
  };
  const pageChanged = () => {
    chat.controller.pageMaybeChanged();
    if (visit === null || visit.page === location.pathname) return;
    countPage();
    chat.siteVisitors.page(location.pathname);
  };

  // A single-page site changes its address without loading anything, and has no one event for it.
  for (const event of ['popstate', 'hashchange']) window.addEventListener(event, pageChanged);
  setInterval(() => {
    if (document.visibilityState === 'visible') pageChanged();
  }, 3000);
  // Reset in another tab. This one would otherwise go on showing the chat, and write it back.
  window.addEventListener('storage', (event) => {
    if (event.key !== `openchat:${handoff.websiteKey}` || event.newValue !== null) return;
    handoff.user = handoff.attributes = undefined;
    reset(true);
  });

  handoff.chat = {
    setOpen: (open) => chat.controller.setOpen(open),
    setAttributes: (attributes) => chat.controller.setAttributes(cleanAttributes(attributes)),
    identify: (given) => {
      const user = cleanUser(given);
      if (!user) return;
      // What the page said until now was about the person before.
      if (isSomeoneElse(chat.controller.userId())) {
        handoff.attributes = undefined;
        reset();
      } else chat.controller.identify(user);
    },
    reset: () => reset(),
    grantConsent: () => {
      chat.storage.grantConsent(isSomeoneElse);
      consented = true;
      chat.controller.pageMaybeChanged();
      chat.maybeList();
    },
  };
  handoff.button.addEventListener('click', () => chat.controller.setOpen(!chat.controller.getState().open));
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') chat.controller.onVisible();
  });
}

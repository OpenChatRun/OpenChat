/**
 * Remembers one visitor per website key. Storage can be refused or absent, and then the visitor is anonymous for
 * this page only. With consent pending, everything stays in session storage, which ends with the tab.
 */
import type { Session } from './api';

export interface Stored {
  session?: Session;
  profileDone?: boolean;
  profileDismissed?: boolean;
  /** Greetings this visitor has been shown, by greetingKey (ADR-0032). Each is shown once until its words change. */
  greetingsSeen?: string[];
  /** The website's own ID for the person this browser's chat belongs to, once they have written. */
  userId?: string;
  /** The team has not been given that ID yet: telling them failed, or has not finished. */
  idUntold?: boolean;
  /** What the page last told the team of who they are, as a fingerprint. */
  told?: string;
}

const read = (area: () => Storage, key: string): Stored | null => {
  try {
    const text = area().getItem(key);
    return text ? (JSON.parse(text) as Stored) : null;
  } catch {
    return null;
  }
};

const write = (area: () => Storage, key: string, value: Stored) => {
  try {
    area().setItem(key, JSON.stringify(value));
  } catch {
    // The copy in memory carries on.
  }
};

const remove = (area: () => Storage, key: string) => {
  try {
    area().removeItem(key);
  } catch {
    // Nothing to do.
  }
};

export function createStorage(websiteKey: string, initiallyPending: boolean, areas: { local: () => Storage; session: () => Storage } = { local: () => localStorage, session: () => sessionStorage }) {
  const key = `openchat:${websiteKey}`;
  let pending = initiallyPending;
  let forgotten = false;
  let memory: Stored = (pending ? null : read(areas.local, key)) ?? read(areas.session, key) ?? {};
  // A copy from before consent, in a tab whose page now has it. Moved, so that a reset in another tab removes it too.
  if (!pending && read(areas.session, key)) {
    write(areas.local, key, memory);
    remove(areas.session, key);
  }
  const save = () => !forgotten && write(pending ? areas.session : areas.local, key, memory);
  return {
    get: () => memory,
    set(change: Stored) {
      memory = { ...memory, ...change };
      save();
    },
    /** `isSomeoneElse` says whether the page names someone other than the person a remembered chat belongs to. */
    grantConsent(isSomeoneElse: (known: string | undefined) => boolean = () => false) {
      if (!pending || forgotten) return;
      pending = false;
      let kept = read(areas.local, key);
      if (kept && isSomeoneElse(kept.userId)) {
        // Removed first, which the last person's other open tabs notice.
        remove(areas.local, key);
        kept = null;
      }
      // A chat already in use continues, and one remembered from before does not replace it or lend it an owner.
      memory = memory.session ? { ...(kept?.greetingsSeen ? { greetingsSeen: kept.greetingsSeen } : {}), ...memory } : { ...kept, ...memory };
      save();
      remove(areas.session, key);
    },
    /** Someone else uses this browser now. What is being sent can still finish, from memory, but nothing is kept. */
    forget(byAnotherTab = false) {
      forgotten = true;
      // Each tab has its own session storage, so the other tab could not remove this copy.
      remove(areas.session, key);
      // It has removed the shared one already, and may have begun the next chat there.
      if (!byAnotherTab) remove(areas.local, key);
    },
    /** A preference with nothing personal in it. It is still not stored before consent. */
    remember(itemKey: string, value: string) {
      if (pending) return;
      try {
        areas.local().setItem(itemKey, value);
      } catch {
        // Only costs a moment of the default colour on the next page.
      }
    },
  };
}

export type WidgetStorage = ReturnType<typeof createStorage>;

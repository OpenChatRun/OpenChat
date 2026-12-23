/**
 * Tells a member of a new message when they are not looking at it: a sound, and a notification from the browser when
 * the dashboard is not the window in front. Who hears of what follows push to the phone (services/api/src/push/fanout.ts).
 * Both choices are this browser's own, as its permission is.
 */
import type { Conversation, Message } from '@openchat/api-client';
import { useSyncExternalStore } from 'react';
import { api, preference } from '../app-context';
import { t } from '../i18n';
import { navigate } from '../routes';

const SOUND = 'openchat.alerts.sound';
const BROWSER = 'openchat.alerts.browser';
const PROMPT = 'openchat.alerts.prompt';
/** The last message any tab of this browser dealt with, so that two open tabs do not both speak up. */
const HANDLED = 'openchat.alerts.last';

const supported = () => typeof window !== 'undefined' && 'Notification' in window;

export interface AlertSettings {
  sound: boolean;
  /** `off` is this browser's choice, `blocked` the browser's refusal, and `ask` means it has not been asked. */
  browser: 'on' | 'off' | 'ask' | 'blocked' | 'unsupported';
  /** Whether the inbox offers to turn notifications on. */
  prompt: boolean;
}

const listeners = new Set<() => void>();
const changed = () => listeners.forEach((listener) => listener());

function browserState(): AlertSettings['browser'] {
  if (!supported()) return 'unsupported';
  if (Notification.permission === 'denied') return 'blocked';
  if (Notification.permission === 'default') return 'ask';
  return preference.get(BROWSER) === 'off' ? 'off' : 'on';
}

const read = (): AlertSettings => {
  const browser = browserState();
  return { sound: preference.get(SOUND) !== 'off', browser, prompt: browser === 'ask' && preference.get(PROMPT) !== 'dismissed' };
};

export function setSound(on: boolean): void {
  preference.set(SOUND, on ? 'on' : 'off');
  changed();
}

/** Asks the browser for its permission when it has not given one. Must follow a click. */
export async function setBrowserAlerts(on: boolean): Promise<void> {
  preference.set(BROWSER, on ? 'on' : 'off');
  if (on && supported() && Notification.permission === 'default') await Notification.requestPermission().catch(() => undefined);
  changed();
}

export function dismissPrompt(): void {
  preference.set(PROMPT, 'dismissed');
  changed();
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  // The permission can also be changed in the browser's own settings, away from this page.
  window.addEventListener('focus', listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener('focus', listener);
  };
};

export function useAlertSettings(): AlertSettings {
  // A string, because a new object each time would never settle.
  return JSON.parse(useSyncExternalStore(subscribe, () => JSON.stringify(read()))) as AlertSettings;
}

let audio: AudioContext | null = null;

/** Two short notes, made here rather than loaded. A browser that has had no click yet stays silent. */
export function playSound(): void {
  try {
    audio ??= new AudioContext();
    const context = audio;
    void context.resume().then(() => {
      for (const [frequency, delay] of [[660, 0], [880, 0.12]] as const) {
        const start = context.currentTime + delay;
        const tone = context.createOscillator();
        const volume = context.createGain();
        tone.frequency.value = frequency;
        volume.gain.setValueAtTime(0.0001, start);
        volume.gain.exponentialRampToValueAtTime(0.18, start + 0.015);
        volume.gain.exponentialRampToValueAtTime(0.0001, start + 0.3);
        tone.connect(volume).connect(context.destination);
        tone.start(start);
        tone.stop(start + 0.32);
      }
    }, () => undefined);
  } catch {
    // No sound on this device. The unread count still shows.
  }
}

export function showNotification(title: string, body: string, tag: string, onOpen?: () => void): void {
  try {
    const notification = new Notification(title, { body, tag, icon: '/brand/mark-128.png' });
    notification.onclick = () => {
      window.focus();
      onOpen?.();
      notification.close();
    };
  } catch {
    // Chrome on Android allows them only from a service worker, and OpenChat has an app there.
  }
}

type Told = Pick<Message, 'sender' | 'assistant' | 'automation' | 'flow' | 'mentions'>;
/** A colleague named this member, or their team, in an internal note (ADR-0044). */
const mentions = (message: Told, memberId: string) => message.mentions?.notified.includes(memberId) === true;
type About = Pick<Conversation, 'assignedMemberId' | 'assistantState' | 'spamAt'>;

/** Whether a message could concern this member, before the conversation is asked for. */
export function mayConcern(message: Told, memberId: string): boolean {
  if (message.sender.type === 'visitor' || message.assistant?.kind === 'handover') return true;
  return message.sender.type === 'member' && message.sender.id !== memberId && !message.assistant && !message.automation && !message.flow;
}

/**
 * A visitor's message is for whoever has the conversation, or everyone when nobody does, but not while the AI
 * assistant is answering: its handover is then what is told. A colleague's is only for the person who has it, and
 * whoever it mentions.
 */
export function concerns(message: Told, conversation: About, memberId: string): boolean {
  if (mentions(message, memberId)) return true;
  if (!mayConcern(message, memberId) || conversation.spamAt) return false;
  if (message.sender.type === 'visitor' && conversation.assistantState === 'answering') return false;
  if (message.sender.type === 'member' && message.assistant?.kind !== 'handover') return conversation.assignedMemberId === memberId;
  return conversation.assignedMemberId === null || conversation.assignedMemberId === memberId;
}

/** True for the first tab to ask about a message. */
async function claim(messageId: string): Promise<boolean> {
  const take = () => {
    if (preference.get(HANDLED) === messageId) return false;
    preference.set(HANDLED, messageId);
    return true;
  };
  return navigator.locks ? navigator.locks.request('openchat-alerts', take) : take();
}

export async function announce({ workspaceId, memberId, message, openConversationId }: { workspaceId: string; memberId: string; message: Message; openConversationId: string | null }): Promise<void> {
  if (!mayConcern(message, memberId)) return;
  const inFront = document.visibilityState === 'visible' && document.hasFocus();
  if (inFront && openConversationId === message.conversationId) {
    // They are reading it. Another tab need not say so.
    await claim(message.id);
    return;
  }
  const settings = read();
  const notify = settings.browser === 'on' && !inFront;
  if (!settings.sound && !notify) return;
  try {
    const conversation = await api.getConversation(workspaceId, message.conversationId);
    if (!concerns(message, conversation, memberId) || !(await claim(message.id))) return;
    if (settings.sound) playSound();
    if (!notify) return;
    const who = conversation.contactName ?? conversation.contactEmail ?? t('visitorNumber', { id: conversation.id.slice(-6) });
    const words = message.assistant?.kind === 'handover' ? t('alertHandover') : message.content.trim() || t('alertFile');
    const text = message.type === 'internal_note' ? `${t('internalNote')}: ${words}` : words;
    const title = mentions(message, memberId) ? t('alertMentioned', { name: message.sender.displayName ?? t('agent') }) : who;
    showNotification(title, [...text].slice(0, 140).join(''), message.conversationId, () => navigate({ section: 'inbox', adminPage: null, conversationId: message.conversationId }));
  } catch {
    // It is still in the inbox, unread.
  }
}
